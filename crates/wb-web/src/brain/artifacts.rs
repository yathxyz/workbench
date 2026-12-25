//! The pages, films and builds that agents made, with their state (design F-A69).
//! Brain keeps them and works out the state; the owner's answers go there too.

use axum::extract::State;
use axum::http::Method;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::finished::acknowledger;
use super::records::RecordId;
use super::{Brain, Error, NoQuery, configured, present, write_body};
use crate::AppState;
use crate::http::{ApiQuery, Body, Param};

const ARTIFACTS: &str = "v1/artifacts";
const ANSWERED: &str = "v1/artifacts/answered";
const ACKNOWLEDGED: &str = "v1/catchup/acknowledged";
/// Brain ends an answer at a size of its own; more than this many are not asked for.
const PARTS: usize = 10;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/brain/artifacts", get(list))
        .route("/brain/artifacts/{id}", post(settle))
}

#[derive(Deserialize, Serialize)]
struct List {
    #[serde(rename(deserialize = "results"))]
    artifacts: Vec<Artifact>,
    more: bool,
    /// What the owner is shown with this list, for what they answer or acknowledge.
    cursor: String,
}

#[derive(Deserialize, Serialize)]
struct Artifact {
    id: RecordId,
    title: Option<String>,
    about: Option<String>,
    r#type: Option<String>,
    state: String,
    question: Option<String>,
    why: Option<String>,
    remark: Option<String>,
    #[serde(default)]
    replaces: Vec<Replaced>,
    project: Option<String>,
    version: Option<String>,
    open: Option<Open>,
    changed_at: Option<String>,
    news: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Replaced {
    title: Option<String>,
}

/// Where it opens: at an address, in Brain, or only on a machine.
#[derive(Deserialize, Serialize)]
struct Open {
    url: Option<String>,
    host: Option<String>,
    path: Option<String>,
    #[serde(default)]
    held: bool,
}

async fn list(
    State(app): State<AppState>,
    ApiQuery(_): ApiQuery<NoQuery>,
) -> Result<Json<List>, Error> {
    let brain = configured(&app)?;
    let list = read(brain).await;
    note(brain, list.as_ref().err());
    list.map(Json)
}

/// Logs that the list cannot be read, or can again: once for each reason, and not at each refresh of a page.
/// What Brain wrote stays out of the log.
fn note(brain: &Brain, error: Option<&Error>) {
    let mut told = brain.artifacts_faults.lock().unwrap();
    let Some(error) = error else {
        if !told.is_empty() {
            tracing::info!("the list of pages and builds can be read from Brain again");
            told.clear();
        }
        return;
    };
    let why = match error {
        Error::Refused(status, _) => format!("it answered {status}"),
        Error::Unreadable(status) => {
            format!("it answered {status}, in another form than this version reads")
        }
        _ => "it could not be asked".into(),
    };
    if !told.contains(&why) {
        tracing::warn!("the list of pages and builds cannot be read from Brain: {why}");
        told.insert(why);
    }
}

async fn read(brain: &Brain) -> Result<List, Error> {
    let part = async |offset: usize| -> Result<List, Error> {
        let offset = offset.to_string();
        let fields = [("limit", Some("200")), ("offset", Some(&*offset))];
        let url = brain.filtered_url(ARTIFACTS, fields);
        Ok(brain.send(brain.request(Method::GET, url)?).await?.1)
    };
    // The cursor stays the first one: what was written to while this read is refused then.
    let mut list = part(0).await?;
    let mut read = list.artifacts.len();
    for _ in 1..PARTS {
        if !list.more {
            break;
        }
        let next = part(read).await?;
        read += next.artifacts.len();
        list.more = next.more;
        // One that was written to meanwhile may have moved into this part.
        for artifact in next.artifacts {
            if !list.artifacts.iter().any(|a| a.id == artifact.id) {
                list.artifacts.push(artifact);
            }
        }
    }
    Ok(list)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settled {
    /// Of the list that showed it.
    cursor: String,
    /// What became of its question; without it the owner has only seen it.
    #[serde(default, deserialize_with = "present")]
    answer: Option<Answer>,
}

#[derive(Deserialize, Serialize)]
enum Answer {
    #[serde(rename = "answered")]
    Answered,
    #[serde(rename = "not needed")]
    NotNeeded,
}

async fn settle(
    State(app): State<AppState>,
    Param(id): Param<String>,
    ApiQuery(_): ApiQuery<NoQuery>,
    Body(body): Body,
) -> Result<Json<Value>, Error> {
    let Settled { cursor, answer } = write_body(&body, "bad body")?;
    let brain = configured(&app)?;
    let id = RecordId::parse(&id)?;
    let token = acknowledger(brain)?;
    let (path, told) = match answer {
        Some(answer) => (
            ANSWERED,
            json!({"id": id, "cursor": cursor, "answer": answer}),
        ),
        None => (ACKNOWLEDGED, json!({"id": id, "cursor": cursor})),
    };
    let request = brain.request(Method::POST, brain.url(path))?;
    brain.send_as::<Value>(token, request.json(&told)).await?;
    Ok(Json(json!({})))
}
