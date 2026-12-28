//! The sessions that finished and whose closing record the owner has not read (design
//! F-A57). second-brain keeps the records, and that they were read; of a session that ended
//! without one this server keeps that its owner has seen it.

use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use axum::extract::State;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::process::Command;
use tokio::time::timeout;

use super::{Error, Found, Query, Row, configured, conflict, fields, now};
use crate::AppState;
use crate::http::{Body, Param};
use crate::observed::{closing, id_of};

/// How many are shown; one more is asked for, to say that there are more.
const SHOWN: usize = 200;
const UNREAD: Query = &[
    ("tag", "closing-record"),
    ("without", "seen"),
    ("full", "1"),
    ("limit", "201"),
];
const TEXT_MAX: usize = 8 << 10;
const OPENING: Duration = Duration::from_secs(20);

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/finished", get(list))
        .route("/finished/{id}", post(seen))
}

/// What a record's title and names say of its session.
#[derive(Clone, Default)]
struct Whose {
    project: Option<String>,
    session: Option<String>,
}

#[derive(Serialize)]
struct Finished {
    id: String,
    /// What the owner is shown, for what they acknowledge.
    base: Option<i64>,
    at: Option<String>,
    number: Option<String>,
    /// The name of its project.
    name: String,
    #[serde(flatten)]
    told: closing::Told,
    text: String,
    /// The record is not in second-brain, which has only that the session finished.
    apart: bool,
}

async fn list(State(app): State<AppState>) -> Result<Json<Value>, Error> {
    let Found { found } = configured(&app)?.get(&["find"], UNREAD).await?;
    let more = found.len() > SHOWN;
    let mut records = Vec::new();
    for row in found.into_iter().take(SHOWN) {
        records.push(finished(&app, row).await);
    }
    Ok(Json(json!({ "records": records, "more": more })))
}

async fn finished(app: &AppState, row: Row) -> Finished {
    let whose = whose(&row);
    let mut text = row.body["text"].as_str().unwrap_or_default().to_owned();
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
        id: row.id,
        base: row.base,
        at: row.made_at,
        number: record.and_then(|id| Some(app.numbers.of(&id)?.to_string())),
        name: whose.project.unwrap_or(row.title),
        told: told.unwrap_or_else(|| closing::Told::of(&text)),
        text,
        apart,
    }
}

fn whose(row: &Row) -> Whose {
    let project = row.title.split_once(':');
    let mut names = row.body["names"].as_array().into_iter().flatten();
    let session = names.find_map(|n| n.as_str()?.strip_prefix("closing:")?.split_once(':'));
    Whose {
        project: (project.map(|(name, _)| name.to_owned())).filter(|n| closing::project(n)),
        session: session.map(|(session, _)| session.to_owned()),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Seen {
    /// Of the record as it was shown; none for a session that ended without one.
    base: Option<i64>,
    /// Opens the session again with this.
    text: Option<String>,
}

/// The owner has read of the end of a session, and may go on with it.
async fn seen(
    State(app): State<AppState>,
    Param(id): Param<String>,
    Body(body): Body,
) -> Result<Json<Value>, Error> {
    let Seen { base, text } = fields(&body)?;
    let text = text.as_deref().map(str::trim);
    if text.is_some_and(|t| t.is_empty() || t.len() > TEXT_MAX || t.contains('\0')) {
        return Err(Error::BadRequest("bad text"));
    }
    if let Some(base) = base {
        let brain = configured(&app)?;
        brain.acknowledger()?;
        // Opened first, so that a text is not lost with the record when the session does not open.
        if let Some(text) = text {
            let record = brain.show(&id).await?;
            if record.base != Some(base) {
                return Err(conflict(
                    "this record has changed since you read it: read it again",
                ));
            }
            let whose = whose(&record);
            can_open(&app, &whose).await?;
            open(&app, &whose, text).await.map_err(conflict)?;
        }
        let read = brain.set(&id, base, json!({"seen": now()})).await;
        if text.is_some() {
            read.map_err(|_| conflict("It goes on with your text, but second-brain did not take that you have read its record"))?;
        } else {
            read?;
        }
    } else {
        let registry = app.observed.as_ref().map(|o| &o.registry);
        let ended = registry.and_then(|r| Some((r, r.get(&id).filter(|s| s.lost)?)));
        let Some((registry, session)) = ended else {
            return Err(Error::NotFound(String::new()));
        };
        if let Some(text) = text {
            let whose = Whose {
                project: session.leads,
                session: Some(session.session_id),
            };
            can_open(&app, &whose).await?;
            open(&app, &whose, text).await.map_err(conflict)?;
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
        return Err(conflict("Workbench does not know how to open this session"));
    };
    let last = tokio::fs::read_to_string(dir.join(project).join("SESSION")).await;
    let last = last.map_err(|_| conflict(format!("{project} has no session to open again")))?;
    if last.split_whitespace().next() != Some(session) {
        return Err(conflict(format!("{project} has had another session since")));
    }
    let key = format!("{}/claude/{session}", app.cfg.host);
    let registry = app.observed.as_ref().map(|o| &o.registry);
    let open = registry.and_then(|r| r.get(&id_of(&key)));
    if open.is_some_and(|s| s.ended_at.is_none()) {
        return Err(conflict("this session is open: write to it there"));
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
