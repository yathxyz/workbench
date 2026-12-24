//! A new session from an entry of a reported one (design §3.8.3). The hub's agent copies
//! the conversation up to there, and the owner's prompt goes on from it. The original is
//! only read.

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::post;
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;
use tokio::time::timeout;
use wb_proto::hub::{
    AcpOpenReply, ConfigError, ConfigOption, ConfigValue, ErrorCode, ForkFrom, HubRequest,
    PromptContent, SpawnAcp, WorktreeRequest,
};
use wb_proto::limits::{GIT_TIMEOUT, GIT_WORKTREE_TIMEOUT};

use crate::AppState;
use crate::api::sessions::{bad_reply, call_error, connect, require_worktree, silent};
use crate::http::{ApiError, Body, Param};
use crate::hub::{CallError, HubConn, REPLY_TIMEOUT, acp_open_timeout};
use crate::observed::ForkedFrom;
use crate::tree::{FORK_TEXT_MAX, Point};
use crate::util::now_ms;

const KEY_MAX: usize = 128;
const RID: u64 = 1;
/// The hub's name for Claude Code, whose sessions are the only ones to fork.
const AGENT: &str = "claude";
/// The mode a fork starts in, whatever the original's was: it asks before it acts.
const MODE: &str = "default";
/// The name of the one prompt that comes with a fork.
const FIRST: &str = "fork";
/// One fork is made at a time, so the same request again finds what the first one did.
static MAKING: Mutex<()> = Mutex::const_new(());

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    /// The entry's `key`, and the revision of the page it was seen on.
    node: String,
    revision: String,
    text: String,
    /// Names the request: the same one again is the same fork.
    key: String,
    #[serde(default, deserialize_with = "WorktreeRequest::deserialize_option")]
    worktree: Option<WorktreeRequest>,
}

fn refuse(status: StatusCode, message: impl Into<String>) -> ApiError {
    ApiError::new(status, message)
}

impl Request {
    fn read(body: &[u8]) -> Result<Self, ApiError> {
        let bad = |message: String| refuse(StatusCode::BAD_REQUEST, message);
        let request: Self = serde_json::from_slice(body).map_err(|_| bad("bad body".into()))?;
        if request.text.trim().is_empty() || request.text.len() > FORK_TEXT_MAX {
            return Err(bad(format!("text must be 1 to {FORK_TEXT_MAX} bytes")));
        }
        if request.key.is_empty() || request.key.len() > KEY_MAX {
            return Err(bad(format!("key must be 1 to {KEY_MAX} bytes")));
        }
        if request.worktree.as_ref().is_some_and(|w| !w.valid()) {
            return Err(bad("invalid worktree branch or base".into()));
        }
        Ok(request)
    }

    /// The new session's id, which the same request finds again.
    fn sid(&self, id: &str) -> String {
        let digest = Sha256::digest(json!([id, self.node, self.key]).to_string());
        digest[..12].iter().fold("fork_".to_owned(), |mut sid, b| {
            sid.push_str(&format!("{b:02x}"));
            sid
        })
    }
}

/// What the owner's page asks, behind the browser's floor (relative to `/api`).
pub fn routes() -> Router<AppState> {
    Router::new().route(
        "/observed/{id}/fork",
        post(
            |State(app): State<AppState>, Param(id): Param<String>, Body(body): Body| async move {
                start(app, id, &body).await
            },
        ),
    )
}

/// Starts the fork, sends its prompt, and links it to the entry it came from.
pub async fn start(
    app: AppState,
    id: String,
    body: &[u8],
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let request = Request::read(body)?;
    // It goes on when whoever asked is gone, so that nothing stays half made.
    let made = tokio::spawn(async move {
        let _one = MAKING.lock().await;
        make(app, id, request).await
    });
    made.await
        .map_err(|_| refuse(StatusCode::INTERNAL_SERVER_ERROR, "cannot make the fork"))?
}

async fn make(
    app: AppState,
    id: String,
    request: Request,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let sid = request.sid(&id);
    let (reader, observed) = (app.clone(), id.clone());
    let (node, revision) = (request.node.clone(), request.revision.clone());
    let point = tokio::task::spawn_blocking(move || {
        let missing = || refuse(StatusCode::NOT_FOUND, "no such observed session");
        let registry = &reader.observed.as_ref().ok_or_else(missing)?.registry;
        (reader.trees).point(registry, &reader.cfg.host, &observed, &node, &revision)
    })
    .await
    .map_err(|_| refuse(StatusCode::INTERNAL_SERVER_ERROR, "cannot read session"))??;

    // The mode while opening, then the model.
    let mut wait = acp_open_timeout(2) + REPLY_TIMEOUT * 3;
    if request.worktree.is_some() {
        wait += GIT_TIMEOUT * 11 + GIT_WORKTREE_TIMEOUT * 2;
    }
    let made = async {
        let (mut conn, info) = connect(&app).await?;
        if !(info.acp_fork && info.acp_config && info.prompt_receipts) {
            return Err(refuse(
                StatusCode::BAD_REQUEST,
                "this hub cannot fork a session: it is too old, or runs its agents as another user",
            ));
        }
        if request.worktree.is_some() {
            require_worktree(&info)?;
        }
        let open = HubRequest::AcpOpen {
            rid: RID,
            sid: sid.clone(),
            since: 0,
            epoch: None,
            spawn: Some(SpawnAcp {
                agent: AGENT.into(),
                cwd: point.cwd.clone(),
                host: None,
                config: vec![ConfigOption {
                    id: "mode".into(),
                    value: ConfigValue::String(MODE.into()),
                }],
                worktree: request.worktree.clone(),
                task: None,
                fork: point.last.as_ref().map(|last| ForkFrom {
                    session: point.session.session_id.clone(),
                    cursor: format!("after:{last}"),
                }),
                first_prompt_mode: Some(MODE.into()),
                policy: None,
            }),
        };
        let mut reply: AcpOpenReply =
            serde_json::from_value(Value::Object(call(&mut conn, &open).await?))
                .map_err(|_| bad_reply())?;
        let sent = send(&app, &mut conn, &request, &point, &id, &sid, &mut reply).await;
        // Leave nothing half made, unless the same fork got its prompt from another request.
        // Keep the record of a worktree, with which it can be removed.
        if reply.new
            && sent.as_ref().is_err_and(|e| !e.unsure())
            && !prompted(&mut conn, &sid, reply.summary.created_at)
                .await
                .unwrap_or(true)
        {
            let kill = HubRequest::AcpKill {
                rid: RID,
                sid: sid.clone(),
                forget: request.worktree.is_none(),
                idle: false,
                epoch: Some(reply.summary.created_at),
            };
            if call(&mut conn, &kill).await.is_err() {
                tracing::warn!(sid, "a fork without its prompt was not removed");
            }
        }
        sent.map(|observed| (reply, observed))
    };
    let (reply, observed) = timeout(wait, made)
        .await
        .unwrap_or_else(|_| Err(silent()))?;
    let status = match reply.new {
        true => StatusCode::CREATED,
        false => StatusCode::OK,
    };
    Ok((
        status,
        Json(json!({
            "sid": sid,
            "observed": observed,
            "session": app.session_summary(&reply.summary),
            "configErrors": reply.config_errors,
        })),
    ))
}

/// The value under which the agent offers a model, and whether that is its model now. The
/// records say `claude-haiku-4-5` where the choice is `haiku`, named "Haiku 4.5".
fn offered(options: &Value, model: &str) -> Option<(String, bool)> {
    let option = (options.as_array()?.iter()).find(|o| o["id"] == "model")?;
    let choices = option["options"].as_array()?.iter();
    let choices = choices.flat_map(|c| match c["options"].as_array() {
        Some(group) => group.as_slice(),
        None => std::slice::from_ref(c),
    });
    let named = |c: &Value| {
        let name = c["name"].as_str().unwrap_or_default().to_lowercase();
        format!("claude-{}", name.replace([' ', '.'], "-")) == model
    };
    let mut by_name = None;
    for choice in choices {
        if choice["value"] == model {
            by_name = Some(choice);
            break;
        }
        by_name = by_name.or_else(|| named(choice).then_some(choice));
    }
    let value = by_name?["value"].as_str()?;
    Some((value.to_owned(), option["currentValue"] == value))
}

/// Goes on with the model that spoke last at the point; if not, says so.
async fn keep_model(
    conn: &mut HubConn,
    model: &str,
    sid: &str,
    reply: &mut AcpOpenReply,
) -> Result<(), ApiError> {
    let options = reply.summary.acp.as_ref();
    let options = options.and_then(|acp| acp.config_options.as_ref());
    let refused = match options.and_then(|o| offered(o, model)) {
        Some((_, true)) => return Ok(()),
        Some((value, false)) => {
            let set = HubRequest::AcpSetConfigOption {
                rid: RID,
                sid: sid.to_owned(),
                epoch: reply.summary.created_at,
                check_epoch_first: false,
                config_id: "model".into(),
                value: value.into(),
            };
            match conn.request(&set, RID).await {
                Ok(_) => return Ok(()),
                Err(CallError::Refused(code, error)) => (code, error),
                Err(e) => return Err(call_error(e)),
            }
        }
        None => (
            ErrorCode::BadOption,
            format!("the agent does not offer {model}"),
        ),
    };
    reply.config_errors.push(ConfigError {
        id: "model".into(),
        value: ConfigValue::String(model.to_owned()),
        code: refused.0,
        error: refused.1,
    });
    Ok(())
}

async fn call(conn: &mut HubConn, req: &HubRequest) -> Result<Map<String, Value>, ApiError> {
    conn.request(req, RID).await.map_err(call_error)
}

/// Whether the fork has its prompt.
async fn prompted(conn: &mut HubConn, sid: &str, epoch: u64) -> Result<bool, ApiError> {
    let receipt = HubRequest::AcpPromptReceipt {
        rid: RID,
        sid: sid.to_owned(),
        epoch,
        submission_id: FIRST.to_owned(),
    };
    Ok(call(conn, &receipt).await?["accepted"] == true)
}

/// Links the open session to its origin and gives it the prompt, unless it has that
/// already. Returns the id of its record.
async fn send(
    app: &AppState,
    conn: &mut HubConn,
    request: &Request,
    point: &Point,
    id: &str,
    sid: &str,
    reply: &mut AcpOpenReply,
) -> Result<String, ApiError> {
    let epoch = reply.summary.created_at;
    let sent = !reply.new && prompted(conn, sid, epoch).await?;
    if !sent {
        ready(reply)?;
        if let Some(model) = &point.model {
            keep_model(conn, model, sid, reply).await?;
        }
    }
    let session = reply.summary.acp.as_ref();
    let session = session.and_then(|acp| acp.agent_session_id.as_deref());
    let session = session.ok_or_else(bad_reply)?;
    let registry = &app.observed.as_ref().ok_or_else(bad_reply)?.registry;
    let from = ForkedFrom {
        observed: id.to_owned(),
        node: point.key.clone(),
        summary: point.summary.clone(),
    };
    let observed = registry
        .forked(
            &point.session,
            session,
            sid,
            &reply.summary.cwd,
            from,
            now_ms(),
        )
        .map_err(|_| bad_reply())?;
    // Sent before: the hub answers the same text with the same receipt, and refuses another.
    let submit = HubRequest::AcpSubmitPrompt {
        rid: RID,
        sid: sid.to_owned(),
        epoch,
        submission_id: FIRST.to_owned(),
        content: PromptContent::Text {
            text: request.text.clone(),
        },
    };
    if let Err(error) = call(conn, &submit).await {
        // Its agent is stopped, and may have no hook that says so.
        if reply.new && !error.unsure() {
            let end = json!({"harness": point.session.harness, "payload": {
                "session_id": session, "hook_event_name": "SessionEnd", "reason": "other"}});
            let _ = registry.ingest(&point.session.host, end, now_ms());
        }
        return Err(error);
    }
    Ok(observed)
}

/// Nothing is asked of a session that is not known to ask before it acts.
fn ready(reply: &AcpOpenReply) -> Result<(), ApiError> {
    let acp = reply.summary.acp.as_ref().ok_or_else(bad_reply)?;
    let failed = |message: String| Err(refuse(StatusCode::BAD_GATEWAY, message));
    if let Some(error) = acp.last.as_ref().and_then(|last| last.error.as_ref()) {
        return failed(format!("the fork did not start: {}", error.message));
    }
    if let Some(e) = reply.config_errors.iter().find(|e| e.id == "mode") {
        return failed(format!(
            "the fork did not start in mode {MODE}: {}",
            e.error
        ));
    }
    if !reply.summary.alive {
        return failed("the fork ended before its prompt".into());
    }
    if acp.mode_id.as_deref() != Some(MODE) || acp.agent_session_id.is_none() {
        if reply.new {
            return failed(format!("the fork did not start in mode {MODE}"));
        }
        return Err(refuse(
            StatusCode::CONFLICT,
            "the fork is still starting; send it again",
        )
        .code(ErrorCode::Busy));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_recorded_model_is_found_among_the_agents_choices() {
        let options = json!([
            {"id": "mode", "currentValue": "default", "options": []},
            {"id": "model", "currentValue": "opus", "options": [
                {"value": "default", "name": "Default (recommended)"},
                {"value": "opus", "name": "Opus 4.8"},
                {"name": "More", "options": [
                    {"value": "haiku", "name": "Haiku 4.5"},
                    {"value": "claude-sonnet-4-20250514", "name": "Sonnet 4"}]}]},
        ]);
        let find = |model| offered(&options, model);
        assert_eq!(find("claude-haiku-4-5"), Some(("haiku".into(), false)));
        assert_eq!(find("claude-opus-4-8"), Some(("opus".into(), true)));
        let dated = "claude-sonnet-4-20250514";
        assert_eq!(find(dated), Some((dated.into(), false)));
        assert_eq!(find("claude-opus-4"), None);
        assert_eq!(offered(&json!([]), "claude-opus-4-8"), None);
    }
}
