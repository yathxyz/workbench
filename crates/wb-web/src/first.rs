//! A session that starts with its first prompt: what the API's create (design §3.8.2) and a
//! fork (§3.8.3) have in common, and the create itself. Such a request has a key, is made to
//! its end even when whoever asked is gone, and leaves no new session without its prompt.

use std::time::Duration;

use axum::Json;
use axum::http::StatusCode;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;
use tokio::time::timeout;
use wb_proto::hub::{
    AcpFacts, AcpOpenReply, Activity, ConfigOption, ConfigValue, ErrorCode, HubMessage, HubRequest,
    PromptContent, SpawnAcp, Summary,
};
use wb_proto::limits::{GIT_TIMEOUT, GIT_WORKTREE_TIMEOUT};

use crate::AppState;
use crate::api::sessions::{bad_reply, call_error, connect, silent};
use crate::http::ApiError;
use crate::hub::{CallError, HubConn, HubInfo, REPLY_TIMEOUT, acp_open_timeout};
use crate::tree::FORK_TEXT_MAX;

const KEY_MAX: usize = 128;
const RID: u64 = 1;
/// The name of the prompt that comes with a create.
const FIRST: &str = "first";
/// How long an agent may take from its start to its session: two answers of up to 30 s.
const SETUP_TIMEOUT: Duration = Duration::from_secs(80);
/// What the hub says with `conflict` while it makes the checkout of a session.
const CHECKOUT: &str = "worktree operation in progress";
/// One create at a time for a key, so the same request again finds what the first one did.
static MAKING: [Mutex<()>; 64] = [const { Mutex::const_new(()) }; 64];

/// Checks the prompt and the key of a request.
pub fn check(text: &str, key: &str) -> Result<(), ApiError> {
    let bad = |message| Err(ApiError::new(StatusCode::BAD_REQUEST, message));
    if text.trim().is_empty() || text.len() > FORK_TEXT_MAX {
        return bad(format!("text must be 1 to {FORK_TEXT_MAX} bytes"));
    }
    if key.is_empty() || key.len() > KEY_MAX {
        return bad(format!("key must be 1 to {KEY_MAX} bytes"));
    }
    Ok(())
}

/// `value` as 24 hex digits, for a session id.
pub fn digest(value: &Value) -> String {
    let digest = Sha256::digest(value.to_string());
    digest[..12].iter().map(|b| format!("{b:02x}")).collect()
}

/// Runs `work` under `lock`. It goes on when whoever asked is gone, so that nothing stays
/// half made.
pub async fn finish<T: Send + 'static>(
    lock: &'static Mutex<()>,
    work: impl Future<Output = Result<T, ApiError>> + Send + 'static,
) -> Result<T, ApiError> {
    let made = tokio::spawn(async move {
        let _one = lock.lock().await;
        work.await
    });
    made.await.map_err(|_| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot start the session",
        )
    })?
}

pub async fn call(conn: &mut HubConn, req: &HubRequest) -> Result<Map<String, Value>, ApiError> {
    conn.request(req, RID).await.map_err(call_error)
}

/// `acp.open` with `spawn`.
pub async fn open(
    conn: &mut HubConn,
    sid: &str,
    spawn: SpawnAcp,
) -> Result<AcpOpenReply, ApiError> {
    let open = HubRequest::AcpOpen {
        rid: RID,
        sid: sid.to_owned(),
        since: 0,
        epoch: None,
        spawn: Some(spawn),
    };
    serde_json::from_value(Value::Object(call(conn, &open).await?)).map_err(|_| bad_reply())
}

/// The one prompt that a session starts with.
pub struct Prompt<'a> {
    pub sid: &'a str,
    pub epoch: u64,
    /// Its submission ID.
    pub id: &'static str,
}

impl Prompt<'_> {
    /// Whether the session has it.
    pub async fn accepted(&self, conn: &mut HubConn) -> Result<bool, ApiError> {
        let receipt = HubRequest::AcpPromptReceipt {
            rid: RID,
            sid: self.sid.to_owned(),
            epoch: self.epoch,
            submission_id: self.id.to_owned(),
        };
        Ok(call(conn, &receipt).await?["accepted"] == true)
    }

    /// Hands it over. The hub answers the same text again with the same receipt, and
    /// refuses another.
    pub async fn submit(&self, conn: &mut HubConn, text: &str) -> Result<(), ApiError> {
        let submit = HubRequest::AcpSubmitPrompt {
            rid: RID,
            sid: self.sid.to_owned(),
            epoch: self.epoch,
            submission_id: self.id.to_owned(),
            content: PromptContent::Text {
                text: text.to_owned(),
            },
        };
        call(conn, &submit).await.map(drop)
    }

    /// Ends the new session after `failed`, unless that leaves open what became of the
    /// prompt, or the session got it from another request. Returns whether it was ended.
    pub async fn withdraw(&self, conn: &mut HubConn, failed: &ApiError, forget: bool) -> bool {
        !failed.unsure() && self.end(conn, forget).await
    }

    /// Ends the session, unless it has the prompt or that is not known. Returns whether it
    /// was ended.
    async fn end(&self, conn: &mut HubConn, forget: bool) -> bool {
        if self.accepted(conn).await.unwrap_or(true) {
            return false;
        }
        let ended = kill(conn, self.sid, Some(self.epoch), forget).await.is_ok();
        if !ended {
            tracing::warn!(
                sid = self.sid,
                "a session without its first prompt was not removed"
            );
        }
        ended
    }
}

async fn kill(
    conn: &mut HubConn,
    sid: &str,
    epoch: Option<u64>,
    forget: bool,
) -> Result<(), ApiError> {
    let kill = HubRequest::AcpKill {
        rid: RID,
        sid: sid.to_owned(),
        forget,
        idle: false,
        epoch,
    };
    call(conn, &kill).await.map(drop)
}

fn failed(message: String) -> ApiError {
    ApiError::new(StatusCode::BAD_GATEWAY, message)
}

/// The facts of an agent that told no error. `what` names the session in the answer.
pub fn started<'a>(what: &str, reply: &'a AcpOpenReply) -> Result<&'a AcpFacts, ApiError> {
    let acp = reply.summary.acp.as_ref().ok_or_else(bad_reply)?;
    match acp.last.as_ref().and_then(|last| last.error.as_ref()) {
        Some(e) => Err(failed(format!("{what} did not start: {}", e.message))),
        None => Ok(acp),
    }
}

/// The same of an agent that also still runs.
pub fn running<'a>(what: &str, reply: &'a AcpOpenReply) -> Result<&'a AcpFacts, ApiError> {
    let acp = started(what, reply)?;
    if !reply.summary.alive {
        return Err(failed(format!("{what} ended before its prompt")));
    }
    Ok(acp)
}

/// Why a session that is still starting gets no prompt: a new one took too long.
pub fn starting(what: &str, new: bool) -> ApiError {
    if new {
        return failed(format!("{what} did not start in time"));
    }
    let message = format!("{what} is still starting; send it again");
    ApiError::new(StatusCode::CONFLICT, message).code(ErrorCode::Busy)
}

/// A create that brings the first prompt.
pub struct Create {
    pub text: String,
    pub key: String,
}

impl Create {
    /// Starts the session and gives it its prompt. `spawn` says what to start, once the hub
    /// has said what it can.
    pub async fn start(
        self,
        app: AppState,
        spawn: impl FnOnce(&HubInfo) -> Result<SpawnAcp, ApiError> + Send + 'static,
    ) -> Result<(StatusCode, Json<Value>), ApiError> {
        let key = digest(&json!(self.key));
        let lock = usize::from_str_radix(&key[..2], 16).unwrap_or_default() % MAKING.len();
        finish(&MAKING[lock], async move {
            let (new, summary) = self.run(&key, || connect(&app), spawn).await?;
            let status = match new {
                true => StatusCode::CREATED,
                false => StatusCode::OK,
            };
            // A session with a refused option gets no prompt, so there is none to tell of.
            let made = json!({
                "sid": summary.sid,
                "session": app.session_summary(&summary),
                "configErrors": [],
            });
            Ok((status, Json(made)))
        })
        .await
    }

    /// Makes the session over a connection from `connect`. When the time runs out or that
    /// connection is lost before the prompt went out, a new session is taken away over
    /// another one.
    async fn run<C>(
        &self,
        key: &str,
        connect: impl Fn() -> C,
        spawn: impl FnOnce(&HubInfo) -> Result<SpawnAcp, ApiError>,
    ) -> Result<(bool, Summary), ApiError>
    where
        C: Future<Output = Result<(HubConn, HubInfo), ApiError>>,
    {
        let (mut conn, info) = connect().await?;
        if !info.prompt_receipts {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "hub does not support prompt receipts",
            ));
        }
        let spawn = spawn(&info)?;
        // The setup, or the options after it; a hub with a worker makes a checkout too.
        let wait = acp_open_timeout(spawn.config.len().max(1))
            + SETUP_TIMEOUT
            + REPLY_TIMEOUT * 5
            + GIT_TIMEOUT * 11
            + GIT_WORKTREE_TIMEOUT * 2;
        let mut bare = None;
        let made = timeout(wait, make(&mut conn, key, self, spawn, &mut bare))
            .await
            .unwrap_or_else(|_| Err(silent()));
        match (made, bare) {
            (Err(error), Some(sid)) if error.unsure() => {
                // The hub may have a checkout to undo first.
                let wait = GIT_TIMEOUT * 2 + GIT_WORKTREE_TIMEOUT + REPLY_TIMEOUT;
                let left = timeout(wait, clear(connect(), &sid)).await;
                Err(left.unwrap_or(Left::Unknown).told(error, &sid))
            }
            (made, _) => made,
        }
    }
}

/// What a create without success leaves of its new session.
enum Left {
    Nothing,
    /// An ended session, whose record says how to remove the worktree.
    Worktree,
    Unknown,
}

impl Left {
    fn of(ended: bool, worktree: bool) -> Self {
        match (ended, worktree) {
            (true, false) => Left::Nothing,
            (true, true) => Left::Worktree,
            (false, _) => Left::Unknown,
        }
    }

    /// `error`, and what is left of `sid`.
    fn told(self, error: ApiError, sid: &str) -> ApiError {
        match self {
            Left::Nothing => error,
            Left::Worktree => error.and(&format!("session {sid} has ended and keeps its worktree")),
            Left::Unknown if error.unsure() => error.and(&format!(
                "session {sid} may still be there; send the same again to go on with it"
            )),
            Left::Unknown => error.and(&format!("session {sid} may still be there")),
        }
    }
}

fn has_worktree(summary: &Summary) -> bool {
    (summary.acp.as_ref()).is_some_and(|acp| acp.managed_worktree.is_some())
}

/// Takes away the new session `sid`, which was sent no prompt.
async fn clear(
    connected: impl Future<Output = Result<(HubConn, HubInfo), ApiError>>,
    sid: &str,
) -> Left {
    let Ok((mut conn, _)) = connected.await else {
        return Left::Unknown;
    };
    let Ok(all) = conn.list().await else {
        return Left::Unknown;
    };
    let Some(summary) = all.into_iter().find(|s| s.sid == sid) else {
        // The hub still makes its checkout and undoes that, or has no such session.
        let ended = match kill(&mut conn, sid, None, false).await {
            Ok(()) => true,
            Err(e) => e.reason().0 == Some(ErrorCode::NotFound),
        };
        return Left::of(ended, false);
    };
    let prompt = Prompt {
        sid,
        epoch: summary.created_at,
        id: FIRST,
    };
    let worktree = has_worktree(&summary);
    Left::of(prompt.end(&mut conn, !worktree).await, worktree)
}

/// The session of `key`, with its prompt, and whether this request made it. The session's id
/// says key and content, so the hub's list tells what became of an equal request. `bare` is
/// the id of the new session for as long as it was sent no prompt.
async fn make(
    conn: &mut HubConn,
    key: &str,
    create: &Create,
    spawn: SpawnAcp,
    bare: &mut Option<String>,
) -> Result<(bool, Summary), ApiError> {
    let text = &create.text;
    let named = format!("api_{key}_");
    // With the key itself, so that the id tells nobody else anything of the text.
    let sid = format!("{named}{}", digest(&json!([create.key, spawn, text])));
    let known = conn.list().await.map_err(call_error)?;
    let known = known.into_iter().find(|s| s.sid.starts_with(&named));
    if let Some(known) = known {
        if known.sid != sid {
            let message = format!("key was used with other content for session {}", known.sid);
            return Err(ApiError::new(StatusCode::CONFLICT, message).code(ErrorCode::IdConflict));
        }
        let prompt = Prompt {
            sid: &sid,
            epoch: known.created_at,
            id: FIRST,
        };
        if prompt.accepted(conn).await? {
            return Ok((false, known));
        }
    } else {
        *bare = Some(sid.clone());
    }
    let config = spawn.config.clone();
    // An equal request can have been cut off by the end of this server.
    let busy = |e: ApiError| match e.reason() {
        (Some(ErrorCode::Conflict), CHECKOUT) => starting("the session", false),
        _ => e,
    };
    let mut reply = open(conn, &sid, spawn).await.map_err(busy)?;
    if !reply.new {
        *bare = None;
    }
    let prompt = Prompt {
        sid: &sid,
        epoch: reply.summary.created_at,
        id: FIRST,
    };
    let sent = async {
        set_up(conn, &mut reply.summary).await?;
        ready(&reply, &config)?;
        *bare = None;
        prompt.submit(conn, text).await
    };
    let Err(error) = sent.await else {
        return Ok((reply.new, reply.summary));
    };
    if !reply.new {
        return Err(error.and(&format!("session {sid} was there before and stays")));
    }
    if bare.is_some() && error.unsure() {
        return Err(error);
    }
    // Keep the record of a worktree, with which it can be removed.
    let worktree = has_worktree(&reply.summary);
    let ended = prompt.withdraw(conn, &error, !worktree).await;
    Err(Left::of(ended, worktree).told(error, &sid))
}

/// Follows the session until its agent has set it up. Without startup options the hub answers
/// the open before that.
async fn set_up(conn: &mut HubConn, summary: &mut Summary) -> Result<(), ApiError> {
    let told = async {
        while summary.alive && activity(summary) == Some(Activity::Setup) {
            match conn.recv().await {
                Some(HubMessage::AcpInfo { summary: now, .. }) => *summary = *now,
                Some(_) => {}
                None => return Err(call_error(CallError::Unavailable)),
            }
        }
        Ok(())
    };
    timeout(SETUP_TIMEOUT, told).await.unwrap_or(Ok(()))
}

fn activity(summary: &Summary) -> Option<Activity> {
    summary.acp.as_ref().map(|acp| acp.activity)
}

/// Nothing is asked of a session that is not as the request wants it: it could do more than
/// the caller allowed.
fn ready(reply: &AcpOpenReply, config: &[ConfigOption]) -> Result<(), ApiError> {
    let acp = running("the session", reply)?;
    if let Some(e) = reply.config_errors.first() {
        let status = match e.code {
            ErrorCode::BadOption => StatusCode::BAD_REQUEST,
            _ => StatusCode::BAD_GATEWAY,
        };
        let message = format!("option {} was not set: {}", e.id, e.error);
        return Err(ApiError::new(status, message).code(e.code));
    }
    if acp.activity == Activity::Setup || acp.agent_session_id.is_none() {
        return Err(starting("the session", reply.new));
    }
    if let Some(id) = unlike(acp.config_options.as_ref(), config, !reply.new) {
        let message = format!("option {id} is not as asked for");
        return Err(ApiError::new(StatusCode::CONFLICT, message));
    }
    Ok(())
}

/// The first option of `config` that the session does not have, or not with that value. An
/// agent can name a value by what it stands for, so where the hub has just told that all were
/// set, only the mode and what is on or off must be the same: a later option can change them.
/// `all` compares each one.
fn unlike<'a>(options: Option<&Value>, config: &'a [ConfigOption], all: bool) -> Option<&'a str> {
    let options = options.and_then(Value::as_array).map_or(&[][..], |o| o);
    let has = |want: &ConfigOption| {
        let option = options.iter().find(|o| o["id"] == want.id.as_str());
        option.is_some_and(|o| {
            let mode = o["id"] == "mode" || o["category"] == "mode";
            let compare = all || mode || matches!(want.value, ConfigValue::Boolean(_));
            !compare || o["currentValue"] == json!(want.value)
        })
    };
    let missing = config.iter().find(|want| !has(want));
    missing.map(|want| want.id.as_str())
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use std::cell::Cell;
    use tokio::net::{UnixListener, UnixStream};
    use tokio::time::{advance, pause, resume};
    use tokio_util::codec::{Framed, LinesCodec};
    use wb_proto::hub::{AcpSessionInfo, PROTO};

    /// The hub's end of one connection.
    struct HubEnd(Framed<UnixStream, LinesCodec>);

    impl HubEnd {
        async fn accept(listener: &UnixListener) -> Self {
            let (stream, _) = listener.accept().await.unwrap();
            let mut hub = Self(Framed::new(stream, LinesCodec::new()));
            let hello = json!({"t": "hello", "proto": PROTO, "server": "hub", "version": "1",
                               "host": "h", "pid": 1, "startedAt": 1, "agents": [],
                               "promptReceipts": true});
            hub.0.send(hello.to_string()).await.unwrap();
            hub.asked("hello").await;
            hub
        }

        async fn asked(&mut self, name: &str) -> Value {
            let line = self.0.next().await.unwrap().unwrap();
            let asked: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(asked["t"], name, "{asked}");
            asked
        }

        async fn answers(&mut self, name: &str, reply: Value) -> Value {
            let asked = self.asked(name).await;
            let reply = HubMessage::ok(asked["rid"].as_u64().unwrap(), &reply);
            self.0.send(json!(reply).to_string()).await.unwrap();
            asked
        }
    }

    #[tokio::test]
    async fn a_new_session_is_taken_away_when_the_time_runs_out_before_its_prompt() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("hub.sock");
        let listener = UnixListener::bind(&path).unwrap();
        let create = Create {
            text: "go".into(),
            key: "k".into(),
        };
        let connected = Cell::new(0);
        let connect = || async {
            connected.set(connected.get() + 1);
            HubConn::connect(&path).await.map_err(|_| silent())
        };
        let spawn: SpawnAcp =
            serde_json::from_value(json!({"agent": "claude", "cwd": "/x"})).unwrap();
        for sent in [false, true] {
            connected.set(0);
            let hub = async {
                let mut hub = HubEnd::accept(&listener).await;
                hub.answers("list", json!({"sessions": []})).await;
                let open = hub.asked("acp.open").await;
                let summary = json!({
                    "sid": open["sid"], "kind": "acp", "host": "h", "createdAt": 7, "updatedAt": 7,
                    "alive": true, "viewers": 0, "cwd": "/x", "fault": null,
                    "acp": {"agent": "claude", "agentSessionId": "a", "revivable": true,
                            "activity": "none", "pending": [], "last": null, "headSeq": 1,
                            "seenSeq": 0, "title": null, "modeId": null, "configOptions": null}});
                if sent {
                    let reply = AcpOpenReply {
                        new: true,
                        summary: serde_json::from_value(summary.clone()).unwrap(),
                        session: AcpSessionInfo::default(),
                        head: 1,
                        from: 1,
                        reset: false,
                        config_errors: Vec::new(),
                    };
                    let reply = HubMessage::ok(open["rid"].as_u64().unwrap(), &reply);
                    hub.0.send(json!(reply).to_string()).await.unwrap();
                    hub.asked("acp.submit_prompt").await;
                }
                pause();
                advance(Duration::from_secs(3600)).await;
                resume();
                if !sent {
                    let mut hub = HubEnd::accept(&listener).await;
                    hub.answers("list", json!({"sessions": [summary]})).await;
                    hub.answers("acp.prompt_receipt", json!({"accepted": false}))
                        .await;
                    let kill = hub.answers("acp.kill", json!({})).await;
                    assert_eq!(
                        (&kill["sid"], &kill["epoch"], &kill["forget"]),
                        (&open["sid"], &json!(7), &json!(true))
                    );
                }
                // It stays open until the create has its answer.
                hub
            };
            let made = create.run("k", connect, |_| Ok(spawn.clone()));
            let (made, _hub) = tokio::join!(made, hub);
            let error = made.unwrap_err();
            assert!(error.unsure(), "{error:?}");
            assert_eq!(connected.get(), if sent { 1 } else { 2 });
        }
    }

    #[test]
    fn a_session_must_be_in_the_mode_that_was_asked_for() {
        let options = json!([
            {"id": "model", "currentValue": "opus-5"},
            {"id": "approval", "category": "mode", "currentValue": "ask"},
        ]);
        let want = |id: &str, value: &str| ConfigOption {
            id: id.into(),
            value: ConfigValue::String(value.into()),
        };
        let unlike = |config: &[ConfigOption], all| {
            super::unlike(Some(&options), config, all).map(str::to_owned)
        };
        let alias = want("model", "opus");
        let ask = want("approval", "ask");
        assert_eq!(unlike(&[alias.clone(), ask.clone()], false), None);
        assert_eq!(unlike(&[ask, alias], true), Some("model".into()));
        let never = want("approval", "never");
        assert_eq!(unlike(&[never], false), Some("approval".into()));
        assert_eq!(unlike(&[want("mode", "ask")], false), Some("mode".into()));
        assert_eq!(super::unlike(None, &[], true), None);

        let options = json!([{"id": "web", "type": "boolean", "currentValue": true}]);
        for (value, unlike) in [(true, None), (false, Some("web"))] {
            let value = ConfigValue::Boolean(value);
            let want = [ConfigOption {
                id: "web".into(),
                value,
            }];
            assert_eq!(super::unlike(Some(&options), &want, false), unlike);
        }
    }
}
