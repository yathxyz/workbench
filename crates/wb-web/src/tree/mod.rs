//! A bounded projection shared by the authenticated page and the read-only mesh
//! API. The registry, not a path in a request, selects the transcript.
mod files;
mod index;
mod record;
#[cfg(test)]
mod tests;

use std::collections::{BTreeSet, VecDeque};
use std::fs::File;
use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use crate::AppState;
use crate::api::{ApiState, Read};
use crate::http::{ApiError, ApiQuery, Param, no_store};
use crate::observed::{Registry, id_of};
use files::{Sources, valid_id};
use index::Index;

const PAGE: usize = 64;
const BODY_BYTES: usize = 16 << 10;
const CACHED_FILES: usize = 6;

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Turn,
    Message,
    Tool,
    Result,
    Agent,
    Error,
    Gap,
    Note,
}

#[derive(Clone, Serialize)]
struct Node {
    id: usize,
    parent: Option<usize>,
    kind: Kind,
    label: String,
    summary: String,
    body: bool,
    children: usize,
    errors: usize,
    open: usize,
    question: bool,
    edit: bool,
    error: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    branch: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    agent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    observed: Option<String>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Jump {
    First,
    Last,
    Message,
    Question,
    Error,
    Edit,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Direction {
    Next,
    Prev,
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Query {
    agent: Option<String>,
    around: Option<usize>,
    children: Option<usize>,
    after: Option<usize>,
    jump: Option<Jump>,
    from: Option<usize>,
    direction: Option<Direction>,
    since: Option<String>,
    body: Option<usize>,
    revision: Option<String>,
    offset: Option<usize>,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Answer {
    Page {
        revision: String,
        total: usize,
        target: Option<usize>,
        nodes: Vec<Node>,
        ancestors: Vec<Node>,
        reset: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        notice: Option<&'static str>,
    },
    Body {
        text: String,
        next: Option<usize>,
    },
}

fn bad() -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, "invalid tree query")
}
fn stale() -> ApiError {
    ApiError::new(
        StatusCode::CONFLICT,
        "transcript changed; request the page again",
    )
}
fn missing() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "no such observed session")
}

impl Query {
    fn validate(&self) -> Result<(), ApiError> {
        let modes = [self.around, self.children, self.body]
            .into_iter()
            .flatten()
            .count()
            + usize::from(self.jump.is_some())
            + usize::from(self.since.is_some());
        if modes > 1
            || self.after.is_some() && self.children.is_none()
            || (self.from.is_some() || self.direction.is_some()) && self.jump.is_none()
            || self.revision.is_some() != self.body.is_some()
            || self.offset.is_some() && self.body.is_none()
            || self.agent.as_deref().is_some_and(|s| !valid_id(s))
        {
            return Err(bad());
        }
        Ok(())
    }
}

impl Index {
    fn jump(&self, jump: Jump, q: &Query) -> Option<usize> {
        let total = self.rows.len();
        let matches = |n: &&Node| match jump {
            Jump::Question => n.question,
            Jump::Edit => n.edit,
            Jump::Error => n.error,
            _ => false,
        };
        match jump {
            Jump::First => self.rows.first(),
            Jump::Last => self.rows.last(),
            Jump::Message => self
                .rows
                .iter()
                .rev()
                .find(|n| matches!(n.kind, Kind::Turn | Kind::Message)),
            _ if matches!(q.direction, Some(Direction::Prev)) => {
                let before = q.from.map_or(total, |n| n.saturating_sub(1).min(total));
                self.rows[..before].iter().rev().find(matches)
            }
            _ => self.rows[q.from.unwrap_or(0).min(total)..]
                .iter()
                .find(matches),
        }
        .map(|n| n.id)
    }

    fn answer(
        &self,
        q: &Query,
        file: Option<&File>,
        registry: &Registry,
        root: &str,
    ) -> Result<Answer, ApiError> {
        let total = self.rows.len();
        let revision = format!("{}:{total}", self.generation);
        let cursor = |r: &str| {
            r.split_once(':').and_then(|(g, n)| {
                (g == self.generation)
                    .then(|| n.parse::<usize>().ok().filter(|v| *v <= total))
                    .flatten()
            })
        };
        if let Some(id) = q.body {
            let known = q.revision.as_deref().and_then(cursor).ok_or_else(stale)?;
            if id == 0 || id > known {
                return Err(bad());
            }
            let text = if let Some(file) = file {
                self.body(file, id).map_err(|_| stale())?
            } else {
                self.rows[id - 1].summary.clone()
            };
            let start = q.offset.unwrap_or(0);
            if !text.is_char_boundary(start) {
                return Err(bad());
            }
            let end = text.floor_char_boundary((start + BODY_BYTES).min(text.len()));
            return Ok(Answer::Body {
                text: text[start..end].to_owned(),
                next: (end < text.len()).then_some(end),
            });
        }
        let delta = q
            .since
            .as_deref()
            .and_then(cursor)
            .filter(|n| total - *n <= PAGE);
        let reset = q.since.is_some() && delta.is_none();
        let (target, selected): (_, Vec<&Node>) = if let Some(n) = delta {
            (None, self.rows[n..].iter().collect())
        } else if let Some(parent) = q.children {
            if parent > total {
                return Err(bad());
            }
            let start = q.after.unwrap_or(0).min(total);
            let page: Vec<_> = self.rows[start..]
                .iter()
                .filter(|n| n.parent.unwrap_or(0) == parent)
                .take(PAGE)
                .collect();
            (page.first().map(|n| n.id), page)
        } else {
            let target = match q.jump {
                Some(j) => self.jump(j, q),
                None => q.around.or(Some(total)).filter(|n| (1..=total).contains(n)),
            };
            let start = target
                .unwrap_or(total)
                .saturating_sub(PAGE / 2 + 1)
                .min(total.saturating_sub(PAGE));
            (target, self.rows[start..].iter().take(PAGE).collect())
        };
        // Include updated ancestor counts in a delta. Parent chains are bounded
        // by construction: turn -> tool -> result or worker.
        let mut path = BTreeSet::new();
        for n in &selected {
            let mut up = n.parent;
            while let Some(id) = up {
                path.insert(id);
                up = self.rows[id - 1].parent;
            }
            if let Some(id) = n.branch {
                path.insert(id);
            }
        }
        let project = |node: &Node| {
            let mut n = node.clone();
            if let Some(agent) = &node.agent {
                let id = id_of(&format!("{root}/{agent}"));
                if registry.get(&id).is_some() {
                    n.observed = Some(id);
                }
            }
            n
        };
        let nodes = selected
            .into_iter()
            .map(|n| {
                path.remove(&n.id);
                project(n)
            })
            .collect();
        let ancestors = path
            .into_iter()
            .map(|id| project(&self.rows[id - 1]))
            .collect();
        Ok(Answer::Page {
            revision,
            total,
            target,
            nodes,
            ancestors,
            reset,
            notice: file
                .is_none()
                .then_some("History is not available here. Showing recent observed activity."),
        })
    }
}

// Keep the lock that chooses a cache entry out of all disk operations. Cloned
// handles let two readers of the same file share a single incremental scan.
type Entries = VecDeque<(String, Arc<Mutex<Index>>)>;
pub(crate) struct Reader {
    sources: Sources,
    cache: Mutex<Entries>,
}

impl Reader {
    pub(crate) fn local() -> Self {
        Self {
            sources: Sources::local(),
            cache: Mutex::default(),
        }
    }

    fn entry(&self, key: String) -> Arc<Mutex<Index>> {
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        let index = cache
            .iter()
            .position(|(k, _)| *k == key)
            .and_then(|i| cache.remove(i))
            .map(|(_, v)| v)
            .unwrap_or_default();
        cache.push_front((key, index.clone()));
        cache.truncate(CACHED_FILES);
        index
    }

    fn query(
        &self,
        registry: &Registry,
        host: &str,
        id: &str,
        q: &Query,
    ) -> Result<Answer, ApiError> {
        q.validate()?;
        let mut session = registry.get(id).ok_or_else(missing)?;
        let root = format!(
            "{}/{}/{}",
            session.host, session.harness, session.session_id
        );
        let own = session
            .key
            .strip_prefix(&root)
            .and_then(|s| s.strip_prefix('/'))
            .map(str::to_owned);
        let agent = q.agent.as_deref().or(own.as_deref());
        if let Some(agent) = agent {
            if let Some(child) = registry.get(&id_of(&format!("{root}/{agent}"))) {
                session = child;
            }
            if session.transcript_path.is_none()
                || own.is_some() && session.key != format!("{root}/{agent}")
            {
                session.transcript_path =
                    registry.get(&id_of(&root)).and_then(|r| r.transcript_path);
            }
        }
        if session.host == host
            && let Ok(mut file) = self.sources.open(&session, agent)
        {
            let key = format!("{root}/{}", agent.unwrap_or_default());
            let entry = self.entry(key);
            let mut index = entry.lock().unwrap_or_else(|e| e.into_inner());
            if index.update(&mut file, &self.sources, &session).is_ok() {
                return index.answer(q, Some(&file), registry, &root);
            }
        }
        // Never substitute a parent's transcript or its observed messages for
        // a child for which there is no report.
        if let Some(agent) = agent
            && session.key != format!("{root}/{agent}")
        {
            session.tail.clear();
        }
        Index::tail(&session).answer(q, None, registry, &root)
    }
}

async fn read(app: AppState, id: String, query: Query) -> Result<Response, ApiError> {
    let answer = tokio::task::spawn_blocking(move || {
        let observed = app.observed.as_ref().ok_or_else(missing)?;
        app.trees
            .query(&observed.registry, &app.cfg.host, &id, &query)
    })
    .await
    .map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "cannot read session"))??;
    Ok(no_store(Json(answer).into_response()))
}

pub(crate) async fn mesh(
    _: Read,
    State(api): State<ApiState>,
    Param(id): Param<String>,
    ApiQuery(query): ApiQuery<Query>,
) -> Result<Response, ApiError> {
    read(api.app.clone(), id, query).await
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new().route(
        "/observed/{id}/tree",
        get(
            |State(app): State<AppState>,
             Param(id): Param<String>,
             ApiQuery(q): ApiQuery<Query>| read(app, id, q),
        ),
    )
}
