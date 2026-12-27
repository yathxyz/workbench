//! The hub's sessions over the API (design §3.8.2): what the hub knows, and the
//! requests that steer an ACP session. Each request that reaches the hub uses a hub
//! connection of its own, since no socket stays open between two HTTP requests.

use std::io::Read as _;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde::de::{DeserializeOwned, MapAccess, Visitor};
use serde_json::{Map, Value, json};
use tokio::time::timeout;
use wb_proto::hub::{
    AcpOpenReply, ConfigOption, ConfigValue, ErrorCode, HubMessage, HubRequest, Kind,
    PROMPT_DELIVERY, PROMPT_EPOCH_MAX, PromptContent, SpawnAcp, Summary, WorktreeRequest,
    normalize_task,
};
use wb_proto::journal::{EventBody, JournalEvent};
use wb_proto::limits::{ACP_CONFIG_MAX, CAPTURE_MAX, GIT_TIMEOUT, GIT_WORKTREE_TIMEOUT};
use wb_proto::policy::Policy;

use super::{ApiState, Control, Read};
use crate::AppState;
use crate::first;
use crate::http::{ApiError, ApiQuery, Body, Param};
use crate::hub::{
    CallError, ConnectError, HubConn, HubInfo, HubStatus, REPLY_TIMEOUT, acp_open_timeout,
};
use crate::info::{hub_ready, hub_sessions, hub_up};
use crate::util::valid_sid;

/// The rid of the one request a connection carries.
const RID: u64 = 1;
/// Mode and config changes wait for the hub's 30 s agent deadline.
const CONFIG_TIMEOUT: Duration = Duration::from_secs(40);
/// Lines a capture returns when the request does not say.
const CAPTURE_DEFAULT: usize = 200;

pub fn routes() -> Router<ApiState> {
    Router::new()
        .route("/info", get(info))
        .route("/sessions", get(list).post(create))
        .route("/sessions/{sid}", get(one).delete(kill))
        .route("/sessions/{sid}/epochs/{epoch}", delete(kill))
        .route("/sessions/{sid}/events", get(events))
        .route("/sessions/{sid}/capture", get(capture))
        .route("/sessions/{sid}/prompt", post(prompt))
        .route(
            "/sessions/{sid}/epochs/{epoch}/prompt_receipts/{submissionId}",
            get(prompt_receipt),
        )
        .route("/sessions/{sid}/cancel", post(cancel))
        .route("/sessions/{sid}/epochs/{epoch}/cancel", post(cancel))
        .route("/sessions/{sid}/permission", post(permission))
        .route("/sessions/{sid}/elicitation", post(elicitation))
        .route("/sessions/{sid}/mode", post(mode))
        .route("/sessions/{sid}/config", post(config))
        .route("/sessions/{sid}/task", post(set_task))
        .route("/sessions/{sid}/policy", post(policy))
        .route("/sessions/{sid}/revive", post(revive))
        .route("/sessions/{sid}/worktree", delete(remove_worktree))
}

/// The status a hub error becomes (§3.8.1).
fn status_of(code: ErrorCode) -> StatusCode {
    use ErrorCode::{
        AlreadyResolved, BadOption, BadRequest, Busy, Conflict, Faulted, IdConflict, KindMismatch,
        NotAlive, NotFound, NotRevivable, ReceiptUnavailable, Stale, Timeout, UnknownAgent,
    };
    match code {
        BadRequest | BadOption | UnknownAgent => StatusCode::BAD_REQUEST,
        NotFound => StatusCode::NOT_FOUND,
        Conflict | KindMismatch | Busy | NotAlive | AlreadyResolved | Stale | NotRevivable
        | Faulted | IdConflict => StatusCode::CONFLICT,
        ReceiptUnavailable => StatusCode::SERVICE_UNAVAILABLE,
        Timeout => StatusCode::GATEWAY_TIMEOUT,
        _ => StatusCode::BAD_GATEWAY,
    }
}

fn unavailable() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "hub unavailable")
}

pub(crate) fn silent() -> ApiError {
    ApiError::new(StatusCode::GATEWAY_TIMEOUT, "the hub did not answer")
}

pub(crate) fn call_error(e: CallError) -> ApiError {
    match e {
        CallError::Unavailable => unavailable(),
        CallError::Timeout => silent(),
        CallError::Refused(code, message) => ApiError::new(status_of(code), message).code(code),
    }
}

/// A hub connection for one request, and that connection's hello.
pub(crate) async fn connect(app: &AppState) -> Result<(HubConn, HubInfo), ApiError> {
    hub_up(app)?;
    HubConn::connect(&app.cfg.hub_socket)
        .await
        .map_err(|e| match e {
            ConnectError::Unavailable(_) => unavailable(),
            ConnectError::Incompatible(_) => {
                ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "hub incompatible")
            }
        })
}

pub(crate) fn require_worktree(info: &HubInfo) -> Result<(), ApiError> {
    if info.acp_worktree {
        Ok(())
    } else {
        Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "hub does not support managed worktrees",
        ))
    }
}

/// Sends one request using its own hub connection and that connection's capabilities.
async fn request(
    app: &AppState,
    req: HubRequest,
    wait: Duration,
) -> Result<Map<String, Value>, ApiError> {
    let call = async {
        let (mut conn, info) = connect(app).await?;
        match req {
            HubRequest::AcpRemoveWorktree { .. } => require_worktree(&info)?,
            HubRequest::AcpSetTask { .. } => require_task(&info)?,
            HubRequest::AcpSubmitPrompt { .. } | HubRequest::AcpPromptReceipt { .. }
                if !info.prompt_receipts =>
            {
                return Err(ApiError::new(
                    StatusCode::BAD_REQUEST,
                    "hub does not support prompt receipts",
                ));
            }
            HubRequest::AcpPrompt { epoch: Some(_), .. }
            | HubRequest::AcpCancel { epoch: Some(_), .. }
            | HubRequest::AcpSetMode { epoch: Some(_), .. }
            | HubRequest::AcpSetConfigOption {
                check_epoch_first: true,
                ..
            }
            | HubRequest::SessionKill { .. }
                if !info.session_action_epoch =>
            {
                return Err(ApiError::new(
                    StatusCode::BAD_REQUEST,
                    "hub does not support session action epochs",
                ));
            }
            _ => {}
        }
        conn.request(&req, RID).await.map_err(call_error)
    };
    timeout(wait, call).await.unwrap_or_else(|_| Err(silent()))
}

/// Answers `{}` for a hub action's `ok`.
async fn act(app: &AppState, req: HubRequest, wait: Duration) -> Result<Json<Value>, ApiError> {
    request(app, req, wait).await?;
    Ok(Json(json!({})))
}

/// The sid of a path, or 400.
fn sid_of(id: String) -> Result<String, ApiError> {
    if valid_sid(&id) {
        Ok(id)
    } else {
        Err(ApiError::new(StatusCode::BAD_REQUEST, "bad id"))
    }
}

/// The body as the JSON an endpoint takes, or 400.
fn parse<T: DeserializeOwned>(body: &[u8]) -> Result<T, ApiError> {
    serde_json::from_slice(body).map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "bad body"))
}

/// Require named fields for task references: a positional `[null]` must not clear one.
fn parse_object<T: DeserializeOwned>(body: &[u8]) -> Result<T, ApiError> {
    if !body.trim_ascii_start().starts_with(b"{") {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad body"));
    }
    parse(body)
}

async fn info(_: Read, State(api): State<ApiState>) -> Json<Value> {
    let app = &api.app;
    let status = app.hub.status();
    let (hub, agents, hosts) = match &status {
        HubStatus::Up(h) => (
            json!({
                "status": "up",
                "version": h.version,
                "build": h.build,
                "proto": h.proto,
                "startedAt": h.started_at,
                "stale": h.stale,
            }),
            json!(h.agents),
            json!(h.hosts),
        ),
        other => {
            let proto = match other {
                HubStatus::Incompatible { proto } => Some(*proto),
                _ => None,
            };
            (
                json!({"status": other.name(), "version": null, "build": null, "proto": proto, "startedAt": null, "stale": null}),
                json!([]),
                json!([]),
            )
        }
    };
    let mut body = json!({
        "host": app.cfg.host,
        "version": env!("CARGO_PKG_VERSION"),
        "hub": hub,
        "agents": agents,
        "hosts": hosts,
        "clones": app.cfg.worker_socket.is_some(),
    });
    if matches!(status, HubStatus::Up(h) if h.prompt_receipts) {
        body["promptDelivery"] = json!(PROMPT_DELIVERY);
    }
    Json(body)
}

async fn list(_: Read, State(api): State<ApiState>) -> Result<Json<Value>, ApiError> {
    let app = &api.app;
    let sessions: Vec<Value> = hub_sessions(app)?
        .iter()
        .map(|s| app.session_summary(s))
        .collect();
    Ok(Json(json!({"host": app.cfg.host, "sessions": sessions})))
}

/// The Summary of `sid` as the control connection last heard it, or 404.
fn summary(app: &AppState, sid: &str) -> Result<Arc<Summary>, ApiError> {
    let state = app.hub.state();
    hub_ready(&state.status)?;
    state
        .sessions
        .get(sid)
        .cloned()
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, format!("no session {sid}")))
}

async fn one(
    _: Read,
    State(api): State<ApiState>,
    Param(id): Param<String>,
) -> Result<Json<Value>, ApiError> {
    let sid = sid_of(id)?;
    let summary = summary(&api.app, &sid)?;
    Ok(Json(api.app.session_summary(&summary)))
}

#[derive(Deserialize)]
struct EventsQuery {
    since: Option<u64>,
}

/// `acp.open` without `spawn`, read up to `acp.replayed`; the connection then closes,
/// which detaches it.
async fn events(
    _: Read,
    State(api): State<ApiState>,
    Param(id): Param<String>,
    ApiQuery(query): ApiQuery<EventsQuery>,
) -> Result<Json<Value>, ApiError> {
    let sid = sid_of(id)?;
    let r = replay(&api.app, &sid, query.since.unwrap_or(0)).await?;
    Ok(Json(json!({
        "sid": sid,
        "epoch": r.reply.summary.created_at,
        "head": r.head,
        "from": r.reply.from,
        "reset": r.reply.reset,
        "truncated": r.truncated,
        "events": r.events,
    })))
}

/// An ACP session's journal after `since`, as `acp.replayed` closed it.
pub(super) struct Replay {
    pub reply: AcpOpenReply,
    pub head: u64,
    pub truncated: bool,
    pub events: Vec<JournalEvent>,
}

/// `acp.open` without `spawn`, read up to `acp.replayed`; the connection then closes,
/// which detaches it. Nothing runs.
pub(super) async fn replay(app: &AppState, sid: &str, since: u64) -> Result<Replay, ApiError> {
    let open = HubRequest::AcpOpen {
        rid: RID,
        sid: sid.to_owned(),
        since,
        epoch: None,
        spawn: None,
    };
    let read = async {
        let (mut conn, _) = connect(app).await?;
        let reply = conn.request(&open, RID).await.map_err(call_error)?;
        let reply: AcpOpenReply =
            serde_json::from_value(Value::Object(reply)).map_err(|_| bad_reply())?;
        let mut events: Vec<JournalEvent> = Vec::new();
        loop {
            match conn.recv().await {
                // An unknown kind decodes without its payload, so it is left out, as
                // the browser's relay leaves it out.
                Some(HubMessage::AcpEv { ev, .. }) if ev.body == EventBody::Unknown => {
                    tracing::warn!(seq = ev.seq, "unknown journal event not returned");
                }
                Some(HubMessage::AcpEv { ev, .. }) => events.push(*ev),
                Some(HubMessage::AcpReplayed {
                    head, truncated, ..
                }) => {
                    return Ok(Replay {
                        reply,
                        head,
                        truncated,
                        events,
                    });
                }
                Some(_) => {}
                None => return Err(unavailable()),
            }
        }
    };
    timeout(REPLY_TIMEOUT, read)
        .await
        .unwrap_or_else(|_| Err(silent()))
}

pub(crate) fn bad_reply() -> ApiError {
    ApiError::new(
        StatusCode::BAD_GATEWAY,
        "the hub's reply was not understood",
    )
}

#[derive(Deserialize)]
struct CaptureQuery {
    lines: Option<usize>,
}

async fn capture(
    _: Read,
    State(api): State<ApiState>,
    Param(id): Param<String>,
    ApiQuery(query): ApiQuery<CaptureQuery>,
) -> Result<Json<Value>, ApiError> {
    let sid = sid_of(id)?;
    hub_up(&api.app)?;
    let lines = query.lines.unwrap_or(CAPTURE_DEFAULT).clamp(1, CAPTURE_MAX) as u32;
    let text = api
        .app
        .hub
        .capture(sid.clone(), lines)
        .await
        .map_err(call_error)?;
    Ok(Json(json!({"sid": sid, "text": text})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Create {
    agent: String,
    cwd: String,
    host: Option<String>,
    sid: Option<String>,
    /// The first prompt, and what names the request: the same one again is the same session.
    text: Option<String>,
    key: Option<String>,
    #[serde(default)]
    config: StartConfig,
    #[serde(default, deserialize_with = "WorktreeRequest::deserialize_option")]
    worktree: Option<WorktreeRequest>,
    #[serde(default, deserialize_with = "deserialize_task")]
    task: Option<String>,
    #[serde(default, deserialize_with = "wb_proto::policy::deserialize_optional")]
    policy: Option<Policy>,
}

/// JSON member order matters: changing a model may change the remaining options.
#[derive(Default)]
struct StartConfig(Vec<ConfigOption>);

impl<'de> Deserialize<'de> for StartConfig {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Ordered;
        impl<'de> Visitor<'de> for Ordered {
            type Value = StartConfig;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("an object of config option ids to values")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<StartConfig, M::Error> {
                let mut options = Vec::new();
                while let Some((id, value)) = map.next_entry::<String, ConfigValue>()? {
                    if options.len() == ACP_CONFIG_MAX
                        || options.iter().any(|option: &ConfigOption| option.id == id)
                    {
                        return Err(serde::de::Error::custom("at most 16 distinct config ids"));
                    }
                    options.push(ConfigOption { id, value });
                }
                Ok(StartConfig(options))
            }
        }
        deserializer.deserialize_map(Ordered)
    }
}

/// Shared by create (optional member) and set (required, nullable member).
fn deserialize_task<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    struct Task;
    impl Visitor<'_> for Task {
        type Value = Option<String>;

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("a task string or null")
        }

        fn visit_unit<E>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_str<E: serde::de::Error>(self, s: &str) -> Result<Self::Value, E> {
            normalize_task(s)
                .map(|task| task.map(str::to_owned))
                .map_err(E::custom)
        }
    }
    d.deserialize_any(Task)
}

fn require_task(info: &HubInfo) -> Result<(), ApiError> {
    if info.acp_task {
        Ok(())
    } else {
        Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "hub does not support session tasks",
        ))
    }
}

/// `api_` and 16 random hex digits.
fn random_sid() -> std::io::Result<String> {
    let mut bytes = [0u8; 8];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().fold("api_".to_owned(), |mut sid, b| {
        sid.push_str(&format!("{b:02x}"));
        sid
    }))
}

/// The `host` a spawn carries: none for the hub's own host, and a name only when this
/// hub's hello lists it. A hub that predates §3.8.5 would ignore the field and start
/// the agent locally, so it is never asked.
fn spawn_host(info: &HubInfo, host: Option<String>) -> Result<Option<String>, ApiError> {
    match host {
        None => Ok(None),
        Some(h) if h == info.host => Ok(None),
        Some(h) if info.hosts.iter().any(|known| known.name == h) => Ok(Some(h)),
        Some(h) => Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            format!("no host {h}"),
        )),
    }
}

impl Create {
    /// What the hub is asked to start, if it can.
    fn spawn(self, info: &HubInfo) -> Result<SpawnAcp, ApiError> {
        let config = self.config.0;
        if !config.is_empty() && !info.acp_config {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "hub does not support session configuration",
            ));
        }
        let host = spawn_host(info, self.host)?;
        if self.worktree.is_some() {
            require_worktree(info)?;
            if host.is_some() {
                return Err(ApiError::new(
                    StatusCode::BAD_REQUEST,
                    "managed worktrees require a local host",
                ));
            }
        }
        if self.task.is_some() {
            require_task(info)?;
        }
        Ok(SpawnAcp {
            agent: self.agent,
            cwd: self.cwd,
            host,
            config,
            worktree: self.worktree,
            task: self.task,
            fork: None,
            first_prompt_mode: None,
            policy: self.policy,
        })
    }
}

async fn create(
    _: Control,
    State(api): State<ApiState>,
    Body(body): Body,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let mut body: Create = parse_object(&body)?;
    if let Some(policy) = &body.policy {
        validate_policy(policy)?;
    }
    let sid = body.sid.take().map(sid_of).transpose()?;
    if body.worktree.as_ref().is_some_and(|w| !w.valid()) {
        return Err(
            ApiError::new(StatusCode::BAD_REQUEST, "invalid worktree branch or base")
                .code(ErrorCode::BadRequest),
        );
    }
    let bad = |message| Err(ApiError::new(StatusCode::BAD_REQUEST, message));
    match (body.text.take(), body.key.take()) {
        (None, None) => {}
        (Some(text), Some(key)) => {
            first::check(&text, &key)?;
            if sid.is_some() {
                return bad("a request with a key takes no sid");
            }
            let first = first::Create { text, key };
            return first.start(api.app.clone(), |info| body.spawn(info)).await;
        }
        _ => return bad("text and key need each other"),
    }
    let sid = sid.map_or_else(random_sid, Ok).map_err(|e| {
        tracing::error!(error = %e, "no random source for a sid");
        ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "cannot make a sid")
    })?;
    let mut wait = acp_open_timeout(body.config.0.len());
    if body.worktree.is_some() {
        // Up to nine discovery/ref calls, an add, and (on interruption)
        // one list, an unlock and a remove. Do not mask git's cleanup result.
        wait += GIT_TIMEOUT * 11 + GIT_WORKTREE_TIMEOUT * 2;
    }
    let open = async {
        let (mut conn, info) = connect(&api.app).await?;
        first::open(&mut conn, &sid, body.spawn(&info)?).await
    };
    let reply = timeout(wait, open)
        .await
        .unwrap_or_else(|_| Err(silent()))?;
    if !reply.new {
        return Err(ApiError::new(StatusCode::CONFLICT, "session exists"));
    }
    let created = json!({
        "sid": sid,
        "session": api.app.session_summary(&reply.summary),
        "configErrors": reply.config_errors,
    });
    Ok((StatusCode::CREATED, Json(created)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Prompt {
    #[serde(default, deserialize_with = "prompt_field")]
    text: Option<Option<String>>,
    #[serde(default, deserialize_with = "prompt_field")]
    blocks: Option<Option<Vec<Value>>>,
    #[serde(default, deserialize_with = "wb_proto::policy::deserialize_optional")]
    epoch: Option<u64>,
    #[serde(default, deserialize_with = "wb_proto::policy::deserialize_optional")]
    submission_id: Option<String>,
}

// Keep explicit null distinct from omission for keyed requests only.
fn prompt_field<'de, D, T>(de: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::deserialize(de).map(Some)
}

fn validate_prompt_key(epoch: u64, submission_id: &str) -> Result<(), ApiError> {
    if epoch > PROMPT_EPOCH_MAX {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad epoch"));
    }
    if !valid_sid(submission_id) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad submission id"));
    }
    Ok(())
}

async fn prompt(
    _: Control,
    State(api): State<ApiState>,
    Param(id): Param<String>,
    Body(bytes): Body,
) -> Result<Json<Value>, ApiError> {
    let sid = sid_of(id)?;
    let body: Prompt = parse(&bytes)?;
    let named = bytes.trim_ascii_start().starts_with(b"{");
    // The positional legacy form required both field slots, even for null.
    if !named && (body.text.is_none() || body.blocks.is_none()) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad body"));
    }
    let fields = if body.submission_id.is_some() {
        match (body.text, body.blocks) {
            (Some(Some(text)), None) => (Some(text), None),
            (None, Some(Some(blocks))) => (None, Some(blocks)),
            _ => (None, None),
        }
    } else {
        (body.text.flatten(), body.blocks.flatten())
    };
    let content = match fields {
        (Some(text), None) => PromptContent::Text { text },
        (None, Some(blocks)) => PromptContent::Blocks { blocks },
        _ => {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "give text or blocks, one of them",
            ));
        }
    };
    let req = if let Some(submission_id) = body.submission_id {
        // Keyed submissions require named fields without changing the legacy decoder.
        if !named {
            return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad body"));
        }
        let epoch = body
            .epoch
            .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "submissionId requires epoch"))?;
        validate_prompt_key(epoch, &submission_id)?;
        if matches!(&content, PromptContent::Text { text } if text.is_empty()) {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "text must not be empty",
            ));
        }
        HubRequest::AcpSubmitPrompt {
            rid: RID,
            sid,
            epoch,
            submission_id,
            content,
        }
    } else {
        let prompt = match content {
            PromptContent::Text { text } => vec![json!({"type": "text", "text": text})],
            PromptContent::Blocks { blocks } => blocks,
        };
        HubRequest::AcpPrompt {
            rid: RID,
            sid,
            epoch: body.epoch,
            prompt,
        }
    };
    act(&api.app, req, REPLY_TIMEOUT).await
}

async fn prompt_receipt(
    _: Control,
    State(api): State<ApiState>,
    Param((id, epoch, submission_id)): Param<(String, String, String)>,
) -> Result<Json<Value>, ApiError> {
    let sid = sid_of(id)?;
    let epoch = epoch
        .bytes()
        .all(|b| b.is_ascii_digit())
        .then(|| epoch.parse().ok())
        .flatten()
        .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "bad epoch"))?;
    validate_prompt_key(epoch, &submission_id)?;
    let reply = request(
        &api.app,
        HubRequest::AcpPromptReceipt {
            rid: RID,
            sid,
            epoch,
            submission_id,
        },
        REPLY_TIMEOUT,
    )
    .await?;
    let accepted = reply
        .get("accepted")
        .and_then(Value::as_bool)
        .ok_or_else(bad_reply)?;
    Ok(Json(json!({"accepted": accepted})))
}

/// The legacy route has only `sid`. On the guarded route axum requires the epoch
/// segment and deserializes it before the handler can run.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ActionPath {
    sid: String,
    epoch: Option<u64>,
}

fn reject_query_epoch(epoch: Option<u64>) -> Result<(), ApiError> {
    if epoch.is_some() {
        Err(ApiError::new(StatusCode::BAD_REQUEST, "use the epoch path"))
    } else {
        Ok(())
    }
}

#[derive(Deserialize)]
struct CancelQuery {
    epoch: Option<u64>,
}

async fn cancel(
    _: Control,
    State(api): State<ApiState>,
    Param(path): Param<ActionPath>,
    ApiQuery(query): ApiQuery<CancelQuery>,
) -> Result<Json<Value>, ApiError> {
    reject_query_epoch(query.epoch)?;
    let sid = sid_of(path.sid)?;
    act(
        &api.app,
        HubRequest::AcpCancel {
            rid: RID,
            sid,
            epoch: path.epoch,
        },
        REPLY_TIMEOUT,
    )
    .await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Permission {
    req: u64,
    epoch: u64,
    outcome: Value,
}

async fn permission(
    _: Control,
    State(api): State<ApiState>,
    Param(id): Param<String>,
    Body(body): Body,
) -> Result<Json<Value>, ApiError> {
    let sid = sid_of(id)?;
    let body: Permission = parse(&body)?;
    let req = HubRequest::AcpPermission {
        rid: RID,
        sid,
        req: body.req,
        epoch: body.epoch,
        outcome: body.outcome,
    };
    act(&api.app, req, REPLY_TIMEOUT).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Elicitation {
    req: u64,
    epoch: u64,
    response: Value,
}

async fn elicitation(
    _: Control,
    State(api): State<ApiState>,
    Param(id): Param<String>,
    Body(body): Body,
) -> Result<Json<Value>, ApiError> {
    let sid = sid_of(id)?;
    let body: Elicitation = parse(&body)?;
    let req = HubRequest::AcpElicitation {
        rid: RID,
        sid,
        req: body.req,
        epoch: body.epoch,
        response: body.response,
    };
    act(&api.app, req, REPLY_TIMEOUT).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Mode {
    mode_id: String,
    #[serde(default, deserialize_with = "wb_proto::policy::deserialize_optional")]
    epoch: Option<u64>,
}

async fn mode(
    _: Control,
    State(api): State<ApiState>,
    Param(id): Param<String>,
    Body(body): Body,
) -> Result<Json<Value>, ApiError> {
    let sid = sid_of(id)?;
    let body: Mode = parse(&body)?;
    let req = HubRequest::AcpSetMode {
        rid: RID,
        sid,
        epoch: body.epoch,
        mode_id: body.mode_id,
    };
    act(&api.app, req, CONFIG_TIMEOUT).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    id: String,
    value: ConfigValue,
    #[serde(default, deserialize_with = "wb_proto::policy::deserialize_optional")]
    epoch: Option<u64>,
}

async fn config(
    _: Control,
    State(api): State<ApiState>,
    Param(id): Param<String>,
    Body(body): Body,
) -> Result<Json<Value>, ApiError> {
    let sid = sid_of(id)?;
    let body: Config = parse(&body)?;
    let epoch = match body.epoch {
        Some(epoch) => epoch,
        None => summary(&api.app, &sid)?.created_at,
    };
    let req = HubRequest::AcpSetConfigOption {
        rid: RID,
        sid,
        epoch,
        check_epoch_first: body.epoch.is_some(),
        config_id: body.id,
        value: body.value.into(),
    };
    act(&api.app, req, CONFIG_TIMEOUT).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SetTask {
    #[serde(deserialize_with = "deserialize_task")]
    task: Option<String>,
}

async fn set_task(
    _: Control,
    State(api): State<ApiState>,
    Param(id): Param<String>,
    Body(body): Body,
) -> Result<Json<Value>, ApiError> {
    let sid = sid_of(id)?;
    let body: SetTask = parse_object(&body)?;
    let req = HubRequest::AcpSetTask {
        rid: RID,
        sid,
        task: body.task,
    };
    act(&api.app, req, REPLY_TIMEOUT).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SetPolicy {
    policy: Policy,
}

fn validate_policy(policy: &Policy) -> Result<(), ApiError> {
    policy
        .validate()
        .map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "bad body"))?;
    policy
        .check_programs()
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))
}

async fn policy(
    _: Control,
    State(api): State<ApiState>,
    Param(id): Param<String>,
    Body(body): Body,
) -> Result<Json<Value>, ApiError> {
    let sid = sid_of(id)?;
    let body: SetPolicy = parse(&body)?;
    validate_policy(&body.policy)?;
    let epoch = summary(&api.app, &sid)?.created_at;
    let req = HubRequest::AcpSetPolicy {
        rid: RID,
        sid,
        epoch,
        policy: body.policy,
    };
    act(&api.app, req, REPLY_TIMEOUT).await
}

async fn revive(
    _: Control,
    State(api): State<ApiState>,
    Param(id): Param<String>,
) -> Result<Json<Value>, ApiError> {
    let sid = sid_of(id)?;
    act(
        &api.app,
        HubRequest::AcpRevive {
            rid: RID,
            sid,
            epoch: None,
        },
        REPLY_TIMEOUT,
    )
    .await
}

async fn remove_worktree(
    _: Control,
    State(api): State<ApiState>,
    Param(id): Param<String>,
) -> Result<Json<Value>, ApiError> {
    let sid = sid_of(id)?;
    act(
        &api.app,
        HubRequest::AcpRemoveWorktree { rid: RID, sid },
        GIT_WORKTREE_TIMEOUT + REPLY_TIMEOUT,
    )
    .await
}

#[derive(Deserialize)]
struct KillQuery {
    forget: Option<bool>,
    epoch: Option<u64>,
}

/// An unpublished sid can already have an ACP actor preparing its worktree.
async fn kill(
    _: Control,
    State(api): State<ApiState>,
    Param(path): Param<ActionPath>,
    ApiQuery(query): ApiQuery<KillQuery>,
) -> Result<Json<Value>, ApiError> {
    reject_query_epoch(query.epoch)?;
    let sid = sid_of(path.sid)?;
    let forget = query.forget.unwrap_or(true);
    // A kill during worktree preparation can wait for cleanup of the checkout.
    let worktree_wait = GIT_TIMEOUT * 2 + GIT_WORKTREE_TIMEOUT + REPLY_TIMEOUT;
    if let Some(epoch) = path.epoch {
        // Only the hub can choose the kind for this incarnation. Its watch can
        // still list the previous kind, or nothing, when the request arrives.
        let req = HubRequest::SessionKill {
            rid: RID,
            sid,
            epoch,
            forget,
        };
        return act(&api.app, req, worktree_wait).await;
    }
    let kind = {
        let state = api.app.hub.state();
        hub_ready(&state.status)?;
        state.sessions.get(&sid).map(|s| s.kind)
    };
    let req = match kind {
        Some(Kind::Acp) | None => HubRequest::AcpKill {
            rid: RID,
            sid,
            epoch: None,
            forget,
            idle: false,
        },
        Some(Kind::Pty) => HubRequest::PtyKill {
            rid: RID,
            sid,
            epoch: None,
            forget,
        },
        Some(Kind::Unknown) => {
            return Err(ApiError::new(
                StatusCode::BAD_GATEWAY,
                "a session of a kind this version does not know",
            ));
        }
    };
    let wait = if kind.is_none() {
        worktree_wait
    } else {
        REPLY_TIMEOUT
    };
    act(&api.app, req, wait).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use wb_proto::hub::{Agent, Host};

    #[test]
    fn hub_errors_become_statuses() {
        use ErrorCode::*;
        let table = [
            (BadRequest, 400),
            (BadOption, 400),
            (UnknownAgent, 400),
            (NotFound, 404),
            (Conflict, 409),
            (KindMismatch, 409),
            (Busy, 409),
            (NotAlive, 409),
            (AlreadyResolved, 409),
            (Stale, 409),
            (NotRevivable, 409),
            (Faulted, 409),
            (IdConflict, 409),
            (ReceiptUnavailable, 503),
            (Timeout, 504),
            (SpawnFailed, 502),
            (AgentError, 502),
            (InputOverflow, 502),
            (Proto, 502),
            (UnknownType, 502),
            (Internal, 502),
            (Unknown, 502),
        ];
        for (code, status) in table {
            assert_eq!(status_of(code).as_u16(), status, "{code:?}");
        }
    }

    #[test]
    fn a_spawn_names_only_a_host_the_hub_listed() {
        let info = |hosts: &[&str]| HubInfo {
            version: "0.1.0".into(),
            build: None,
            proto: 1,
            started_at: 0,
            host: "hubhost".into(),
            agents: Vec::new(),
            acp_config: true,
            acp_worktree: true,
            acp_task: true,
            acp_fork: true,
            session_action_epoch: true,
            acp_incarnation_actions: true,
            prompt_receipts: true,
            hosts: hosts
                .iter()
                .map(|name| Host {
                    name: (*name).into(),
                    agents: vec![Agent {
                        name: "claude".into(),
                        label: "Claude".into(),
                    }],
                })
                .collect(),
            shells: Vec::new(),
            default_shell: String::new(),
            stale: false,
        };
        let host = |info: &HubInfo, h: Option<&str>| {
            spawn_host(info, h.map(str::to_owned)).map_err(|_| ())
        };
        let new = info(&["laptop"]);
        assert_eq!(host(&new, None), Ok(None));
        assert_eq!(host(&new, Some("hubhost")), Ok(None), "the hub's own host");
        assert_eq!(host(&new, Some("laptop")), Ok(Some("laptop".into())));
        assert_eq!(host(&new, Some("desktop")), Err(()));
        // A hub that predates remote hosts lists none.
        assert_eq!(host(&info(&[]), Some("laptop")), Err(()));
    }

    #[test]
    fn random_sids_are_sids() {
        let a = random_sid().unwrap();
        assert_eq!(a.len(), 20);
        assert!(a.starts_with("api_") && valid_sid(&a), "{a}");
        assert_ne!(a, random_sid().unwrap());
    }
}
