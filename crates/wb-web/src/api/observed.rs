//! Observed sessions over the API (design §3.8.3): the events the hosts send in, and
//! the records built from them.

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{Value, json};

use super::{ApiState, Control, Events, Read};
use crate::git_metadata;
use crate::http::{ApiError, Body, Param};
use crate::observed::{ObservedSession, WorksIn, place};
use crate::steer::{self, Receipt, Receipts};
use crate::title;
use crate::util::now_ms;

pub fn routes() -> Router<ApiState> {
    Router::new()
        .route("/events", post(ingest))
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
    if here && !told && event["harness"] == "claude" && event["payload"]["agent_id"].is_string() {
        let app = api.app.clone();
        let registry = api.registry.clone();
        let look = move || {
            let payload = &event["payload"];
            let id = |k: &str| payload[k].as_str().unwrap_or_default();
            let key = format!(
                "{}/claude/{}/{}",
                app.cfg.host,
                id("session_id"),
                id("agent_id")
            );
            if !registry.placed(&key)
                && let Some(parent) = app.trees.parent(payload)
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
    let id = (api.app.steer.before(&api.registry, now, file)).map_err(bad)?;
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
    let host = client.host.as_deref().unwrap_or_default();
    let messages = api.app.steer.exchange(&api.registry, host, &ask, now_ms());
    Ok(Json(json!({"messages": messages})))
}
