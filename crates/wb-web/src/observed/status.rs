//! The one state a list says of a session (design §3.8.3, "Status"): the first rule that
//! matches wins. It goes by what the session reported and by what its host shows of it;
//! what neither says is said to be unknown, never guessed.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use super::look::{Command, Does, Seen};
use super::{Entry, ObservedSession, PendingKind, Turn, excerpt};
use crate::queue::{self, JobState, Waiting};

/// How long a session at work may give no sign of life: on this host, where its files and
/// processes are seen, and on another one.
const SILENT_HERE: u64 = 10 * MINUTE;
const SILENT_AWAY: u64 = 60 * MINUTE;
/// How long a loop that nobody declared counts as something waited for.
const LOOP: u64 = 60 * MINUTE;
const MINUTE: u64 = 60_000;
/// A command starts a moment after its call, by clocks that differ a little.
const SKEW: u64 = 2_000;
const REASON_MAX: usize = 200;

/// In the order of a list.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Is {
    NeedsYou,
    Stalled,
    /// Its turn is over and it did not say how things stand.
    Unsaid,
    Queued,
    Working,
    Waiting,
    Ended,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Status {
    pub state: Is,
    /// Since when that holds, or since when it is about the same thing.
    pub since: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// The sessions it waits for, or whose jobs hold its place in the queue.
    #[serde(default, rename = "for", skip_serializing_if = "Vec::is_empty")]
    pub ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub place: Option<usize>,
}

/// What a rule finds.
#[derive(Clone, Debug)]
pub(super) struct Found {
    pub state: Is,
    pub reason: Option<String>,
    pub ids: Vec<String>,
    pub place: Option<usize>,
    /// What it is about: the time starts again when that changes, unlike the reason.
    pub about: String,
    /// Since when, where that is known better than from the change.
    pub since: Option<u64>,
}

impl Found {
    fn new(state: Is, reason: Option<String>) -> Self {
        Self {
            state,
            reason: reason.map(|r| one_line(&r)),
            ids: Vec::new(),
            place: None,
            about: String::new(),
            since: None,
        }
    }

    fn about(mut self, what: impl Into<String>, since: Option<u64>) -> Self {
        (self.about, self.since) = (what.into(), since);
        self
    }

    fn of(mut self, ids: Vec<String>) -> Self {
        self.ids = ids;
        self
    }
}

fn one_line(s: &str) -> String {
    let words: Vec<&str> = s.split_whitespace().collect();
    excerpt(&words.join(" "), REASON_MAX)
}

/// How each record stands at `now`, by its id.
pub(super) fn all<'a>(
    entries: impl Iterator<Item = &'a Entry>,
    seen: &'a Seen,
    host: &'a str,
    now: u64,
) -> HashMap<&'a str, Found> {
    let by_id: HashMap<&str, &Entry> = entries.map(|e| (e.s.id.as_str(), e)).collect();
    let mut kids: HashMap<&str, Vec<&Entry>> = HashMap::new();
    for e in by_id.values() {
        if let Some(up) = e.s.parent.as_deref().filter(|p| by_id.contains_key(p)) {
            kids.entry(up).or_default().push(e);
        }
    }
    for of in kids.values_mut() {
        of.sort_by_key(|e| (e.s.started_at, e.s.key.as_str()));
    }
    let sessions: Vec<&ObservedSession> = by_id.values().map(|e| &e.s).collect();
    let queue = queue::waiting(&seen.jobs, host, &sessions, |id| {
        by_id.get(id).map(|e| &e.facts.work)
    });
    let keys = by_id.values().map(|e| e.s.key.as_str()).collect();
    let mut rules = Rules {
        keys,
        kids,
        queue: queue.into_iter().rev().map(|w| (w.id.clone(), w)).collect(),
        seen,
        host,
        now,
        found: HashMap::new(),
        open: HashSet::new(),
    };
    for e in by_id.values() {
        rules.of(e);
    }
    rules.found
}

struct Rules<'a> {
    keys: HashSet<&'a str>,
    kids: HashMap<&'a str, Vec<&'a Entry>>,
    queue: HashMap<String, Waiting>,
    seen: &'a Seen,
    host: &'a str,
    now: u64,
    found: HashMap<&'a str, Found>,
    /// Those being looked at, should a saved file hold a circle.
    open: HashSet<&'a str>,
}

/// What is known of the work a session left in the background.
#[derive(Default)]
struct Left {
    works: Vec<String>,
    /// What it waits for, and since when.
    waits: Vec<(String, u64)>,
    serves: bool,
}

impl<'a> Rules<'a> {
    fn of(&mut self, e: &'a Entry) -> Option<Is> {
        let id = e.s.id.as_str();
        if let Some(found) = self.found.get(id) {
            return Some(found.state);
        }
        if !self.open.insert(id) {
            return None;
        }
        // One that ended stands for those below it.
        let (mut working, mut waiting) = (Vec::new(), Vec::new());
        for kid in self.kids.get(id).cloned().unwrap_or_default() {
            match self.of(kid) {
                Some(Is::Working) => working.push(kid.s.id.clone()),
                Some(Is::NeedsYou | Is::Stalled | Is::Queued | Is::Waiting) => {
                    waiting.push(kid.s.id.clone());
                }
                Some(Is::Ended) if self.alive_below(kid) => working.push(kid.s.id.clone()),
                Some(Is::Unsaid | Is::Ended) | None => {}
            }
        }
        let found = self.decide(e, working, waiting);
        let state = found.state;
        self.found.insert(id, found);
        Some(state)
    }

    fn alive_below(&self, e: &Entry) -> bool {
        let below = self.kids.get(e.s.id.as_str()).into_iter().flatten();
        below.into_iter().any(|k| {
            match self.found.get(k.s.id.as_str()).map(|f| f.state) {
                None | Some(Is::Unsaid) => false,
                Some(Is::Ended) => self.alive_below(k),
                Some(_) => true,
            }
        })
    }

    fn decide(&self, e: &Entry, working: Vec<String>, waiting: Vec<String>) -> Found {
        let s = &e.s;
        if let Some(at) = s.ended_at {
            return Found::new(Is::Ended, None).about("", Some(at));
        }
        if let Some(p) = &s.pending {
            let reason = match (p.kind, &p.message, &p.tool) {
                // What a permission is for can hold a command line.
                (PendingKind::Permission, _, Some(tool)) => format!("permission for {tool}"),
                (PendingKind::Permission, _, None) => "a permission".into(),
                (PendingKind::Question, Some(text), _) => text.clone(),
                (PendingKind::Question, None, _) => "a question".into(),
            };
            return Found::new(Is::NeedsYou, Some(reason)).about("", Some(p.at));
        }
        let queued = self.queue.get(&s.id).map(|w| Found {
            place: Some(w.place),
            ..Found::new(Is::Queued, Some(format!("the {} lane", w.lane)))
                .of(w.holders.clone())
                .about(&w.lane, Some(w.since))
        });
        if e.facts.turn == Turn::Running {
            return queued.unwrap_or_else(|| self.running(e, !working.is_empty() || !waiting.is_empty()));
        }
        let left = self.left(e);
        if !left.works.is_empty() || !working.is_empty() {
            let mut what = left.works;
            what.extend(helpers(working.len(), "at work"));
            return Found::new(Is::Working, Some(what.join(", "))).of(working);
        }
        if let Some(queued) = queued {
            return queued;
        }
        if let Some(error) = &e.facts.failed {
            let reason = format!("its last turn failed: {error}");
            return Found::new(Is::Stalled, Some(reason)).about("failed", None);
        }
        if !waiting.is_empty() {
            return Found::new(Is::Waiting, helpers(waiting.len(), "not done"))
                .of(waiting)
                .about("helpers", None);
        }
        let (young, old): (Vec<_>, Vec<_>) =
            (left.waits.into_iter()).partition(|(_, since)| self.now < since + LOOP);
        if let Some((what, _)) = young.first() {
            return Found::new(Is::Waiting, Some(what.clone())).about("process", None);
        }
        let mut reasons = Vec::new();
        if let Some(since) = old.iter().map(|(_, since)| *since).min() {
            let hours = (self.now - since) / (60 * MINUTE);
            reasons.push(format!("left a process waiting for {hours} h"));
        }
        if left.serves {
            reasons.push("left a server running".into());
        }
        if e.facts.turn == Turn::None && s.counts.prompts == 0 {
            reasons.push("never asked anything".into());
        }
        let reason = (!reasons.is_empty()).then(|| reasons.join(", "));
        Found::new(Is::Unsaid, reason)
    }

    fn running(&self, e: &Entry, helpers: bool) -> Found {
        let s = &e.s;
        let here = s.host == self.host;
        let written = self.seen.files.get(&s.id).and_then(|f| f.written);
        let last = s.last_at.max(written.unwrap_or(0));
        let limit = if here { SILENT_HERE } else { SILENT_AWAY };
        let command = || {
            let since = (e.facts.work.open.iter())
                .filter(|c| c.is_command())
                .map(|c| c.since)
                .min();
            since.is_some_and(|at| self.commands(s).iter().any(|c| c.started + SKEW >= at))
        };
        if self.now < last + limit || helpers || command() || self.runs_job(s) {
            return Found::new(Is::Working, None);
        }
        let reason = if here { "no sign of life" } else { "no news" };
        Found::new(Is::Stalled, Some(reason.into())).about("silent", Some(last))
    }

    /// Whether a heavy command of the session has its place. Which of its agents gave it
    /// is not known, so it is the session's own.
    fn runs_job(&self, s: &ObservedSession) -> bool {
        let mut jobs = self.seen.jobs.iter();
        s.is_top_level()
            && s.host == self.host
            && jobs.any(|j| j.state == JobState::Running && j.session == s.session_id)
    }

    fn commands(&self, s: &ObservedSession) -> &'a [Command] {
        let pid = s.pid.filter(|_| s.host == self.host);
        pid.and_then(|pid| self.seen.commands.get(&pid))
            .map_or(&[], Vec::as_slice)
    }

    /// What runs of the background work that the last stop named.
    fn left(&self, e: &Entry) -> Left {
        let s = &e.s;
        let mut left = Left::default();
        if self.runs_job(s) {
            left.works.push("a heavy command".into());
        }
        let Some(b) = &s.background else {
            return left;
        };
        let commands = self.commands(s);
        let looked = s.host == self.host && s.pid.is_some() && self.seen.at >= b.at;
        for (t, id) in b.tasks.iter().zip(&e.facts.background_ids) {
            let agent = matches!(t.kind.as_str(), "subagent" | "workflow");
            let what = || t.description.clone().unwrap_or_else(|| format!("a {}", t.kind));
            let known = commands.iter().find(|c| c.task.as_ref() == Some(id));
            match known.map(|c| c.does) {
                Some(Does::Works) => left.works.push(what()),
                Some(Does::Waits) => left.waits.push((what(), t.since)),
                Some(Does::Serves) => left.serves = true,
                // An agent has a row of its own, which says how it stands.
                None if self.keys.contains(format!("{}/{id}", s.key).as_str()) => {}
                // Nothing runs for it, so it ended, or is a watch without a process.
                None if looked && !agent && commands.iter().all(|c| c.task.is_some()) => {}
                None => left.waits.push((what(), t.since)),
            }
        }
        left
    }
}

fn helpers(n: usize, are: &str) -> Option<String> {
    match n {
        0 => None,
        1 => Some(format!("1 helper {are}")),
        n => Some(format!("{n} helpers {are}")),
    }
}
