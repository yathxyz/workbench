//! The sessions that finished and whose closing record the owner has not read (design
//! F-A57). Brain keeps the records, and that they were read; of a session that ended
//! without one this server keeps that its owner has seen it.

use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use axum::extract::State;
use axum::http::{Method, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{StreamExt, TryStreamExt, stream};
use serde::de::IgnoredAny;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::process::Command;
use tokio::time::timeout;

use super::records::RecordId;
use super::{Brain, Error, NoQuery, configured, present, write_body};
use crate::AppState;
use crate::http::{ApiQuery, Body, Param};
use crate::observed::{closing, id_of};

const CATCHUP: &str = "v1/catchup";
const ACKNOWLEDGED: &str = "v1/catchup/acknowledged";
const TAG: &str = "closing-record";
const READS: usize = 4; // at a time
const TEXT_MAX: usize = 8 << 10;
const OPENING: Duration = Duration::from_secs(20);

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/finished", get(list))
        .route("/finished/{id}", post(seen))
}

#[derive(Deserialize)]
struct Feed {
    changes: Vec<Change>,
    cursor: String,
}

#[derive(Deserialize)]
struct Change {
    at: String,
    node: Changed,
}

#[derive(Deserialize)]
struct Changed {
    id: RecordId,
    /// Only a closing record that is there has it.
    #[serde(default, deserialize_with = "present")]
    acknowledged: Option<Option<IgnoredAny>>,
}

#[derive(Deserialize)]
struct Node {
    title: Option<String>,
    body: Option<String>,
    identifiers: Vec<Identifier>,
}

#[derive(Deserialize)]
struct Identifier {
    scheme: String,
    value: String,
}

/// What a record's title and identifier say of its session.
#[derive(Clone, Default)]
struct Whose {
    project: Option<String>,
    session: Option<String>,
}

#[derive(Serialize)]
struct Finished {
    id: RecordId,
    at: String,
    number: Option<String>,
    /// The name of its project.
    name: String,
    #[serde(flatten)]
    told: closing::Told,
    text: String,
    /// The record is not in Brain, which has only that the session finished.
    apart: bool,
}

#[derive(Serialize)]
struct List {
    records: Vec<Finished>,
    /// What the owner is shown with this list, for what they acknowledge.
    cursor: String,
}

async fn list(
    State(app): State<AppState>,
    ApiQuery(_): ApiQuery<NoQuery>,
) -> Result<Json<List>, Error> {
    let brain = configured(&app)?;
    let fields = [
        ("new", Some("1")),
        ("kind", Some("note")),
        ("tag", Some(TAG)),
        ("limit", Some("200")),
    ];
    let url = brain.filtered_url(CATCHUP, fields);
    let (_, feed): (_, Feed) = brain.send(brain.request(Method::GET, url)?).await?;
    let app = &app;
    let unread = |c: &Change| matches!(c.node.acknowledged, Some(None));
    let records = stream::iter(feed.changes.into_iter().filter(unread))
        .map(|change| async move {
            match node(brain, change.node.id).await {
                Ok(node) => Ok(Some(finished(app, change, node).await)),
                // Taken away since the feed named it.
                Err(Error::RecordNotFound) => Ok(None),
                Err(e) => Err(e),
            }
        })
        .buffered(READS)
        .try_filter_map(async |record| Ok(record))
        .try_collect()
        .await?;
    Ok(Json(List {
        records,
        cursor: feed.cursor,
    }))
}

async fn node(brain: &Brain, id: RecordId) -> Result<Node, Error> {
    Ok(brain
        .send(brain.request(Method::GET, id.url(brain))?)
        .await?
        .1)
}

async fn finished(app: &AppState, change: Change, node: Node) -> Finished {
    let whose = whose(&node);
    let mut text = node.body.unwrap_or_default();
    let mut told = closing::told(&text);
    let mut apart = false;
    if let (None, Some(dir), Some(project)) = (&told, &app.cfg.projects_dir, &whose.project) {
        let own = dir.join(project).join("CLOSING-RECORD.md");
        if let Ok(own) = tokio::fs::read_to_string(own).await {
            told = closing::told(&own);
            apart = told.is_some();
            if apart {
                text = own;
            }
        }
    }
    let host = &app.cfg.host;
    let record = (whose.session.as_ref()).map(|s| id_of(&format!("{host}/claude/{s}")));
    Finished {
        id: change.node.id,
        at: change.at,
        number: record.and_then(|id| Some(app.numbers.of(&id)?.to_string())),
        name: whose.project.or(node.title).unwrap_or_default(),
        told: told.unwrap_or_else(|| closing::Told::of(&text)),
        text,
        apart,
    }
}

fn whose(node: &Node) -> Whose {
    let project = node.title.as_deref().and_then(|t| t.split_once(':'));
    let mut ids = node.identifiers.iter().filter(|i| i.scheme == "closing");
    let session = ids.next().and_then(|i| i.value.split_once(':'));
    Whose {
        project: (project.map(|(name, _)| name.to_owned())).filter(|n| closing::project(n)),
        session: session.map(|(session, _)| session.to_owned()),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Seen {
    /// Of the list that showed the record; none for a session that ended without one.
    cursor: Option<String>,
    /// Opens the session again with this.
    text: Option<String>,
}

fn refused(message: impl Into<String>) -> Error {
    Error::Refused(StatusCode::CONFLICT, message.into())
}

/// The token that says for the owner what they have read or answered.
pub(super) fn acknowledger(brain: &Brain) -> Result<&Path, Error> {
    brain.acknowledge_token_file.as_deref().ok_or_else(|| {
        refused(
            "brain.acknowledgeTokenFile is not set in web.json, so Workbench cannot tell Brain what you have read or answered",
        )
    })
}

/// The owner has read of the end of a session, and may go on with it.
async fn seen(
    State(app): State<AppState>,
    Param(id): Param<String>,
    ApiQuery(_): ApiQuery<NoQuery>,
    Body(body): Body,
) -> Result<Json<Value>, Error> {
    let Seen { cursor, text } = write_body(&body, "bad body")?;
    let text = text.as_deref().map(str::trim);
    if text.is_some_and(|t| t.is_empty() || t.len() > TEXT_MAX || t.contains('\0')) {
        return Err(Error::BadRequest("bad text"));
    }
    if let Some(cursor) = cursor {
        let brain = configured(&app)?;
        let id = RecordId::parse(&id)?;
        let token = acknowledger(brain)?;
        // Opened first, so that a text is not lost with the record when the session does not open.
        if let Some(text) = text {
            let whose = whose(&node(brain, id).await?);
            can_open(&app, &whose).await?;
            open(&app, &whose, text).await.map_err(refused)?;
        }
        let request = brain.request(Method::POST, brain.url(ACKNOWLEDGED))?;
        let read = json!({"id": id, "cursor": cursor});
        let read = brain.send_as::<Value>(token, request.json(&read)).await;
        if text.is_some() {
            read.map_err(|_| refused("It goes on with your text, but Brain did not take that you have read its record"))?;
        } else {
            read?;
        }
    } else {
        let registry = app.observed.as_ref().map(|o| &o.registry);
        let ended = registry.and_then(|r| Some((r, r.get(&id).filter(|s| s.lost)?)));
        let Some((registry, session)) = ended else {
            return Err(Error::RecordNotFound);
        };
        if let Some(text) = text {
            let whose = Whose {
                project: session.leads,
                session: Some(session.session_id),
            };
            can_open(&app, &whose).await?;
            open(&app, &whose, text).await.map_err(refused)?;
        }
        registry.seen(&id);
    }
    Ok(Json(json!({})))
}

/// Whether the project's folder still names this session as the one to open again.
async fn can_open(app: &AppState, whose: &Whose) -> Result<(), Error> {
    let (Some(dir), Some(project), Some(session)) =
        (&app.cfg.projects_dir, &whose.project, &whose.session)
    else {
        return Err(refused("Workbench does not know how to open this session"));
    };
    let last = tokio::fs::read_to_string(dir.join(project).join("SESSION")).await;
    let last = last.map_err(|_| refused(format!("{project} has no session to open again")))?;
    if last.split_whitespace().next() != Some(session) {
        return Err(refused(format!("{project} has had another session since")));
    }
    let key = format!("{}/claude/{session}", app.cfg.host);
    let registry = app.observed.as_ref().map(|o| &o.registry);
    let open = registry.and_then(|r| r.get(&id_of(&key)));
    if open.is_some_and(|s| s.ended_at.is_none()) {
        return Err(refused("this session is open: write to it there"));
    }
    Ok(())
}

async fn open(app: &AppState, whose: &Whose, text: &str) -> Result<(), String> {
    let dir = app.cfg.projects_dir.as_deref().unwrap_or(Path::new("/"));
    let run = Command::new(dir.join("open-again.sh"))
        .arg(whose.project.as_deref().unwrap_or_default())
        .args([text, "owner"])
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output();
    let why = match timeout(OPENING, run).await {
        Ok(Ok(out)) if out.status.success() => return Ok(()),
        Ok(Ok(out)) => String::from_utf8_lossy(&out.stderr).trim().to_owned(),
        Ok(Err(e)) => e.to_string(),
        Err(_) => "it took too long".to_owned(),
    };
    Err(format!("the session did not open: {why}"))
}
