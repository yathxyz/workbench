//! Observed sessions over the API (design §3.8.3): the events the hosts send in, and
//! the records built from them.

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{ApiState, Control, Events, Read};
use crate::git_metadata;
use crate::http::{ApiError, Body, Param};
use crate::number::Number;
use crate::observed::{
    For, ObservedSession, Says, Stops, TaskIs, WorksIn, closing, excerpt, place, valid_session_id,
};
use crate::steer::{self, Receipt, Receipts};
use crate::title;
use crate::util::now_ms;

/// Of what a session says of itself, in characters.
const DECLARED_MAX: usize = 200;
/// Of what a session finished with.
const RESULT_MAX: usize = 200;
/// A session does not end under the hands of its owner: not so soon after they typed in it.
const TYPED: u64 = 15 * 60_000;

pub fn routes() -> Router<ApiState> {
    Router::new()
        .route("/events", post(ingest))
        .route("/declare", post(declare))
        .route("/declare/stop", post(stops))
        .route("/finish", post(finish))
        .route("/observed", get(list))
        .route("/observed/{id}", get(one))
        .route("/observed/{id}/message", post(message))
        .route("/observed/{id}/messages", get(messages))
        .route("/steer", post(steer))
        .route("/observed/{id}/tree", get(crate::tree::mesh))
        .route("/observed/{id}/fork", post(fork))
}

/// Files one event with the client's host as both its source and the only allowed parent host.
async fn ingest(
    Events(client): Events,
    State(api): State<ApiState>,
    Body(body): Body,
) -> Result<StatusCode, ApiError> {
    let bad = |message: String| ApiError::new(StatusCode::BAD_REQUEST, message);
    let mut event: Value = serde_json::from_slice(&body).map_err(|_| bad("bad body".into()))?;
    // Config validation gives every client with the events scope a host.
    let host = client.host.as_deref().unwrap_or_default();
    let runs_in = event["wbSession"].as_str().map(str::to_owned);
    let before = runs_in.as_deref().and_then(|sid| api.app.title_of(sid));
    let here = host == api.app.cfg.host;
    let place = if here { place(&event) } else { None };
    let told = event["parent"]["agent_id"].is_string();
    let harness = event["harness"]
        .as_str()
        .filter(|h| matches!(*h, "claude" | "codex"));
    if here
        && !told
        && let Some(harness) = harness.map(str::to_owned)
        && event["payload"]["agent_id"].is_string()
    {
        let app = api.app.clone();
        let registry = api.registry.clone();
        let look = move || {
            let payload = &event["payload"];
            let id = |k: &str| payload[k].as_str().unwrap_or_default();
            let key = format!(
                "{}/{harness}/{}/{}",
                app.cfg.host,
                id("session_id"),
                id("agent_id")
            );
            if !registry.placed(&key)
                && let Some(parent) = app.trees.parent(&harness, payload)
            {
                event["parent"] = parent;
            }
            event
        };
        event = (tokio::task::spawn_blocking(look).await)
            .map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal error"))?;
    }
    let now = now_ms();
    let file = || api.registry.ingest(host, event, now);
    let id = (api.app.steer.after(&api.registry, now, file)).map_err(bad)?;
    // The agent waits for the answer, and nothing in it comes from the look.
    if api.registry.unseen(&id) {
        let api = api.clone();
        tokio::spawn(async move { super::look(&api).await });
    }
    if let Some(dir) = place
        && let Ok(lookup) = api.lookups.clone().try_acquire_owned()
    {
        let (registry, id) = (api.registry.clone(), id.clone());
        tokio::task::spawn_blocking(move || {
            let _lookup = lookup;
            if let Some((repo, repo_root)) = git_metadata::repo_at(&dir) {
                registry.works(&id, WorksIn { repo, repo_root });
            }
        });
    }
    // The event is filed whether or not a title is found.
    tokio::spawn(async move {
        if here {
            title::find(&api.app, id).await;
        }
        if let Some(sid) = runs_in
            && api.app.title_of(&sid) != before
        {
            api.app.tell(&sid);
        }
    });
    Ok(StatusCode::NO_CONTENT)
}

async fn fork(
    _: Control,
    State(api): State<ApiState>,
    Param(id): Param<String>,
    Body(body): Body,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    crate::fork::start(api.app.clone(), id, &body).await
}

/// What a session says of itself (design §3.8.3).
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Declared {
    harness: String,
    session_id: String,
    at: Option<u64>,
    /// Absent when what it said last still holds.
    says: Option<Says>,
    #[serde(default)]
    text: String,
    /// The number of the agent it waits for.
    agent: Option<String>,
    /// The task in Brain it waits for.
    task: Option<String>,
}

async fn declare(
    Events(client): Events,
    State(api): State<ApiState>,
    Body(body): Body,
) -> Result<Json<Value>, ApiError> {
    let bad = |message: &str| ApiError::new(StatusCode::BAD_REQUEST, message);
    let said: Declared = serde_json::from_slice(&body).map_err(|_| bad("bad body"))?;
    let parts = said
        .text
        .split(|c: char| c.is_whitespace() || c.is_control());
    let text = parts
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let word = match said.says {
        Some(_) if text.is_empty() => return Err(bad("say it in a few words")),
        Some(_) if text.chars().count() > DECLARED_MAX => {
            return Err(bad(&format!("at most {DECLARED_MAX} characters")));
        }
        Some(says) => Some((says, text)),
        None => None,
    };
    if said.says == Some(Says::Answered) {
        return Err(bad("only its owner's words make it so"));
    }
    // The record of a helper is not of a session.
    if !valid_session_id(&said.session_id) {
        return Err(bad("bad sessionId"));
    }
    let waits = match (said.agent, said.task) {
        (None, None) => None,
        _ if said.says != Some(Says::Waits) => {
            return Err(bad("only one that waits names an agent or a task"));
        }
        (Some(name), None) => {
            let number = Number::read(&name);
            let number =
                number.ok_or_else(|| bad(&format!("{name} is not the number of an agent")));
            Some(For::Agent(number?))
        }
        (None, Some(task)) => Some(For::Task(open_task(&api, &task).await?)),
        _ => return Err(bad("it waits for an agent or for a task")),
    };
    let host = client.host.as_deref().unwrap_or_default();
    let key = format!("{host}/{}/{}", said.harness, said.session_id);
    let now = now_ms();
    let at = said.at.map_or(now, |at| at.min(now));
    let status = api.registry.say(&key, word, waits, (at, now));
    let status = status.map_err(|e| ApiError::new(StatusCode::CONFLICT, e))?;
    Ok(Json(json!({"status": status})))
}

/// The id of the task that `name` stands for, which must still be to be done.
async fn open_task(api: &ApiState, name: &str) -> Result<String, ApiError> {
    let no = |message: String| ApiError::new(StatusCode::CONFLICT, message);
    let brain = api.app.brain.as_ref();
    let brain = brain.ok_or_else(|| no("Workbench has no Brain to look for a task".into()))?;
    let task = (brain.task(name).await)
        .map_err(|_| no("Brain does not answer: say it in words instead".into()))?;
    let task = task.ok_or_else(|| no(format!("Workbench sees no task {name} in Brain")))?;
    match task.is {
        _ if task.repeats => Err(no(
            "a task that repeats is never done: say it in words".into()
        )),
        TaskIs::Open => Ok(task.id),
        TaskIs::Done => Err(no("the task is done: look, and go on".into())),
        TaskIs::Dropped => Err(no("the task was cancelled: look, and go on".into())),
    }
}

/// Whether the session that sends this stop is to be asked how things stand. The stop is
/// not filed, so asking twice does no harm.
async fn stops(
    Events(client): Events,
    State(api): State<ApiState>,
    Body(body): Body,
) -> Result<Json<Stops>, ApiError> {
    let bad = |message: String| ApiError::new(StatusCode::BAD_REQUEST, message);
    let event: Value = serde_json::from_slice(&body).map_err(|_| bad("bad body".into()))?;
    let host = client.host.as_deref().unwrap_or_default();
    // What the stop left running may have begun since the last look.
    super::look(&api).await;
    let id = |k: &str| event[k].as_str().or(event["payload"][k].as_str());
    let sid = id("session_id").unwrap_or_default().to_owned();
    let key = format!("{host}/{}/{sid}", event["harness"].as_str().unwrap_or(""));
    let mut stops = api.registry.stops(host, event, now_ms()).map_err(bad)?;
    // Its owner may have written since it finished.
    if stops.ends
        && let Ok((s, _)) = api.registry.unfinished(&key, None)
    {
        stops.ends = !just_typed(&typed(&api, s).await?);
    }
    Ok(Json(stops))
}

/// What the owner typed into a session of this host, and when.
async fn typed(api: &ApiState, s: ObservedSession) -> Result<Vec<(u64, String)>, ApiError> {
    let app = api.app.clone();
    let read =
        tokio::task::spawn_blocking(move || app.trees.typed(&s, app.cfg.coordinator.as_deref()))
            .await;
    let read = read.ok().and_then(Result::ok);
    let error = "Workbench cannot read this conversation";
    read.ok_or_else(|| ApiError::new(StatusCode::CONFLICT, error))
}

fn just_typed(typed: &[(u64, String)]) -> bool {
    let last = typed.iter().map(|(at, _)| *at).max();
    last.is_some_and(|at| now_ms() < at + TYPED)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Finishing {
    harness: String,
    session_id: String,
    /// The text of its closing record.
    record: String,
    /// Where the record is saved. Without it only the check is made.
    note: Option<String>,
    /// The process of the session's command that asks.
    pid: Option<u32>,
}

/// Whether a session may finish, and that it has: with its closing record saved as
/// `note` it ends with this turn. A refusal names all that stands in the way.
async fn finish(
    Events(client): Events,
    State(api): State<ApiState>,
    Body(body): Body,
) -> Result<Json<Value>, ApiError> {
    let bad = |message: &str| ApiError::new(StatusCode::BAD_REQUEST, message);
    let no = |message: String| ApiError::new(StatusCode::CONFLICT, message);
    let said: Finishing = serde_json::from_slice(&body).map_err(|_| bad("bad body"))?;
    if !valid_session_id(&said.session_id) {
        return Err(bad("bad sessionId"));
    }
    let host = client.host.as_deref().unwrap_or_default();
    if host != api.app.cfg.host {
        return Err(no(
            "only a session on Workbench's own host can finish".into()
        ));
    }
    let key = format!("{host}/{}/{}", said.harness, said.session_id);
    super::look(&api).await;
    let (session, runs) = api.registry.unfinished(&key, said.pid).map_err(no)?;
    let cwd = session.cwd.clone();
    let typed = typed(&api, session).await?;
    let now = now_ms();
    if just_typed(&typed) {
        let word = Some((Says::Answered, "answered you".to_owned()));
        (api.registry.say(&key, word, None, (now, now))).map_err(no)?;
        return Ok(Json(json!({"answered": true})));
    }
    let typed: Vec<String> = typed.into_iter().map(|(_, text)| text).collect();
    let mut wrong: Vec<String> = runs.iter().map(|r| format!("still running: {r}")).collect();
    let closing = closing::read(&said.record, &typed, api.app.cfg.coordinator.as_deref())
        .map_err(|w| wrong.extend(w));
    let closing = match closing {
        Ok(closing) if wrong.is_empty() => closing,
        _ => return Err(no(wrong.join("\n"))),
    };
    let Some(note) = said.note else {
        let mut folders = closing.folders;
        folders.extend(cwd);
        return Ok(Json(json!({"folders": folders})));
    };
    let result = excerpt(&closing.result, RESULT_MAX);
    let status = (api
        .registry
        .finish(&key, said.pid, (note, result), (now, now)))
    .map_err(no)?;
    Ok(Json(json!({"status": status})))
}

async fn list(_: Read, State(api): State<ApiState>) -> Json<Value> {
    Json(json!({"sessions": api.registry.list()}))
}

async fn one(
    _: Read,
    State(api): State<ApiState>,
    Param(id): Param<String>,
) -> Result<Json<ObservedSession>, ApiError> {
    match api.registry.get(&id) {
        Some(session) => Ok(Json(session)),
        None => Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "no such observed session",
        )),
    }
}

/// Queues the owner's message for one observed session or sub-agent.
async fn message(
    _: Control,
    State(api): State<ApiState>,
    Param(id): Param<String>,
    Body(body): Body,
) -> Result<Json<Receipt>, ApiError> {
    let message = steer::parse(&body)?;
    let receipt = api.app.steer.send(&api.registry, &id, message, now_ms())?;
    Ok(Json(receipt))
}

async fn messages(
    _: Read,
    State(api): State<ApiState>,
    Param(id): Param<String>,
) -> Result<Json<Receipts>, ApiError> {
    Ok(Json(api.app.steer.receipts(
        &api.registry,
        &id,
        now_ms(),
    )?))
}

/// The `owner-steer` mod asks for one session of its own host, and says what became of
/// what it holds.
async fn steer(
    Events(client): Events,
    State(api): State<ApiState>,
    Body(body): Body,
) -> Result<Json<Value>, ApiError> {
    let ask = steer::parse(&body)?;
    let host = client.host.clone().unwrap_or_default();
    let exchange = move || {
        let unit = api.app.cfg.coordinator_unit.as_deref();
        (api.app.steer).exchange(&api.registry, &host, unit, &ask, now_ms())
    };
    let messages = (tokio::task::spawn_blocking(exchange).await)
        .map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal error"))?;
    Ok(Json(json!({"messages": messages})))
}
