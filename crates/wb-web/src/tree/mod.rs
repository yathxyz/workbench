//! A bounded projection shared by the authenticated page and the read-only mesh
//! API. The registry, not a path in a request, selects the transcript.
mod afar;
mod codex;
mod context;
mod does;
mod entry;
mod files;
mod find;
mod index;
mod record;
mod search;
pub(crate) mod send;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod told;
mod worker;

use std::collections::{BTreeSet, VecDeque};
use std::fs::File;
use std::io::{self, BufReader};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, MutexGuard};

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::AppState;
use crate::api::{ApiState, Read};
use crate::http::{ApiError, ApiQuery, Param, no_store};
use crate::hub::HubStatus;
use crate::observed::{Is, ObservedSession, OwnFile, Registry, id_of};
use crate::util::now_ms;
pub(crate) use afar::Afar;
use afar::Reasons;
use context::{Attachments, Compacted, Draft, Tokens};
use files::{Sources, valid_id};
use find::{Hit, Turn, Words};
use index::{Index, extent, state};
use record::Doing;
pub(crate) use record::headline;

const PAGE: usize = 64;
const PAGE_MAX: usize = 1024;
/// Rows that are asked for by their ids.
const IDS_MAX: usize = 256;
/// Of one call on a page; `children` lists the rest.
const WORKERS_SHOWN: usize = 64;
/// Of one edit on a row.
const FILES_SHOWN: usize = 16;
const BODY_BYTES: usize = 16 << 10;
/// Longest prompt that a fork takes, in bytes.
pub(crate) const FORK_TEXT_MAX: usize = 64 << 10;
const CACHED_FILES: usize = 64;
/// About 1 KiB each at most. The file just read is kept even if it has more on its own.
const CACHED_ROWS: usize = 200_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Turn,
    Message,
    /// Thinking whose words are saved.
    Thought,
    Tool,
    Result,
    Agent,
    Error,
    Gap,
    Note,
}

#[derive(Clone, PartialEq, Serialize)]
struct Node {
    /// A record's position in this index; workers count apart, above all records. A new
    /// index may count differently; `key` names the same entry in both.
    id: usize,
    key: String,
    parent: Option<usize>,
    /// On what the agent said and called: the first of these in the same model response,
    /// so in the same round of its loop.
    #[serde(skip_serializing_if = "Option::is_none")]
    step: Option<usize>,
    kind: Kind,
    /// Of a call: `run`, `read`, `search`, `edit`, `web`, `message`, `helper` or `other`.
    #[serde(skip_serializing_if = "Option::is_none")]
    does: Option<&'static str>,
    label: String,
    summary: String,
    /// What the owner or the agent says, with its lines, where `summary` cuts it.
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    body: bool,
    children: usize,
    errors: usize,
    open: usize,
    question: bool,
    edit: bool,
    error: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    took: Option<u64>,
    /// Of a call: absent until it is `done`, `failed` or `stopped`. Of a worker: absent when not known.
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<&'static str>,
    /// Of a note: `compaction`, `interruption`, `notice`, `agent`, `task`, `context`, `owner`
    /// or `command`.
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<&'static str>,
    /// Of a read or an edit: the paths, the first [`FILES_SHOWN`] of them.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    files: Vec<String>,
    /// Of an edit: how many lines it added and removed.
    #[serde(skip_serializing_if = "Option::is_none")]
    lines: Option<[usize; 2]>,
    /// Of a compaction: how much the model had in front of it before and after.
    #[serde(skip_serializing_if = "Option::is_none")]
    tokens: Option<[Option<u64>; 2]>,
    /// Characters of the entry; of a call with its results.
    size: usize,
    /// Of a prompt, and of the task that heads a worker's transcript: what came of it.
    #[serde(skip_serializing_if = "Option::is_none")]
    did: Option<Box<Did>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    doing: Option<Doing>,
    #[serde(skip_serializing_if = "Option::is_none")]
    branch: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    agent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    observed: Option<String>,
}

/// Everything below one prompt, counted while the records are read.
#[derive(Clone, Default, PartialEq, Serialize)]
struct Did {
    calls: usize,
    runs: usize,
    reads: usize,
    edits: usize,
    searches: usize,
    webs: usize,
    messages: usize,
    helpers: usize,
    others: usize,
    /// Different files changed.
    files: usize,
    /// Failed calls and errors, without those of helpers.
    failed: usize,
    /// Absent while it runs.
    #[serde(skip_serializing_if = "Option::is_none")]
    ended: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    answer: Option<Said>,
    /// When something last happened there.
    #[serde(skip)]
    seen: Option<u64>,
    /// The index's tick when this changed without a new row below it.
    #[serde(skip)]
    tick: usize,
}

/// The last thing the agent said when no call follows it.
#[derive(Clone, PartialEq, Serialize)]
struct Said {
    id: usize,
    text: String,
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

/// A filter on what `find` looks through.
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Only {
    You,
    Agent,
    Error,
    Edit,
}

/// Where `find` looks, if not only in what the rows show.
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Within {
    All,
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Query {
    agent: Option<String>,
    around: Option<usize>,
    node: Option<String>,
    children: Option<usize>,
    after: Option<usize>,
    jump: Option<Jump>,
    from: Option<usize>,
    direction: Option<Direction>,
    since: Option<String>,
    body: Option<usize>,
    raw: Option<usize>,
    entry: Option<usize>,
    /// Of an entry: the long text to go on with, from `offset`.
    field: Option<String>,
    /// Rows by their ids, with commas between them.
    ids: Option<String>,
    context: Option<usize>,
    revision: Option<String>,
    offset: Option<usize>,
    limit: Option<usize>,
    find: Option<String>,
    kind: Option<Only>,
    #[serde(rename = "in")]
    within: Option<Within>,
    /// Nobody waits for the answer any more.
    #[serde(skip)]
    gone: Arc<AtomicBool>,
}

/// The agent whose transcript this is, for a heading above the page.
#[derive(Default, Serialize)]
struct Head {
    name: String,
    /// The observed session read, also when it was asked for by its number.
    observed: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    number: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    spoken: Option<String>,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    agent_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    doing: Option<Doing>,
    /// From the session down to the agent that started this one.
    trail: Vec<Step>,
    /// The name of its program, for a title: nothing depends on it.
    harness: String,
    can: Can,
    lacks: Vec<Lack>,
    /// Of a worker.
    #[serde(skip_serializing_if = "Option::is_none")]
    did: Option<Box<Did>>,
}

/// What can be done with this history.
#[derive(Default, Serialize)]
struct Can {
    message: Able,
    fork: Able,
    raw: Able,
    /// Whether more of it comes while it is read.
    live: Able,
}

/// `true`, or why not.
#[derive(Serialize)]
#[serde(untagged)]
enum Able {
    Yes(bool),
    No(&'static str),
}

impl Default for Able {
    fn default() -> Self {
        Self::Yes(true)
    }
}

impl From<Option<&'static str>> for Able {
    fn from(reason: Option<&'static str>) -> Self {
        reason.map_or_else(Self::default, Self::No)
    }
}

/// A kind of thing that this history cannot show: `thinking`, `task`, `compaction`, `tokens`,
/// `helpers` or `branches`. The same reason has the same words in every harness.
#[derive(Clone, Serialize)]
struct Lack {
    what: &'static str,
    why: &'static str,
}

const NO_THINKING: Lack = Lack {
    what: "thinking",
    why: "Its thinking is not saved in readable words.",
};
const NO_TASK: Lack = Lack {
    what: "task",
    why: "The task of a helper is not saved in readable words.",
};
const NO_SUMMARY: Lack = Lack {
    what: "compaction",
    why: "The summary of a compaction is not saved in readable words.",
};

#[derive(Serialize)]
struct Step {
    name: String,
    observed: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    agent: Option<String>,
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
        agent: Box<Head>,
        reset: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        notice: Option<&'static str>,
    },
    Body {
        text: String,
        next: Option<usize>,
    },
    Entry(Value),
    Context {
        revision: String,
        /// Whether this is what was there before the entry, as at an own message.
        before: bool,
        /// The last entry that counts; null before the first message.
        last: Option<Box<Node>>,
        total: usize,
        nodes: Vec<Node>,
        /// What to give as `after` for the next page.
        next: Option<usize>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tokens: Option<Tokens>,
        attached: Attachments,
        #[serde(skip_serializing_if = "Option::is_none")]
        compacted: Option<Box<Compacted>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        draft: Option<Draft>,
        fork: Possible,
        /// Why nothing can be said of this entry; everything else is empty then.
        #[serde(skip_serializing_if = "Option::is_none")]
        unknown: Option<&'static str>,
    },
    Found {
        revision: String,
        total: usize,
        hits: Vec<Hit>,
        more: bool,
        /// Of a search in every word: what to give as `after` for the rest.
        #[serde(skip_serializing_if = "Option::is_none")]
        next: Option<usize>,
        /// It ended before all was searched, because it took too long.
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        cut: bool,
        /// How far it came then: when the last entry that it judged was written.
        #[serde(skip_serializing_if = "Option::is_none")]
        until: Option<u64>,
    },
}

/// Whether a new session can start from an entry.
#[derive(Serialize)]
struct Possible {
    possible: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
    /// Where it runs, unless in a new worktree.
    #[serde(skip_serializing_if = "Option::is_none")]
    cwd: Option<String>,
}

/// An entry of a session as a place to start a new one from.
pub(crate) struct Point {
    pub session: ObservedSession,
    /// Where that started.
    pub cwd: String,
    /// The harness's id of the last record that the new session keeps; none keeps nothing.
    pub last: Option<String>,
    /// The model that spoke last up to there.
    pub model: Option<String>,
    /// The entry, for the link back to it.
    pub key: String,
    pub summary: String,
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
        let place = self.body.or(self.raw).or(self.entry).or(self.context);
        let modes = [
            self.around,
            self.children,
            self.body,
            self.raw,
            self.entry,
            self.context,
        ]
        .into_iter()
        .flatten()
        .count()
            + usize::from(self.jump.is_some())
            + usize::from(self.node.is_some())
            + usize::from(self.since.is_some())
            + usize::from(self.ids.is_some())
            + usize::from(self.find.is_some());
        if modes > 1
            || (self.kind.is_some() || self.within.is_some()) && self.find.is_none()
            || (self.find.as_ref()).is_some_and(|text| text.len() > find::TEXT_MAX)
            || (self.limit).is_some_and(|n| !(1..=PAGE_MAX).contains(&n))
            || self.after.is_some()
                && self.children.or(self.context).is_none()
                && self.within.is_none()
            || (self.from.is_some() || self.direction.is_some()) && self.jump.is_none()
            || place.is_some() && self.revision.is_none()
            || self.offset.is_some() && self.body.or(self.raw).is_none() && self.field.is_none()
            || self.field.is_some() && self.entry.is_none()
            || self.agent.as_deref().is_some_and(|s| !valid_id(s))
        {
            return Err(bad());
        }
        Ok(())
    }
}

impl Index {
    fn lacks(&self) -> Vec<Lack> {
        let [said, silent] = self.thought;
        let [task, summary] = self.sealed;
        let all = [
            (silent && !said, NO_THINKING),
            (task, NO_TASK),
            (summary, NO_SUMMARY),
        ];
        let all = all.into_iter().filter(|(lacks, _)| *lacks);
        all.map(|(_, lack)| lack).collect()
    }

    /// The position in the file that an id belongs to.
    fn place(&self, id: usize) -> usize {
        match self.node(id) {
            Some(n) if id > self.rows.len() => n.parent.unwrap_or(0),
            _ => id,
        }
    }

    fn revision(&self) -> String {
        format!("{}:{}.{}", self.generation, self.rows.len(), self.tick)
    }

    /// The rows and the tick that a revision of this generation had.
    fn cursor(&self, revision: &str) -> Option<(usize, usize)> {
        let (rows, tick) = revision
            .strip_prefix(&*self.generation)?
            .strip_prefix(':')?
            .split_once('.')?;
        let at = (rows.parse().ok()?, tick.parse().ok()?);
        (at.0 <= self.rows.len() && at.1 <= self.tick).then_some(at)
    }

    /// Why no session can start from this history, whatever the entry.
    fn unforkable(session: &ObservedSession, agent: Option<&str>) -> Option<&'static str> {
        if agent.is_some() {
            return Some(
                "a subagent has no session of its own; fork the session that started it, at the call that did",
            );
        }
        match session.harness.as_str() {
            "claude" => None,
            _ => Some("sessions of its kind cannot be forked at an entry"),
        }
    }

    /// The last record of a fork at a row, and the directory it runs in.
    fn fork_at(
        &self,
        id: usize,
        session: &ObservedSession,
        agent: Option<&str>,
    ) -> Result<(Option<usize>, String), &'static str> {
        if let Some(reason) = Self::unforkable(session, agent) {
            return Err(reason);
        }
        let last = self.cut(self.place(id))?;
        if let Some(record) = last
            && !self.current(record)?
        {
            return Err("it is on a branch that the session has left");
        }
        let cwd = self.cwd.clone();
        Ok((last, cwd.ok_or(NOWHERE)?))
    }

    /// A row as a hit, with its line and the marks in it.
    fn hit(&self, n: &Node, (line, marks): (String, Vec<usize>)) -> Hit {
        let mut top = n;
        while let Some(up) = top.parent.and_then(|id| self.node(id)) {
            top = up;
        }
        Hit {
            node: n.clone(),
            line,
            marks,
            turn: (top.id != n.id).then(|| Turn {
                id: top.id,
                key: top.key.clone(),
                summary: top.summary.clone(),
            }),
        }
    }

    fn find(&self, text: &str, only: Option<Only>, limit: usize) -> (Vec<Hit>, bool) {
        let words = Words::new(text);
        let mut found: Vec<(f32, usize, &Node, Vec<usize>)> = Vec::new();
        for n in self
            .rows
            .iter()
            .chain(self.workers(0))
            .filter(|n| n.wanted(text, only))
        {
            if let Some((score, marks)) = words.find(&n.line()) {
                // Between equal matches, what was said or who did it says more than output.
                let bonus = match n.kind {
                    Kind::Turn | Kind::Agent => 4.0,
                    Kind::Message => 2.0,
                    Kind::Result | Kind::Note => -4.0,
                    _ => 0.0,
                };
                found.push((score + bonus, self.place(n.id), n, marks));
            }
        }
        found.sort_by(|a, b| match text.trim().is_empty() {
            true => b.1.cmp(&a.1),
            false => b.0.total_cmp(&a.0).then(b.1.cmp(&a.1)),
        });
        let more = found.len() > limit;
        found.truncate(limit);
        let hits = found.into_iter();
        let hits = hits.map(|(_, _, n, marks)| self.hit(n, find::show(&n.line(), &marks)));
        (hits.collect(), more)
    }

    fn jump(&self, jump: Jump, q: &Query) -> Option<usize> {
        let total = self.rows.len();
        // A worker stands where its call does.
        let from = q.from.map(|id| self.place(id));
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
                let before = from.map_or(total, |n| n.saturating_sub(1).min(total));
                self.rows[..before].iter().rev().find(matches)
            }
            _ => self.rows[from.unwrap_or(0).min(total)..]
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
        head: Head,
        fork: impl Fn(usize) -> Possible,
    ) -> Result<Answer, ApiError> {
        let total = self.rows.len();
        let limit = q.limit.unwrap_or(PAGE);
        let revision = self.revision();
        let cursor = |r: &str| self.cursor(r);
        // The positions in a query count in the index of the page they came from.
        let known = match q.revision.as_deref() {
            Some(r) => cursor(r).ok_or_else(stale)?.0,
            None => total,
        };
        if let Some(text) = &q.find {
            let (hits, more) = self.find(text, q.kind, limit.min(PAGE));
            let hits = hits.into_iter().map(|mut hit| {
                self.observe(&mut hit.node, registry, root);
                hit
            });
            return Ok(Answer::Found {
                revision,
                total,
                hits: hits.collect(),
                more,
                next: None,
                cut: false,
                until: None,
            });
        }
        if let Some(id) = q.context {
            let id = self.place(id);
            if id == 0 || id > known {
                return Err(bad());
            }
            let cut = file.ok_or(AWAY);
            let known = match cut.and_then(|file| Ok((file, self.cut(id)?))) {
                Ok((file, last)) => {
                    let draft = self.own(id).then(|| self.draft(file, id)).transpose();
                    let draft = draft.map_err(|_| stale())?;
                    let context = self.context(file, last).map_err(|_| stale())?;
                    context.map(|c| (c, last.and_then(|r| self.last_row(r)), draft))
                }
                Err(reason) => Err(reason),
            };
            let unknown = known.as_ref().err().copied();
            let (context, last, draft) = known.unwrap_or_default();
            let show = |n: &Node| {
                let mut n = n.clone();
                self.observe(&mut n, registry, root);
                n
            };
            let after = q.after.unwrap_or(0);
            let mut rest = context.entries.iter().filter(|n| **n > after);
            let nodes: Vec<Node> = (rest.by_ref().take(limit))
                .map(|n| show(&self.rows[n - 1]))
                .collect();
            return Ok(Answer::Context {
                revision,
                before: self.own(id),
                last: last.map(|n| Box::new(show(n))),
                total: context.entries.len(),
                next: rest.next().and(nodes.last()).map(|n| n.id),
                nodes,
                tokens: context.tokens.or_else(|| self.told_tokens(id)),
                attached: context.attached,
                compacted: context.compacted.map(Box::new),
                draft,
                fork: match (fork(id), unknown) {
                    // It keeps what is shown here.
                    (f, Some(reason)) if f.possible => Possible {
                        possible: false,
                        reason: Some(reason),
                        cwd: None,
                    },
                    (f, _) => f,
                },
                unknown,
            });
        }
        if let Some(id) = q.entry {
            // A worker and a result are part of their call.
            let id = self.place(id);
            if id == 0 || id > known {
                return Err(bad());
            }
            let up = self.rows[id - 1].parent;
            let up = up.filter(|p| self.rows[p - 1].kind == Kind::Tool);
            let id = up.unwrap_or(id);
            let entry = self.entry(file, id).map_err(|_| stale())?;
            if let Some(field) = &q.field {
                let (text, next) = (entry.field(field, q.offset.unwrap_or(0))).ok_or_else(bad)?;
                return Ok(Answer::Body { text, next });
            }
            let mut entry = entry.answer();
            let workers: Vec<Node> = (self.workers(0).filter(|n| n.parent == Some(id)))
                .take(PAGE_MAX)
                .map(|n| {
                    let mut n = n.clone();
                    self.observe(&mut n, registry, root);
                    n
                })
                .collect();
            if !workers.is_empty() {
                entry["workers"] = json!(workers);
            }
            return Ok(Answer::Entry(entry));
        }
        if let Some(id) = q.raw {
            // A worker is no record; the call that started it is.
            let id = self.place(id);
            if id == 0 || id > known {
                return Err(bad());
            }
            let start = q.offset.unwrap_or(0) as u64;
            let (mut bytes, more) = match file {
                Some(file) => self.raw(file, id, start, BODY_BYTES).map_err(|_| stale())?,
                None => (Vec::new(), false),
            };
            if let Err(e) = std::str::from_utf8(&bytes) {
                // A page ends between characters, so only a wrong offset starts within one.
                if e.valid_up_to() == 0 {
                    return Err(bad());
                }
                bytes.truncate(e.valid_up_to());
            }
            return Ok(Answer::Body {
                next: more.then_some(start as usize + bytes.len()),
                text: String::from_utf8(bytes).map_err(|_| bad())?,
            });
        }
        if let Some(id) = q.body {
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
            .filter(|(n, _)| total - *n <= limit);
        let reset = q.since.is_some() && delta.is_none();
        let (target, selected): (_, Vec<&Node>) = if let Some((n, _)) = delta {
            (None, self.rows[n..].iter().collect())
        } else if let Some(ids) = &q.ids {
            let ids: Option<BTreeSet<usize>> = ids.split(',').map(|n| n.parse().ok()).collect();
            let ids = ids.filter(|ids| ids.len() <= IDS_MAX).ok_or_else(bad)?;
            let rows: Option<Vec<_>> = ids.into_iter().map(|id| self.node(id)).collect();
            (None, rows.ok_or_else(bad)?)
        } else if let Some(parent) = q.children {
            if parent != 0 && self.node(parent).is_none() {
                return Err(bad());
            }
            let after = q.after.unwrap_or(0);
            let page: Vec<_> = self.rows[after.min(total)..]
                .iter()
                .chain(self.workers(0).filter(|n| n.id > after))
                .filter(|n| n.parent.unwrap_or(0) == parent)
                .take(limit)
                .collect();
            (page.first().map(|n| n.id), page)
        } else {
            let target = match (q.jump, &q.node) {
                (Some(j), _) => self.jump(j, q),
                (_, Some(key)) => {
                    let mut all = self.rows.iter().chain(self.workers(0));
                    all.find(|n| n.key == *key).map(|n| n.id)
                }
                _ => q.around.or(Some(total)).filter(|n| self.node(*n).is_some()),
            };
            let start = target
                .map_or(total, |id| self.place(id))
                .saturating_sub(limit / 2 + 1)
                .min(total.saturating_sub(limit));
            (target, self.rows[start..].iter().take(limit).collect())
        };
        // The workers of the calls on the page come with them, and in a delta those that
        // changed. Include updated ancestor counts too. Parent chains are bounded by
        // construction: turn -> tool -> result or worker.
        let mut path = BTreeSet::new();
        let shown: BTreeSet<usize> = (selected.iter())
            .flat_map(|n| {
                [
                    Some(n.id),
                    n.parent,
                    n.parent.and_then(|p| self.node(p)?.parent),
                ]
            })
            .flatten()
            .collect();
        let mut crew: Vec<&Node> = Vec::new();
        let mut counts = std::collections::HashMap::new();
        for n in self.workers(delta.map_or(0, |d| d.1)) {
            let count = counts.entry(n.parent).or_insert(0);
            let wanted = Some(n.id) == target
                || delta.is_some()
                || n.parent.is_some_and(|p| shown.contains(&p)) && *count < WORKERS_SHOWN;
            if wanted && !shown.contains(&n.id) {
                *count += 1;
                crew.push(n);
            }
        }
        path.extend(crew.iter().map(|n| n.id));
        path.extend(delta.into_iter().flat_map(|(_, tick)| self.touched(tick)));
        for n in selected.iter().chain(&crew) {
            let mut up = n.parent;
            while let Some(id) = up {
                path.insert(id);
                up = self.node(id).and_then(|n| n.parent);
            }
            if let Some(id) = n.branch {
                path.insert(id);
            }
        }
        // The work on a prompt can end without a row below it.
        if let Some((_, tick)) = delta {
            let ended = |n: &&Node| n.did.as_ref().is_some_and(|d| d.tick > tick);
            path.extend(self.rows.iter().filter(ended).map(|n| n.id));
        }
        let project = |node: &Node| {
            let mut n = node.clone();
            self.observe(&mut n, registry, root);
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
            .filter_map(|id| self.node(id).map(project))
            .collect();
        Ok(Answer::Page {
            revision,
            total,
            target,
            nodes,
            ancestors,
            agent: Box::new(head),
            reset,
            notice: file
                .is_none()
                .then_some("History is not available here. Showing recent observed activity."),
        })
    }

    fn observe(&self, node: &mut Node, registry: &Registry, root: &str) {
        if let Some(agent) = &node.agent {
            let id = id_of(&format!("{root}/{agent}"));
            node.observed = registry.get(&id).map(|_| id);
        }
    }
}

impl Node {
    /// Whether a search looks at it: without words and a kind only at the owner's prompts.
    fn wanted(&self, text: &str, only: Option<Only>) -> bool {
        match only {
            Some(Only::You) => self.question,
            Some(Only::Agent) => self.kind == Kind::Agent,
            Some(Only::Error) => self.error,
            Some(Only::Edit) => self.edit,
            None => !text.trim().is_empty() || self.question,
        }
    }

    /// What it shows, on one line.
    fn line(&self) -> String {
        match self.kind {
            Kind::Tool | Kind::Agent => format!("{} {}", self.label, self.summary),
            _ => (self.text.as_ref().unwrap_or(&self.summary)).replace('\n', " "),
        }
    }
}

// Keep the lock that chooses a cache entry out of all disk operations. Cloned
// handles let two readers of the same file share a single incremental scan.
struct Entry {
    key: String,
    index: Arc<Mutex<Index>>,
    rows: usize,
}

/// A history that was found: its index is up to date, and `file` is missing when there is
/// only the observed tail.
struct Reading<'a> {
    index: &'a Index,
    file: Option<&'a File>,
    session: &'a ObservedSession,
    /// The key of its session's record.
    root: &'a str,
    agent: Option<&'a str>,
    /// Where the session's files are.
    sources: &'a Sources,
    /// Of a session whose files are elsewhere and whose history is here all the same.
    afar: Option<&'static Reasons>,
    notice: Option<&'static str>,
}

impl Reading<'_> {
    /// The file for a fork, which only a session of this user can have.
    fn forkable(&self) -> Result<&File, &'static str> {
        match (self.file, self.afar) {
            (Some(_), Some(why)) => Err(why.fork),
            (file, _) => file.ok_or(AWAY),
        }
    }
}

const AWAY: &str = "its history is not available here";
const NOWHERE: &str = "its transcript names no directory";
pub(crate) const ENDED: &str = "it has ended";

pub(crate) struct Reader {
    sources: Sources,
    cache: Mutex<VecDeque<Entry>>,
    afar: Afar,
}

impl Reader {
    pub(crate) fn new(afar: Afar) -> Self {
        Self {
            sources: Sources::local(),
            cache: Mutex::default(),
            afar,
        }
    }

    fn cache(&self) -> MutexGuard<'_, VecDeque<Entry>> {
        self.cache.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn entry(&self, key: String) -> Arc<Mutex<Index>> {
        let mut cache = self.cache();
        let entry = cache
            .iter()
            .position(|e| e.key == key)
            .and_then(|i| cache.remove(i))
            .unwrap_or_else(|| Entry {
                key,
                index: Arc::default(),
                rows: 0,
            });
        let index = entry.index.clone();
        cache.push_front(entry);
        cache.truncate(CACHED_FILES);
        index
    }

    /// Drops the indexes unused for longest until the rest fit.
    fn fit(&self, index: &Arc<Mutex<Index>>, rows: usize) {
        let mut cache = self.cache();
        if let Some(entry) = cache.iter_mut().find(|e| Arc::ptr_eq(&e.index, index)) {
            entry.rows = rows;
        }
        while cache.len() > 1 && cache.iter().map(|e| e.rows).sum::<usize>() > CACHED_ROWS {
            cache.pop_back();
        }
    }

    fn query(
        &self,
        registry: &Registry,
        host: &str,
        session: &ObservedSession,
        q: &Query,
    ) -> Result<Answer, ApiError> {
        q.validate()?;
        if q.within.is_some() {
            return self.search(registry, host, session, q, search::TIME);
        }
        self.with(registry, host, session, q.agent.as_deref(), |at| {
            let mut head = self.head(registry, &at);
            let away = at.file.is_none().then_some(AWAY);
            let ended = at.session.ended_at.map(|_| ENDED);
            head.can.fork = (at
                .forkable()
                .err()
                .or_else(|| Index::unforkable(at.session, at.agent)))
            .or_else(|| at.index.cwd.is_none().then_some(NOWHERE))
            .into();
            head.can.raw = away.into();
            let still = (at.notice.and(at.afar)).map(|why| why.silent);
            head.can.live = away.or(ended).or(still).into();
            let fork = |id| {
                let at = (at.forkable()).and_then(|_| at.index.fork_at(id, at.session, at.agent));
                Possible {
                    possible: at.is_ok(),
                    reason: at.as_ref().err().copied(),
                    cwd: at.ok().map(|(_, cwd)| cwd),
                }
            };
            let mut answer = (at.index).answer(q, at.file, registry, at.root, head, fork)?;
            if let Answer::Page { notice, .. } = &mut answer {
                *notice = at.notice.or(*notice);
            }
            Ok(answer)
        })
    }

    /// Where a new session from the entry `key` starts, or why there can be none.
    pub(crate) fn point(
        &self,
        registry: &Registry,
        host: &str,
        id: &str,
        key: &str,
        revision: &str,
    ) -> Result<Point, ApiError> {
        let refuse = |reason| {
            let text = format!("cannot be forked: {reason}");
            ApiError::new(StatusCode::CONFLICT, text)
        };
        let session = registry.get(id).ok_or_else(missing)?;
        self.with(registry, host, &session, None, |at| {
            let file = at.forkable().map_err(refuse)?;
            let known = at.index.cursor(revision).ok_or_else(stale)?.0;
            let mut rows = at.index.rows[..known].iter().chain(at.index.workers(0));
            let node = rows.find(|n| n.key == key).ok_or_else(stale)?;
            let fork = at.index.fork_at(node.id, at.session, at.agent);
            let (last, cwd) = fork.map_err(refuse)?;
            // Its round has gone on since it was shown.
            if last.is_some_and(|r| at.index.last_row(r).is_some_and(|n| n.id > known)) {
                return Err(stale());
            }
            let context = at.index.context(file, last).map_err(|_| stale())?;
            context.map_err(refuse)?;
            let native = last.map(|r| at.index.native(file, r)).transpose();
            let (last, model) = native.map_err(|_| stale())?.unzip();
            Ok(Point {
                session: at.session.clone(),
                cwd,
                last,
                model: model.flatten(),
                key: node.key.clone(),
                summary: node.summary.clone(),
            })
        })
    }

    /// Reads the history of a session, or of a worker of it.
    fn with<T>(
        &self,
        registry: &Registry,
        host: &str,
        session: &ObservedSession,
        agent: Option<&str>,
        read: impl FnOnce(Reading) -> Result<T, ApiError>,
    ) -> Result<T, ApiError> {
        let mut session = session.clone();
        let root = format!(
            "{}/{}/{}",
            session.host, session.harness, session.session_id
        );
        let own = session
            .key
            .strip_prefix(&root)
            .and_then(|s| s.strip_prefix('/'))
            .map(str::to_owned);
        let agent = agent.or(own.as_deref());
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
        let afar = (session.host != host).then(|| self.afar.look(&session));
        let afar = afar.flatten();
        if let Some(afar) = &afar {
            session.transcript_path.clone_from(&afar.transcript);
        }
        let _still = afar.as_ref().map(|afar| afar.still());
        let sources = afar.as_ref().map_or(&self.sources, |afar| &afar.sources);
        let notice = afar.as_ref().and_then(|afar| afar.notice);
        let reasons = afar.as_ref().map(|afar| afar.reasons);
        if (session.host == host || afar.is_some())
            && let Ok(mut file) = sources.open(&session, agent)
        {
            let key = format!("{root}/{}", agent.unwrap_or_default());
            let entry = self.entry(key);
            let mut index = entry.lock().unwrap_or_else(|e| e.into_inner());
            if index.update(&mut file, sources, &session).is_ok() {
                self.fit(&entry, index.rows.len());
                return read(Reading {
                    index: &index,
                    file: Some(&file),
                    session: &session,
                    root: &root,
                    agent,
                    sources,
                    afar: reasons,
                    notice,
                });
            }
        }
        // Never substitute a parent's transcript or its observed messages for
        // a child for which there is no report.
        if let Some(agent) = agent
            && session.key != format!("{root}/{agent}")
        {
            session.tail.clear();
        }
        read(Reading {
            index: &Index::tail(&session),
            file: None,
            session: &session,
            root: &root,
            agent,
            sources,
            afar: reasons,
            notice,
        })
    }

    /// Which agent started the worker of a hook's `payload`, as the `parent` of an event says
    /// it, from the files of the worker. They are there before the worker's first event is
    /// sent, as a rule; its number needs the parent at once.
    pub(crate) fn parent(&self, harness: &str, payload: &Value) -> Option<Value> {
        let text = |k: &str| payload[k].as_str();
        let (sid, agent) = (text("session_id")?, text("agent_id")?);
        let mut s = ObservedSession::blank("", harness, sid, None, 0);
        s.transcript_path = text("transcript_path").map(str::to_owned);
        let (_, meta) = self.sources.worker(&s, agent).ok()?;
        // Without a type Claude Code's file was not there or not whole.
        if harness == "claude" {
            meta.agent_type?;
        }
        Some(json!({"harness": harness, "session_id": sid, "agent_id": meta.parent}))
    }

    /// What the own files of a session of this host say of it: nothing when they cannot
    /// be read or have another form.
    pub(crate) fn own(&self, s: &ObservedSession) -> OwnFile {
        let written = |file: &File| extent(file).ok().map(|(_, at)| at);
        let Some(agent) = s.key.split('/').nth(3) else {
            let Ok(file) = self.sources.open(s, None) else {
                return OwnFile::default();
            };
            let stopped = || {
                let (len, _) = extent(&file).ok()?;
                record::interrupted(&files::part(&file, len, index::END_BYTES, true).ok()?)
            };
            let status = s.status.as_ref().map(|s| s.state);
            let at_work = matches!(status, Some(Is::Working | Is::NeedsYou | Is::Stalled));
            return OwnFile {
                written: written(&file),
                finished: None,
                stopped: at_work.then(stopped).flatten(),
            };
        };
        let Ok((file, meta)) = self.sources.worker(s, agent) else {
            return OwnFile::default();
        };
        OwnFile {
            written: written(&file),
            finished: meta.finished.then_some(meta.noted),
            stopped: None,
        }
    }

    /// What its owner typed into a session of this host, and when. The first message is
    /// that of whoever started it, and one with which the `coordinator` opened the session
    /// again begins with its name.
    pub(crate) fn typed(
        &self,
        s: &ObservedSession,
        coordinator: Option<&str>,
    ) -> io::Result<Vec<(u64, String)>> {
        let passed = coordinator.map(|name| format!("From {name}:"));
        let mut out = Vec::new();
        let mut input = BufReader::new(self.sources.open(s, None)?);
        let mut buf = Vec::new();
        loop {
            let n = index::record(&mut input, &mut buf)?;
            if n == 0 {
                break;
            }
            if n > index::RECORD_MAX {
                continue;
            }
            let Ok(row) = serde_json::from_slice::<Value>(&buf) else {
                continue;
            };
            let blocks = record::blocks(&row);
            let own = blocks.iter().filter(|b| b.label == "You");
            let text = own.map(|b| b.text.as_ref()).collect::<Vec<_>>().join("\n");
            if !text.is_empty() {
                out.push((record::time(&row).unwrap_or_default(), text));
            }
        }
        let mut out = out.split_off(out.len().min(1));
        out.retain(|(_, text)| !passed.as_ref().is_some_and(|p| text.starts_with(p)));
        Ok(out)
    }

    /// Gives an observed session the title in its own files: a worker the description it
    /// was started with or how its task starts, a session the name its owner or its harness gave it. Returns
    /// whether to look again soon, as the file about a worker can come just after the
    /// event that says it started.
    pub(crate) fn name(&self, registry: &Registry, id: &str) -> bool {
        let Some(s) = registry.get(id) else {
            return false;
        };
        let Some(agent) = s.key.split('/').nth(3) else {
            if let Some((title, own)) = self.sources.title(&s) {
                registry.entitle(id, &title, own, None);
            }
            return false;
        };
        if registry.known(id) {
            return false;
        }
        let own = self
            .sources
            .worker(&s, agent)
            .ok()
            .and_then(|(file, meta)| {
                // omp describes a worker nowhere, and does not say which one started it.
                let omp = (s.harness == "omp").then(|| index::title("omp", agent, &file));
                Some((meta.name.clone().or(omp.flatten())?, meta))
            });
        let Some((name, meta)) = own else {
            return matches!(&*s.harness, "claude" | "codex" | "omp") && s.counts.events <= 1;
        };
        registry.entitle(id, &name, true, meta.agent_type);
        if s.harness != "omp" {
            registry.place(id, meta.parent.as_deref());
        }
        false
    }

    fn head(&self, registry: &Registry, at: &Reading) -> Head {
        let Reading {
            index,
            session,
            root,
            agent,
            sources,
            ..
        } = *at;
        let top = match session.host == worker::HOST {
            true => session.id.clone(),
            false => id_of(root),
        };
        let told = |s: &ObservedSession| {
            let state = serde_json::to_value(s.state).ok()?;
            state.as_str().map(str::to_owned)
        };
        let mut head = Head {
            doing: index.doing(),
            observed: session.id.clone(),
            harness: session.harness.clone(),
            lacks: index.lacks(),
            ..Head::default()
        };
        let Some(agent) = agent else {
            head.name = session.title.clone();
            (head.number, head.spoken) = (session.number.clone(), session.spoken.clone());
            head.state = told(session);
            return head;
        };
        let own = registry.get(&id_of(&format!("{root}/{agent}")));
        // A message goes to a record, and without one of its own it would reach the session.
        head.can.message = own.is_none().then_some("nothing was reported of it").into();
        let task = |n: &&Node| n.note == Some("task");
        head.did = (index.rows.iter().find(task)).and_then(|n| n.did.clone());
        if let Some(own) = &own {
            (head.number, head.spoken) = (own.number.clone(), own.spoken.clone());
        }
        let look = sources.worker(session, agent).ok();
        let meta = look.as_ref().map(|(_, meta)| meta);
        head.name = (meta.and_then(|m| m.name.clone()))
            .or_else(|| index::title(&session.harness, agent, &look.as_ref()?.0))
            .or_else(|| own.as_ref().map(|s| s.title.clone()))
            .unwrap_or_else(|| agent.to_owned());
        head.agent_type = (meta.and_then(|m| m.agent_type.clone()))
            .or_else(|| own.as_ref().and_then(|s| s.agent_type.clone()));
        // Its files know better than the last event whether it is done.
        head.state = look.as_ref().and_then(|(file, meta)| {
            let (len, modified) = extent(file).ok()?;
            let returned = |run| sources.returned(session, run).contains(agent);
            let stopped = || {
                let end = files::part(file, len, index::END_BYTES, true).ok()?;
                record::latest(&end).map(|(_, stopped)| stopped)
            };
            let finished = meta.finished
                || meta.run.as_deref().is_some_and(returned)
                || stopped() == Some(true);
            state(finished, modified).map(str::to_owned)
        });
        if head.state.as_deref() != Some("done") {
            head.state = own.as_ref().and_then(told).or(head.state);
        }
        // The metadata names only the agent that started it, so climb.
        let mut up = meta.and_then(|m| m.parent.clone());
        while let Some(id) = up.take().filter(|_| head.trail.len() < 16) {
            let Ok((_, meta)) = sources.worker(session, &id) else {
                break;
            };
            head.trail.push(Step {
                name: meta.name.unwrap_or_else(|| id.clone()),
                observed: top.clone(),
                agent: Some(id),
            });
            up = meta.parent;
        }
        head.trail.push(Step {
            name: (registry.get(&top).as_ref())
                .or((session.id == top).then_some(session))
                .map_or_else(|| "Session".to_owned(), |s| s.title.clone()),
            observed: top,
            agent: None,
        });
        head.trail.reverse();
        head
    }
}

async fn read(app: AppState, id: String, query: Query) -> Result<Response, ApiError> {
    let _gone = search::Gone(query.gone.clone());
    let turn = match query.within {
        Some(_) => search::TURNS.acquire().await.ok(),
        None => None,
    };
    let answer = tokio::task::spawn_blocking(move || {
        let _turn = turn;
        let observed = app.observed.as_ref().ok_or_else(missing)?;
        let registry = &observed.registry;
        let (session, takes) = worker::find(&app, registry, &id).ok_or_else(missing)?;
        let mut answer = (app.trees).query(registry, &app.cfg.host, &session, &query)?;
        if let Answer::Page { agent, .. } = &mut answer
            && matches!(agent.can.message, Able::Yes(_))
        {
            agent.can.message = match takes {
                Some(takes) => takes,
                None => (app.steer.receipts(registry, &agent.observed, now_ms())?)
                    .reason
                    .into(),
            };
        }
        if let HubStatus::Up(info) = app.hub.status()
            && let Some(reason) = info.unforkable()
        {
            match &mut answer {
                Answer::Page { agent, .. } if matches!(agent.can.fork, Able::Yes(_)) => {
                    agent.can.fork = Able::No(reason);
                }
                Answer::Context { fork, .. } if fork.possible => {
                    *fork = Possible {
                        possible: false,
                        reason: Some(reason),
                        cwd: None,
                    };
                }
                _ => {}
            }
        }
        Ok::<_, ApiError>(answer)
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
