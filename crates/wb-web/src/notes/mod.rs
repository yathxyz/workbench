//! Notes, the journal and appends (design §3.5.5, edwind spec §11.3), and Brain's
//! flashcards, decks and reviews through edwind (edwin `docs/steps.md`, "Cards and
//! reviews from brain"): each route is a `call` to edwind over `edit.sock`, and the
//! `value` of its `result` is the response body. While edwind is unreachable, or
//! `web.json` names no `editSocket`, every route is 503 (R11.8). Paths are relative to
//! `/api`.

use std::time::Duration;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::AppState;
use crate::edit_client::{EditError, EditHandle, NOT_RUNNING};
use crate::http::{ApiError, ApiQuery, Body, not_found};

/// edwind reads every page of cards in one command, each page waiting up to 15 s on Brain.
const CARDS_WAIT: Duration = Duration::from_secs(120);
/// Longer than edwind's own 15 s wait on Brain, so that its answer, not ours, says
/// whether a review was stored.
const BRAIN_WAIT: Duration = Duration::from_secs(30);
/// Brain takes 1 to 500 reviews at once, and pages of at most 200.
const REVIEWS_AT_ONCE: usize = 500;
const REVIEWS_PAGE: u64 = 200;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/nodes", get(nodes))
        .route("/links", get(links))
        .route("/cards", get(cards))
        .route("/decks", get(decks))
        .route("/reviews", get(reviews).post(reviews_add))
        // `GET /api/journal` was removed with the prototype (design §3.5.5).
        .route("/journal", post(journal).get(not_found))
        .route("/notes/append", post(append))
}

/// Whether the notes directory is in use; the frontend hides notes features otherwise.
/// From edwind's `status` (`notesExists`), false while edwind is not up.
pub async fn exists(app: &AppState) -> bool {
    app.edit_status()
        .await
        .is_some_and(|s| s["notesExists"] == true)
}

type Reply = Result<Json<Value>, ApiError>;

/// `call cmd args` on edwind, or 503 when there is none to call.
async fn forward(edit: Option<&EditHandle>, cmd: &str, args: Value) -> Reply {
    let Some(edit) = edit else {
        return Err(not_running());
    };
    edit.call(cmd, args)
        .await
        .map(Json)
        .map_err(|e| e.into_api())
}

fn not_running() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, NOT_RUNNING)
}

/// The request body as a JSON object; anything else is 400.
fn object(body: &[u8]) -> Result<Map<String, Value>, ApiError> {
    match serde_json::from_slice::<Value>(body) {
        Ok(Value::Object(map)) => Ok(map),
        Ok(_) => Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid request: expected a JSON object",
        )),
        Err(e) => Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            format!("invalid request: {e}"),
        )),
    }
}

/// A required string field of a request body.
fn required_str<'a>(body: &'a Map<String, Value>, key: &str) -> Result<&'a str, ApiError> {
    body.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, format!("{key} required")))
}

#[derive(Deserialize)]
struct NodesQuery {
    limit: Option<u64>,
}

async fn nodes(State(app): State<AppState>, ApiQuery(q): ApiQuery<NodesQuery>) -> Reply {
    forward(
        app.edit.as_ref(),
        "notes-nodes",
        json!([{"limit": q.limit}]),
    )
    .await
}

async fn links(State(app): State<AppState>) -> Reply {
    forward(app.edit.as_ref(), "notes-links", json!([])).await
}

/// A Brain command through edwind. A condition keeps edwind's fields for the browser:
/// `{error, condition, status?, review?, unknownOutcome?}`.
async fn brain(edit: Option<&EditHandle>, cmd: &str, args: Value, wait: Duration) -> Response {
    let Some(edit) = edit else {
        return not_running().into_response();
    };
    match edit.call_within(cmd, args, wait).await {
        Ok(value) => Json(value).into_response(),
        Err(EditError::Condition {
            condition,
            report,
            detail,
        }) => brain_error(&condition, report, &detail),
        Err(e) => e.into_api().into_response(),
    }
}

/// Brain's refusal keeps Brain's status where it is one the browser can act on; a 401
/// would read as being signed out of Workbench, so it is 403 here (the body keeps 401).
fn brain_error(condition: &str, report: String, detail: &Value) -> Response {
    let brain_status = detail["status"].as_u64();
    let status = match condition {
        "brain-unavailable" => StatusCode::SERVICE_UNAVAILABLE,
        "brain-refused" => match brain_status {
            Some(401) => StatusCode::FORBIDDEN,
            Some(s @ (400 | 403 | 404 | 409 | 413 | 422 | 429)) => {
                StatusCode::from_u16(s as u16).unwrap_or(StatusCode::BAD_GATEWAY)
            }
            _ => StatusCode::BAD_GATEWAY,
        },
        "wrong-type-argument" => StatusCode::BAD_REQUEST,
        _ => StatusCode::BAD_GATEWAY,
    };
    let mut body = json!({"error": report, "condition": condition});
    for key in ["status", "unknownOutcome"] {
        if let Some(v) = detail.get(key).filter(|v| !v.is_null()) {
            body[key] = v.clone();
        }
    }
    // The 1-based index of the review Brain refused, as a number, which the view drops before sending the rest.
    let review = match &detail["review"] {
        Value::String(n) => n.parse::<u64>().ok(),
        v => v.as_u64(),
    };
    if let Some(n) = review {
        body["review"] = json!(n);
    }
    (status, Json(body)).into_response()
}

async fn cards(State(app): State<AppState>) -> Response {
    brain(app.edit.as_ref(), "brain-cards", json!([]), CARDS_WAIT).await
}

async fn decks(State(app): State<AppState>) -> Response {
    brain(app.edit.as_ref(), "brain-decks", json!([]), BRAIN_WAIT).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReviewsQuery {
    after: Option<String>,
    limit: Option<u64>,
}

/// One page of reviews in the order Brain received them: `?after=` a cursor from an
/// earlier answer (digits), `?limit=` 1 to 200.
async fn reviews(State(app): State<AppState>, ApiQuery(q): ApiQuery<ReviewsQuery>) -> Response {
    let mut args = Map::new();
    if let Some(after) = q.after {
        if after.is_empty() || after.len() > 20 || !after.bytes().all(|b| b.is_ascii_digit()) {
            return ApiError::new(StatusCode::BAD_REQUEST, "after is a cursor: digits")
                .into_response();
        }
        args.insert("after".into(), json!(after));
    }
    if let Some(limit) = q.limit {
        if !(1..=REVIEWS_PAGE).contains(&limit) {
            return ApiError::new(StatusCode::BAD_REQUEST, "limit is 1 to 200").into_response();
        }
        args.insert("limit".into(), json!(limit));
    }
    brain(
        app.edit.as_ref(),
        "brain-reviews",
        json!([args]),
        BRAIN_WAIT,
    )
    .await
}

/// `{reviews}`, 1 to 500 of Brain's review objects; Brain checks each and stores all or none.
async fn reviews_add(State(app): State<AppState>, Body(body): Body) -> Response {
    let body = match object(&body) {
        Ok(body) => body,
        Err(e) => return e.into_response(),
    };
    match body.get("reviews").and_then(Value::as_array) {
        Some(list) if (1..=REVIEWS_AT_ONCE).contains(&list.len()) && list.iter().all(is_review) => {
            brain(
                app.edit.as_ref(),
                "brain-reviews-add",
                json!([{"reviews": list}]),
                BRAIN_WAIT,
            )
            .await
        }
        _ => ApiError::new(
            StatusCode::BAD_REQUEST,
            "reviews: a list of 1 to 500 reviews {id, card, grade, reviewed_at}",
        )
        .into_response(),
    }
}

/// A review with Brain's required fields; Brain checks the rest.
fn is_review(r: &Value) -> bool {
    r["id"].is_string()
        && r["card"].is_string()
        && r["grade"].is_i64()
        && r["reviewed_at"].is_string()
}

async fn journal(State(app): State<AppState>, Body(body): Body) -> Reply {
    let body = object(&body)?;
    let day = required_str(&body, "day")?;
    forward(app.edit.as_ref(), "notes-journal", json!([{"day": day}])).await
}

/// `{path, text, by}`; `by` defaults to this web when the caller gives none.
async fn append(State(app): State<AppState>, Body(body): Body) -> Reply {
    let body = object(&body)?;
    let path = required_str(&body, "path")?;
    let text = required_str(&body, "text")?;
    let by = body
        .get("by")
        .filter(|by| by.is_object())
        .cloned()
        .unwrap_or_else(|| json!({"kind": "web"}));
    forward(
        app.edit.as_ref(),
        "notes-append",
        json!([{"path": path, "text": text, "by": by}]),
    )
    .await
}
