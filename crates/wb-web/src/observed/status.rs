//! The one state a list says of a session (design §3.8.3, "Status"): the first rule that
//! matches wins. It goes by what the session reported and by what its host shows of it;
//! what neither says is said to be unknown, never guessed.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use super::look::{Command, Does, Seen};
use super::word::{self, Says};
use super::{EndReason, Entry, ObsKind, ObservedSession, PendingKind, Turn, excerpt};
use crate::queue::{self, JobState, Waiting};

/// How long a session at work may give no sign of life: one whose transcript is seen to
/// grow, and any other.
const SILENT_SEEN: u64 = 10 * MINUTE;
const SILENT_UNSEEN: u64 = 60 * MINUTE;
/// How long a loop that nobody declared counts as something waited for.
const LOOP: u64 = 60 * MINUTE;
const MINUTE: u64 = 60_000;
/// A command starts a moment after its call, by clocks that differ a little.
pub(crate) const SKEW: u64 = 2_000;
const REASON_MAX: usize = 200;
/// Of the message a turn ended with.
const WORDS_MAX: usize = 120;

/// In the order of a list.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Is {
    NeedsYou,
    Stalled,
    /// Its turn is over, and it was asked how things stand and did not say.
    Unsaid,
    /// Its turn is over, and nothing shows more than that.
    TurnEnded,
    Queued,
    Working,
    Waiting,
    /// It said so.
    Done,
    /// No turn of it is known.
    Idle,
    Ended,
}

impl Is {
    /// Whether nothing is known to come of it.
    pub fn rests(self) -> bool {
        matches!(self, Is::Unsaid | Is::TurnEnded | Is::Done | Is::Idle)
    }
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
    /// Beside a state that rests: something it left still runs.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub left: bool,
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
    pub left: bool,
    /// Of one that is stalled: what is wrong with it, without the words of any agent.
    pub wrong: String,
    /// What it said it waits for is there: the name of that.
    pub there: Option<String>,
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
            left: false,
            wrong: String::new(),
            there: None,
        }
    }

    fn stalled(wrong: impl Into<String>, reason: String) -> Self {
        Self {
            wrong: wrong.into(),
            ..Self::new(Is::Stalled, Some(reason))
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

/// Whether the session of `e` ended with its closing record: what it did is done.
pub(super) fn closed(e: &Entry) -> bool {
    e.s.ended_at.is_some() && e.facts.word.now().is_some_and(|w| w.note.is_some())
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
        by_id: &by_id,
    };
    for e in by_id.values() {
        rules.of(e);
    }
    let stalled: Vec<_> = (by_id.iter())
        .filter_map(|(id, e)| Some((*id, rules.stalls(e)?)))
        .collect();
    rules.found.extend(stalled);
    rules.found
}

struct Rules<'a, 'b> {
    by_id: &'b HashMap<&'a str, &'a Entry>,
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
struct Left<'a> {
    works: Vec<String>,
    /// What it waits for, the id of that task, and since when.
    waits: Vec<(String, &'a str, u64)>,
    serves: bool,
    /// One of `waits` is an agent of its own that has no row.
    agents: bool,
}

impl<'a> Rules<'a, '_> {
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
                Some(Is::Ended) => match self.below(kid) {
                    Some(Is::Working) => working.push(kid.s.id.clone()),
                    Some(_) => waiting.push(kid.s.id.clone()),
                    None => {}
                },
                Some(Is::Unsaid | Is::TurnEnded | Is::Done | Is::Idle) | None => {}
            }
        }
        let found = self.decide(e, working, waiting);
        let state = found.state;
        self.found.insert(id, found);
        Some(state)
    }

    /// What those below one that ended still do: `Working` when one works, `Waiting` when
    /// all that are not done wait.
    fn below(&self, e: &Entry) -> Option<Is> {
        let kids = self.kids.get(e.s.id.as_str()).into_iter().flatten();
        let all = kids.filter_map(|k| match self.found.get(k.s.id.as_str())?.state {
            is if is.rests() => None,
            Is::Ended => self.below(k),
            Is::Working => Some(Is::Working),
            _ => Some(Is::Waiting),
        });
        all.min()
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
            return queued
                .unwrap_or_else(|| self.running(e, !working.is_empty() || !waiting.is_empty()));
        }
        let word = e.facts.word.now();
        if let Some(asks) = word.filter(|w| w.says == Says::NeedsOwner) {
            return Found::new(Is::NeedsYou, Some(asks.text.clone())).about("", Some(asks.since));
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
            return Found::stalled("its last turn failed", reason).about("failed", None);
        }
        if !waiting.is_empty() {
            // The oldest stands for them, so one more or less does not start the time again.
            let oldest = waiting[0].clone();
            return Found::new(Is::Waiting, helpers(waiting.len(), "not done"))
                .of(waiting)
                .about(oldest, None);
        }
        // One that is to end first shows what would be cut off.
        let ends = word.is_some_and(|w| w.note.is_some());
        let runs = !left.waits.is_empty() || left.serves;
        let word = word.filter(|_| !ends || !runs);
        if let Some(word) = word {
            let is = match word.says {
                Says::Done => Is::Done,
                Says::Answered => Is::TurnEnded,
                _ => Is::Waiting,
            };
            let task = word.task.as_ref().map(|t| &t.id);
            let about = word.agent.as_ref().or(task).cloned().unwrap_or_default();
            let found = Found {
                left: runs && is.rests(),
                ..Found::new(is, Some(word.text.clone()))
            };
            let found = found.about(about, Some(word.since));
            return found.of(word.agent.iter().cloned().collect());
        }
        let (young, old): (Vec<_>, Vec<_>) =
            (left.waits.into_iter()).partition(|(_, _, since)| self.now < since + LOOP);
        if let Some((what, id, _)) = young.iter().min_by_key(|(_, _, since)| *since) {
            return Found::new(Is::Waiting, Some(what.clone())).about(*id, None);
        }
        let mut reasons = Vec::new();
        if let Some((what, _, since)) = old.iter().min_by_key(|(_, _, since)| *since) {
            let hours = (self.now - since) / (60 * MINUTE);
            reasons.push(format!("left running for {hours} h: {what}"));
        }
        if left.serves {
            reasons.push("left a server running".into());
        }
        let running = !reasons.is_empty();
        if e.facts.turn == Turn::None {
            reasons.push("nothing asked since it started".into());
            return Found {
                left: running,
                ..Found::new(Is::Idle, Some(reasons.join(", ")))
            };
        }
        let reason = if reasons.is_empty() {
            // Of this turn: `last_message` can be that of an earlier one.
            let end = s.tail.iter().rev().find(|t| t.kind == ObsKind::TurnEnd);
            end.map(|t| excerpt(&t.text, WORDS_MAX))
                .filter(|t| !t.is_empty())
        } else {
            Some(reasons.join(", "))
        };
        let state = if e.facts.word.silent() {
            Is::Unsaid
        } else {
            Is::TurnEnded
        };
        Found {
            left: running,
            ..Found::new(state, reason)
        }
    }

    /// Whether the wait of `e` for another session or a task is `stalled`, once all are
    /// looked at: nothing shows that it will come, or it is there and `e` does not go on.
    /// What is not known leaves it waiting.
    fn stalls(&self, e: &Entry) -> Option<Found> {
        const DONE: &str = "is done";
        let word = e.facts.word.now()?;
        let found = self.found.get(e.s.id.as_str())?;
        // Else it waits for something of its own.
        if found.state != Is::Waiting
            || found.ids != Vec::from_iter(word.agent.clone())
            || self.left(e).agents
        {
            return None;
        }
        let (name, id, why) = if let Some(task) = &word.task {
            let why = match task.is {
                word::Is::Done => DONE,
                word::Is::Dropped => "was cancelled",
                word::Is::Open => return None,
            };
            ("The task", &task.id, why)
        } else {
            let id = word.agent.as_ref()?;
            let to = self.by_id.get(id.as_str())?;
            let why = match self.found.get(id.as_str())?.state {
                Is::Done => DONE,
                Is::Ended if closed(to) => DONE,
                Is::Ended if to.s.end_reason != Some(EndReason::Silent) => "has ended",
                Is::Unsaid | Is::TurnEnded => "ended its turn without saying done",
                Is::Waiting if self.circle(id, &e.s.id) => "waits for this one",
                _ => return None,
            };
            let name = to.s.number.as_deref().unwrap_or("the other agent");
            (name, id, why)
        };
        let reason = format!("{name} {why}: {}", word.text);
        let wrong = format!("it waits: {name} {why}");
        Some(Found {
            there: (why == DONE).then(|| name.to_owned()),
            ..Found::stalled(wrong, reason)
                .of(found.ids.clone())
                .about(format!("{why} {id}"), None)
        })
    }

    /// Whether all that `from` waits for, over any number of others, comes back to `to`.
    fn circle(&self, from: &str, to: &str) -> bool {
        let (mut next, mut seen, mut back) = (vec![from], HashSet::new(), false);
        while let Some(id) = next.pop() {
            if id == to {
                back = true;
            } else if seen.insert(id) {
                match self.found.get(id) {
                    Some(f) if f.state == Is::Waiting && !f.ids.is_empty() => {
                        next.extend(f.ids.iter().map(String::as_str));
                    }
                    _ => return false,
                }
            }
        }
        back
    }

    fn running(&self, e: &Entry, helpers: bool) -> Found {
        let s = &e.s;
        let written = self.seen.files.get(&s.id).and_then(|f| f.written);
        let last = s.last_at.max(written.unwrap_or(0));
        let limit = if written.is_some() {
            SILENT_SEEN
        } else {
            SILENT_UNSEEN
        };
        let command = || {
            // Not heard of since the web started: any command can be that of its open call.
            if !e.facts.work.is_known() {
                return !self.commands(s).is_empty();
            }
            let since = (e.facts.work.open.iter())
                .filter(|c| c.is_command())
                .map(|c| c.since)
                .min();
            since.is_some_and(|at| self.commands(s).iter().any(|c| c.started + SKEW >= at))
        };
        if self.now < last + limit || helpers || command() || self.runs_job(s) {
            return Found::new(Is::Working, None);
        }
        let reason = if written.is_some() {
            "no sign of life"
        } else {
            "no news"
        };
        Found::stalled(reason, reason.into()).about("silent", Some(last))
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
    fn left<'e>(&self, e: &'e Entry) -> Left<'e> {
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
        // One of the commands could be a task without telling which.
        let untold = commands.iter().any(|c| c.shell && c.task.is_none());
        for (t, id) in b.tasks.iter().zip(&e.facts.background_ids) {
            let agent = matches!(t.kind.as_str(), "subagent" | "workflow");
            let what = || {
                t.description
                    .clone()
                    .unwrap_or_else(|| format!("a {}", t.kind))
            };
            let known = commands.iter().find(|c| c.task.as_ref() == Some(id));
            match known.map(|c| c.does) {
                Some(Does::Works) => left.works.push(what()),
                Some(Does::Waits) => left.waits.push((what(), id, t.since)),
                Some(Does::Serves) => left.serves = true,
                // An agent has a row of its own, which says how it stands.
                None if self.keys.contains(format!("{}/{id}", s.key).as_str()) => {}
                // Nothing runs for it, so it ended, or is a watch without a process.
                None if looked && !agent && !untold => {}
                None => {
                    left.agents |= agent;
                    left.waits.push((what(), id, t.since));
                }
            }
        }
        // The record names only the first tasks of a stop.
        for (id, since) in &e.facts.background_seen {
            let known = commands.iter().find(|c| c.task.as_ref() == Some(id));
            let Some(c) = known.filter(|_| !e.facts.background_ids.contains(id)) else {
                continue;
            };
            match c.does {
                Does::Works => left.works.push("a process".into()),
                Does::Waits => left.waits.push(("a process".into(), id, *since)),
                Does::Serves => left.serves = true,
            }
        }
        left.works.dedup();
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

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::symlink;
    use std::path::Path;
    use std::sync::Arc;

    use serde_json::{Value, json};
    use tempfile::TempDir;

    use super::super::{For, OBS_SILENT_END, OwnFile, Registry, id_of};
    use super::*;

    const T0: u64 = 1_800_000_000_000;
    const PID: u32 = 7;

    struct Fx {
        dir: TempDir,
        reg: Registry,
    }

    fn fx() -> Fx {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("proc");
        fs::create_dir_all(root.join("net")).unwrap();
        fs::write(root.join("stat"), "btime 1700000000\n").unwrap();
        let socket = "sl a b c\n 0: a b 0A 0 0 0 1000 0 55 1\n";
        fs::write(root.join("net/tcp"), socket).unwrap();
        fs::create_dir(dir.path().join("jobs")).unwrap();
        let numbers = Arc::new(crate::number::Numbers::load(dir.path()));
        numbers.all(&[], &[]);
        let reg = Registry::load(dir.path(), "here", &root, T0, numbers);
        let f = Fx { dir, reg };
        f.process(PID, 1, "claude", T0 - 1000, "/dev/null");
        f
    }

    impl Fx {
        fn proc(&self) -> std::path::PathBuf {
            self.dir.path().join("proc")
        }

        fn process(&self, pid: u32, parent: u32, name: &str, started: u64, out: &str) {
            let dir = self.proc().join(pid.to_string());
            fs::create_dir_all(dir.join("fd")).unwrap();
            let tick = rustix::param::clock_ticks_per_second();
            let start = (started - 1_700_000_000_000) * tick / 1000;
            let stat = format!("{pid} ({name}) S {parent}{} {start} 0\n", " 0".repeat(17));
            fs::write(dir.join("stat"), stat).unwrap();
            symlink(out, dir.join("fd/1")).unwrap();
        }

        /// The shell of the background task `id`, and one program below it.
        fn task(&self, pid: u32, id: &str, name: &str, started: u64) {
            let out = format!("/tmp/p/s-1/tasks/{id}.output");
            self.process(pid, PID, "bash", started, &out);
            self.process(pid + 1, pid, name, started, "/dev/null");
        }

        fn gone(&self, pid: u32) {
            fs::remove_dir_all(self.proc().join(pid.to_string())).unwrap();
        }

        fn job(&self, pid: u32, session: &str, state: &str, since: u64) {
            fs::create_dir_all(self.proc().join(pid.to_string())).unwrap();
            let since = since / 1000;
            let text = json!({"pid": pid, "session": session, "lane": "big", "state": state, "since": since});
            let file = self.dir.path().join("jobs").join(pid.to_string());
            fs::write(file, text.to_string()).unwrap();
        }

        fn on(&self, host: &str, sid: &str, at: u64, hook: &str, extra: Value) -> String {
            let mut payload = json!({"session_id": sid, "hook_event_name": hook});
            let more = extra.as_object().unwrap().clone();
            payload.as_object_mut().unwrap().extend(more);
            let event = json!({"harness": "claude", "at": at, "pid": PID, "payload": payload});
            self.reg.ingest(host, event, at).unwrap()
        }

        fn hook(&self, at: u64, hook: &str, extra: Value) -> String {
            self.on("here", "s-1", at, hook, extra)
        }

        fn look_with(&self, now: u64, own: impl Fn(&ObservedSession) -> OwnFile) {
            let jobs = self.dir.path().join("jobs");
            self.reg.look(Some(&jobs), own, now);
        }

        fn look(&self, now: u64) {
            let transcript = OwnFile {
                written: Some(0),
                ..OwnFile::default()
            };
            self.look_with(now, |_| transcript);
        }

        fn record(&self, key: &str) -> ObservedSession {
            let id = id_of(&format!("here/claude/{key}"));
            self.reg.get(&id).unwrap()
        }

        fn status(&self, key: &str) -> Status {
            self.record(key).status.unwrap()
        }

        fn is(&self, key: &str) -> (Is, u64, Option<String>) {
            let s = self.status(key);
            (s.state, s.since, s.reason)
        }
    }

    fn left(tasks: &[(&str, &str, &str)]) -> Value {
        let tasks: Vec<Value> = (tasks.iter())
            .map(|(id, kind, what)| json!({"id": id, "type": kind, "description": what}))
            .collect();
        json!({ "background_tasks": tasks })
    }

    fn some(s: &str) -> Option<String> {
        Some(s.to_owned())
    }

    #[test]
    fn a_turn_that_runs_works_until_nothing_shows_it() {
        let f = fx();
        f.hook(T0, "SessionStart", json!({}));
        assert_eq!(
            f.is("s-1"),
            (Is::Idle, T0, some("nothing asked since it started"))
        );
        f.hook(T0 + 5, "UserPromptSubmit", json!({"prompt": "go"}));
        assert_eq!(f.is("s-1"), (Is::Working, T0 + 5, None));
        f.hook(T0 + 9, "PreToolUse", json!({"tool_name": "Read"}));
        f.look(T0 + 9 + SILENT_SEEN - 1);
        assert_eq!(f.is("s-1"), (Is::Working, T0 + 5, None));
        f.look(T0 + 9 + SILENT_SEEN);
        assert_eq!(f.is("s-1"), (Is::Stalled, T0 + 9, some("no sign of life")));
        // Its transcript grows, which no hook told.
        let written = T0 + SILENT_SEEN;
        f.look_with(written + 20, |_| OwnFile {
            written: Some(written),
            ..OwnFile::default()
        });
        assert_eq!(f.is("s-1").0, Is::Working);
    }

    #[test]
    fn a_turn_that_its_owner_stopped_is_over_though_no_hook_told() {
        let f = fx();
        let stopped = |at: u64| {
            move |_: &ObservedSession| OwnFile {
                written: Some(at),
                stopped: Some(at),
                ..OwnFile::default()
            }
        };
        let call = json!({"tool_name": "Bash", "tool_input": {"command": "x"}});
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        f.hook(T0 + 5, "PreToolUse", call.clone());
        // What was stopped was an earlier turn.
        f.look_with(T0 + 20, stopped(T0 - 9));
        assert_eq!(f.is("s-1").0, Is::Working);
        f.look_with(T0 + 20, stopped(T0 + 9));
        assert_eq!(f.is("s-1"), (Is::TurnEnded, T0 + 20, some("Interrupted")));
        assert_eq!(f.record("s-1").tool, None);
        // So is one that asked: nobody is waited for.
        f.hook(T0 + 30, "UserPromptSubmit", json!({"prompt": "again"}));
        f.look_with(T0 + 31, stopped(T0 + 9));
        assert_eq!(f.is("s-1").0, Is::Working);
        f.hook(T0 + 40, "PermissionRequest", call);
        assert_eq!(f.is("s-1").0, Is::NeedsYou);
        f.look_with(T0 + 60, stopped(T0 + 50));
        assert_eq!(f.is("s-1").0, Is::TurnEnded);
        assert_eq!(f.record("s-1").pending, None);
    }

    #[test]
    fn a_long_command_is_seen_as_long_as_its_process_lives() {
        let f = fx();
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        let call =
            json!({"tool_name": "Bash", "tool_use_id": "t1", "tool_input": {"command": "x"}});
        // One from before this call says nothing of it.
        f.task(20, "old", "sleep", T0 - 90_000);
        f.hook(T0, "PreToolUse", call);
        f.task(30, "b1", "cargo", T0 + 300);
        f.look(T0 + 2 * SILENT_SEEN);
        assert_eq!(f.is("s-1").0, Is::Working);
        f.gone(30);
        f.gone(31);
        f.look(T0 + 2 * SILENT_SEEN);
        assert_eq!(f.is("s-1").0, Is::Stalled);
    }

    #[test]
    fn a_question_is_first_and_each_has_its_own_time() {
        let f = fx();
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        let ask = |at: u64, what: &str| {
            let input = json!({"command": format!("TOKEN={what}")});
            f.hook(
                at,
                "PermissionRequest",
                json!({"tool_name": "Bash", "tool_input": input}),
            );
        };
        ask(T0 + 1, "a");
        assert_eq!(
            f.is("s-1"),
            (Is::NeedsYou, T0 + 1, some("permission for Bash"))
        );
        ask(T0 + 7, "b");
        assert_eq!(f.is("s-1").1, T0 + 7);
        f.look(T0 + 5 * SILENT_UNSEEN);
        assert_eq!(f.is("s-1").0, Is::NeedsYou);
    }

    #[test]
    fn what_a_turn_left_running_decides_what_it_says() {
        let f = fx();
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        f.task(20, "b1", "cargo", T0);
        f.task(30, "b2", "sleep", T0);
        f.process(40, PID, "python3", T0, "/tmp/p/s-1/tasks/b3.output");
        symlink("socket:[55]", f.proc().join("40/fd/4")).unwrap();
        let watch = ("m1", "monitor", "live updates for a page");
        let all = [
            ("b1", "shell", "Full check"),
            ("b2", "shell", "Wait for the job"),
            ("b3", "shell", "Trial page"),
            watch,
        ];
        let id = f.hook(T0 + 9, "Stop", left(&all));
        assert!(f.reg.unseen(&id));
        f.look(T0 + 20_000);
        assert!(!f.reg.unseen(&id));
        assert_eq!(f.is("s-1"), (Is::Working, T0 + 20_000, some("Full check")));
        f.gone(20);
        f.gone(21);
        f.look(T0 + 30_000);
        assert_eq!(
            f.is("s-1"),
            (Is::Waiting, T0 + 30_000, some("Wait for the job"))
        );
        f.look(T0 + 9 + LOOP);
        let old = some("left running for 1 h: Wait for the job, left a server running");
        assert_eq!(f.is("s-1"), (Is::TurnEnded, T0 + 9 + LOOP, old));
        assert!(f.status("s-1").left);
        // The reason goes on, the time does not start again.
        f.look(T0 + 9 + 3 * LOOP);
        let (state, since, reason) = f.is("s-1");
        assert_eq!((state, since), (Is::TurnEnded, T0 + 9 + LOOP));
        assert!(reason.unwrap().contains("for 3 h"));
        for pid in [30, 31, 40] {
            f.gone(pid);
        }
        f.look(T0 + 9 + 4 * LOOP);
        assert_eq!(f.is("s-1"), (Is::TurnEnded, T0 + 9 + LOOP, None));
        assert!(!f.status("s-1").left);
        // A watch without a process was never work.
        f.hook(T0 + 5 * LOOP, "Stop", left(&[watch]));
        f.look(T0 + 5 * LOOP + 1);
        assert_eq!(f.is("s-1").0, Is::TurnEnded);
    }

    #[test]
    fn the_oldest_wait_counts_in_whatever_order_a_stop_names_them() {
        let f = fx();
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        let (first, second) = (("m1", "monitor", "Mail"), ("m2", "monitor", "Build"));
        f.hook(T0 + 1, "Stop", left(&[first]));
        let mail = (Is::Waiting, T0 + 1, some("Mail"));
        assert_eq!(f.is("s-1"), mail);
        f.hook(T0 + 5, "Stop", left(&[second, first]));
        assert_eq!(f.is("s-1"), mail);
    }

    #[test]
    fn a_page_that_was_published_keeps_no_finished_session_waiting() {
        let f = fx();
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        // Claude Code watches a published page by itself, names that at every stop, and
        // has no process for it.
        let page = "live updates for artifact https://example.org/a/1 (auto-armed on publish)";
        let mut stop = left(&[("s1", "monitor", page)]);
        stop["last_assistant_message"] = json!("The research is done. It is on a page.");
        f.hook(T0 + 9, "Stop", stop);
        f.look(T0 + 20_000);
        let done = some("The research is done. It is on a page.");
        assert_eq!(f.is("s-1"), (Is::TurnEnded, T0 + 20_000, done.clone()));
        f.look(T0 + 104 * MINUTE);
        assert_eq!(f.is("s-1"), (Is::TurnEnded, T0 + 20_000, done));
    }

    #[test]
    fn a_loop_says_what_it_waits_for_also_when_it_is_old() {
        let f = fx();
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        f.task(20, "b1", "sleep", T0);
        let what = "Wait until the desktop is idle";
        f.hook(T0 + 9, "Stop", left(&[("b1", "shell", what)]));
        f.look(T0 + 20_000);
        assert_eq!(f.is("s-1").0, Is::Waiting);
        assert_eq!(f.is("s-1").2, some(what));
        f.look(T0 + 2 * LOOP + 9);
        assert_eq!(f.is("s-1").0, Is::TurnEnded);
        let old = some("left running for 2 h: Wait until the desktop is idle");
        assert_eq!(f.is("s-1").2, old);
    }

    #[test]
    fn a_session_that_finishes_ends_only_when_nothing_of_it_runs() {
        let f = fx();
        let key = "here/claude/s-1";
        let prompt = |at| f.hook(at, "UserPromptSubmit", json!({"prompt": "go"}));
        let stops = |at: u64, extra: Value| {
            let mut payload = json!({"session_id": "s-1", "hook_event_name": "Stop"});
            let more = extra.as_object().unwrap().clone();
            payload.as_object_mut().unwrap().extend(more);
            let event = json!({"harness": "claude", "at": at, "pid": PID, "payload": payload});
            f.reg.stops("here", event, at).unwrap()
        };
        let finish = |at| {
            f.reg
                .finish(key, None, ("note-1".into(), "All piers".into()), (at, at))
        };
        prompt(T0);
        f.task(20, "b1", "sleep", T0);
        f.job(40, "s-1", "waiting", T0);
        f.on(
            "here",
            "s-1",
            T0 + 1,
            "SubagentStart",
            json!({"agent_id": "a1"}),
        );
        f.look(T0 + 2);
        let runs = f.reg.unfinished(key, None).unwrap().1;
        assert_eq!(runs.len(), 3, "{runs:?}");
        // Even the command that asks has a task, and does not stand in its own way.
        assert_eq!(f.reg.unfinished(key, Some(20)).unwrap().1, runs[1..]);
        assert!(finish(T0 + 3).unwrap_err().contains("the command b1"));

        f.gone(20);
        f.gone(21);
        f.gone(40);
        f.on(
            "here",
            "s-1",
            T0 + 4,
            "SubagentStop",
            json!({"agent_id": "a1", "agent_type": "x"}),
        );
        f.look(T0 + 5);
        assert_eq!(f.reg.unfinished(key, None).unwrap().1, [""; 0]);
        assert_eq!(finish(T0 + 6).unwrap().state, Is::Working);
        let end = stops(T0 + 7, json!({}));
        assert_eq!((end.ends, end.asks), (true, false));
        // Started since it finished: it does not end over it, and is asked.
        f.task(20, "b2", "sleep", T0 + 7);
        f.look(T0 + 8);
        let end = stops(T0 + 8, left(&[("b2", "shell", "Wait for the ferry")]));
        assert_eq!((end.ends, end.asks), (false, true));
        // What it said in an earlier turn ends nothing, nor does saying it still holds.
        f.gone(20);
        f.gone(21);
        prompt(T0 + 20);
        f.look(T0 + 21);
        assert!(!stops(T0 + 22, json!({})).ends);
        f.reg.say(key, None, None, (T0 + 23, T0 + 23)).unwrap();
        assert!(!stops(T0 + 24, json!({})).ends);
        // One that its owner wrote to stays, and is not asked.
        let answered = Some((Says::Answered, "answered you".to_owned()));
        f.reg.say(key, answered, None, (T0 + 25, T0 + 25)).unwrap();
        let end = stops(T0 + 26, json!({}));
        assert_eq!((end.ends, end.asks), (false, false));
    }

    #[test]
    fn a_job_waits_in_the_queue_only_while_its_process_lives() {
        let f = fx();
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        let other = f.on(
            "here",
            "s-2",
            T0,
            "UserPromptSubmit",
            json!({"prompt": "go"}),
        );
        f.job(50, "s-2", "running", T0);
        f.job(51, "s-3", "waiting", T0);
        f.job(52, "s-1", "waiting", T0 + 1000);
        f.task(20, "b1", "sleep", T0);
        f.hook(T0 + 2000, "Stop", left(&[("b1", "shell", "Tests")]));
        f.look(T0 + 3000);
        let s = f.status("s-1");
        assert_eq!(
            (s.state, s.since, s.place),
            (Is::Queued, T0 + 1000, Some(2))
        );
        assert_eq!((s.ids, s.reason), (vec![other], some("the big lane")));
        f.job(52, "s-1", "running", T0 + 4000);
        f.look(T0 + 5000);
        assert_eq!(
            f.is("s-1"),
            (Is::Working, T0 + 5000, some("a heavy command"))
        );
        f.gone(52);
        f.look(T0 + 6000);
        assert_eq!(f.is("s-1").0, Is::Waiting);
    }

    #[test]
    fn a_session_works_or_waits_with_its_helpers() {
        let f = fx();
        let helper = json!({"agent_id": "a1", "agent_type": "Explore"});
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        let id = f.hook(T0 + 1, "SubagentStart", helper.clone());
        f.hook(T0 + 2, "Stop", left(&[("a1", "subagent", "Look around")]));
        f.look(T0 + 3);
        assert_eq!(f.is("s-1").0, Is::Working);
        assert_eq!(f.status("s-1").ids, std::slice::from_ref(&id));
        let mut ask = helper.clone();
        ask["tool_name"] = "Bash".into();
        f.hook(T0 + 4, "PermissionRequest", ask);
        assert_eq!(
            f.is("s-1"),
            (Is::Waiting, T0 + 4, some("1 helper not done"))
        );
        assert_eq!(f.status("s-1").ids, [id]);
        f.hook(T0 + 5, "SubagentStop", helper);
        assert_eq!(f.is("s-1").0, Is::TurnEnded);
        assert_eq!(f.is("s-1/a1").0, Is::Ended);
    }

    /// One that ended hands on what those below it do.
    #[test]
    fn a_blocked_worker_below_an_ended_one_is_no_work() {
        let f = fx();
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        let start = |id: &str, up: Value, at: u64| {
            let parent = json!({"harness": "claude", "session_id": "s-1", "agent_id": up});
            let event = json!({"harness": "claude", "at": at, "pid": PID, "parent": parent,
                "payload": {"session_id": "s-1", "hook_event_name": "SubagentStart", "agent_id": id}});
            f.reg.ingest("here", event, at).unwrap()
        };
        let b = start("b", Value::Null, T0 + 1);
        start("c", json!("b"), T0 + 2);
        f.hook(T0 + 3, "Stop", json!({}));
        f.hook(
            T0 + 4,
            "SubagentStop",
            json!({"agent_id": "b", "agent_type": "x"}),
        );
        assert_eq!((f.is("s-1").0, f.is("s-1/b").0), (Is::Working, Is::Ended));
        let ask = json!({"agent_id": "c", "tool_name": "Bash"});
        f.hook(T0 + 5, "PermissionRequest", ask);
        assert_eq!(f.is("s-1").0, Is::Waiting);
        assert_eq!(f.status("s-1").ids, [b]);
    }

    #[test]
    fn the_time_of_a_wait_is_that_of_the_oldest_thing() {
        let f = fx();
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        for (id, at) in [("a1", 1), ("a2", 2)] {
            f.hook(T0 + at, "SubagentStart", json!({"agent_id": id}));
            let ask = json!({"agent_id": id, "tool_name": "Bash"});
            f.hook(T0 + at, "PermissionRequest", ask);
        }
        f.hook(T0 + 3, "Stop", json!({}));
        assert_eq!(
            f.is("s-1"),
            (Is::Waiting, T0 + 3, some("2 helpers not done"))
        );
        f.hook(
            T0 + 9,
            "SubagentStop",
            json!({"agent_id": "a1", "agent_type": "x"}),
        );
        assert_eq!(
            f.is("s-1"),
            (Is::Waiting, T0 + 9, some("1 helper not done"))
        );
    }

    #[test]
    fn a_late_report_takes_no_sign_of_life_away() {
        let f = fx();
        let id = f.on(
            "away",
            "s-1",
            T0,
            "UserPromptSubmit",
            json!({"prompt": "go"}),
        );
        f.on(
            "away",
            "s-1",
            T0 - 2 * SILENT_UNSEEN,
            "PreCompact",
            json!({}),
        );
        assert_eq!(f.reg.get(&id).unwrap().last_at, T0);
    }

    #[test]
    fn every_task_counts_and_no_program_beside_them() {
        let f = fx();
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        let ids: Vec<String> = (0..25).map(|i| format!("b{i}")).collect();
        let tasks: Vec<_> = (ids.iter())
            .map(|id| (id.as_str(), "shell", "Try"))
            .collect();
        f.task(20, "b24", "cargo", T0);
        // A server that the session keeps for its own tools.
        f.process(40, PID, "node", T0, "/dev/null");
        f.hook(T0 + 9, "Stop", left(&tasks));
        f.look(T0 + 20_000);
        assert_eq!(f.is("s-1"), (Is::Working, T0 + 20_000, some("a process")));
        f.task(22, "b23", "cargo", T0);
        f.look(T0 + 25_000);
        assert_eq!(f.is("s-1").2, some("a process"));
        for pid in [20, 21, 22, 23] {
            f.gone(pid);
        }
        f.look(T0 + 30_000);
        assert_eq!(f.is("s-1").0, Is::TurnEnded);
        // A command that does not say which task it is could be one of them.
        f.process(50, PID, "bash", T0, "/dev/null");
        f.look(T0 + 40_000);
        assert_eq!(f.is("s-1").0, Is::Waiting);
    }

    #[test]
    fn a_restart_does_not_make_a_long_command_look_dead() {
        let f = fx();
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        f.hook(
            T0,
            "PreToolUse",
            json!({"tool_name": "Bash", "tool_input": {"command": "x"}}),
        );
        f.task(30, "b1", "cargo", T0 + 300);
        f.reg.save().unwrap();
        let later = T0 + 2 * SILENT_UNSEEN;
        let again = Registry::load(f.dir.path(), "here", &f.proc(), later, Default::default());
        again.look(None, |_| OwnFile::default(), later);
        let status = again.list()[0].status.clone().unwrap();
        assert_eq!((status.state, status.since), (Is::Working, T0));
        f.gone(30);
        f.gone(31);
        again.look(None, |_| OwnFile::default(), later);
        assert_eq!(again.list()[0].status.as_ref().unwrap().state, Is::Stalled);
    }

    fn says(
        f: &Fx,
        sid: &str,
        at: u64,
        says: Says,
        text: &str,
        agent: Option<&str>,
    ) -> Result<Status, String> {
        let agent = agent.map(|n| For::Agent(crate::number::Number::read(n).unwrap()));
        let key = format!("here/claude/{sid}");
        f.reg.say(&key, Some((says, text.into())), agent, (at, at))
    }

    fn stop(at: u64, extra: Value) -> Value {
        let mut payload = json!({"session_id": "s-1", "hook_event_name": "Stop"});
        (payload.as_object_mut().unwrap()).extend(extra.as_object().unwrap().clone());
        json!({"harness": "claude", "at": at, "payload": payload})
    }

    #[test]
    fn what_it_says_holds_for_its_turn() {
        let f = fx();
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        let status = says(&f, "s-1", T0 + 5, Says::Done, "Both pages work", None).unwrap();
        assert_eq!(status.state, Is::Working);
        // The report of the call that said so comes late.
        f.hook(T0 + 4, "PreToolUse", json!({"tool_name": "Bash"}));
        f.hook(T0 + 6, "Stop", json!({}));
        assert_eq!(f.is("s-1"), (Is::Done, T0 + 5, some("Both pages work")));
        f.hook(T0 + 10, "UserPromptSubmit", json!({"prompt": "go"}));
        f.hook(T0 + 11, "Stop", json!({}));
        assert_eq!(f.is("s-1").0, Is::TurnEnded);
        // The same again keeps its time.
        f.hook(T0 + 20, "UserPromptSubmit", json!({"prompt": "go"}));
        f.reg
            .say("here/claude/s-1", None, None, (T0 + 21, T0 + 21))
            .unwrap();
        f.hook(T0 + 22, "Stop", json!({}));
        assert_eq!(f.is("s-1"), (Is::Done, T0 + 5, some("Both pages work")));
        // Work it left wakes it, without a prompt.
        f.hook(T0 + 30, "PreToolUse", json!({"tool_name": "Read"}));
        f.hook(T0 + 31, "Stop", json!({}));
        assert_eq!(f.is("s-1").0, Is::TurnEnded);
    }

    #[test]
    fn a_question_stands_before_work_and_done_after_it() {
        let f = fx();
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        f.task(20, "b1", "cargo", T0);
        says(&f, "s-1", T0 + 1, Says::Done, "Built", None).unwrap();
        f.hook(T0 + 2, "Stop", left(&[("b1", "shell", "Full check")]));
        f.look(T0 + 3);
        assert_eq!(f.is("s-1"), (Is::Working, T0 + 3, some("Full check")));
        says(&f, "s-1", T0 + 4, Says::NeedsOwner, "Blue or green?", None).unwrap();
        assert_eq!(f.is("s-1"), (Is::NeedsYou, T0 + 4, some("Blue or green?")));
        // A loop is no reason to doubt that it is done.
        f.gone(20);
        f.gone(21);
        f.task(30, "b2", "sleep", T0);
        says(&f, "s-1", T0 + 5, Says::Done, "Built", None).unwrap();
        f.hook(T0 + 6, "Stop", left(&[("b2", "shell", "Watch")]));
        f.look(T0 + 7);
        assert_eq!(f.is("s-1").0, Is::Done);
        assert!(f.status("s-1").left);
        f.hook(T0 + 8, "Stop", json!({}));
        assert!(!f.status("s-1").left);
    }

    #[test]
    fn a_stop_is_held_back_once_and_not_in_two_turns_in_a_row() {
        let f = fx();
        let asks = |at, extra| f.reg.stops("here", stop(at, extra), at).unwrap().asks;
        assert!(f.reg.stops("here", stop(T0, json!({})), T0).is_err());
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        // Asking changes nothing, and does not need the report of the stop.
        assert!(asks(T0 + 1, json!({})) && asks(T0 + 1, json!({})));
        assert_eq!(f.is("s-1").0, Is::Working);
        f.hook(T0 + 1, "Stop", json!({}));
        assert!(asks(T0 + 1, json!({})));
        f.hook(T0 + 2, "Stop", json!({"stop_hook_active": true}));
        assert_eq!(f.is("s-1").0, Is::Unsaid);
        f.hook(T0 + 10, "UserPromptSubmit", json!({"prompt": "go"}));
        assert!(!asks(T0 + 11, json!({})));
        f.hook(T0 + 11, "Stop", json!({}));
        assert_eq!(f.is("s-1").0, Is::Unsaid);
        f.hook(T0 + 20, "UserPromptSubmit", json!({"prompt": "go"}));
        assert!(asks(T0 + 21, json!({})));
        f.hook(T0 + 21, "Stop", json!({}));
        // It answers while it is held back.
        f.hook(T0 + 22, "PreToolUse", json!({"tool_name": "Bash"}));
        says(&f, "s-1", T0 + 23, Says::Waits, "for the release", None).unwrap();
        f.hook(T0 + 24, "Stop", json!({"stop_hook_active": true}));
        assert_eq!(f.is("s-1"), (Is::Waiting, T0 + 23, some("for the release")));
        f.hook(T0 + 30, "UserPromptSubmit", json!({"prompt": "go"}));
        assert!(asks(T0 + 31, json!({})));
        // It said so before another hook held it back.
        says(&f, "s-1", T0 + 32, Says::Done, "All", None).unwrap();
        f.hook(T0 + 33, "Stop", json!({}));
        f.hook(T0 + 34, "PreToolUse", json!({"tool_name": "Read"}));
        f.hook(T0 + 35, "Stop", json!({"stop_hook_active": true}));
        assert_eq!(f.is("s-1").0, Is::Done);
    }

    #[test]
    fn a_codex_stop_that_was_held_back_is_not_asked_again() {
        let f = fx();
        let event = |at, hook: &str, extra| {
            let mut event = stop(at, extra);
            event["harness"] = json!("codex");
            event["payload"]["hook_event_name"] = json!(hook);
            event
        };
        let asks = |at, extra| {
            f.reg
                .stops("here", event(at, "Stop", extra), at)
                .unwrap()
                .asks
        };
        let turn = |at| {
            let prompt = event(at, "UserPromptSubmit", json!({"prompt": "go"}));
            f.reg.ingest("here", prompt, at).unwrap();
        };
        turn(T0);
        let word = Some((Says::NeedsOwner, "Blue or green?".into()));
        let at = (T0 + 1, T0 + 1);
        f.reg.say("here/codex/s-1", word, None, at).unwrap();
        turn(T0 + 10);
        assert!(asks(T0 + 11, json!({})));
        assert!(!asks(T0 + 12, json!({"stop_hook_active": true})));
    }

    #[test]
    fn a_question_to_the_owner_is_not_lost_under_work_it_left() {
        let f = fx();
        let tasks = left(&[("b1", "shell", "Full check")]);
        let asks = |at| {
            f.reg
                .stops("here", stop(at, tasks.clone()), at)
                .unwrap()
                .asks
        };
        let turn = |at| {
            f.hook(
                at,
                "UserPromptSubmit",
                json!({"prompt": "the check goes on"}),
            )
        };
        turn(T0);
        f.task(20, "b1", "cargo", T0);
        f.look(T0 + 1);
        assert!(!asks(T0 + 1));
        says(&f, "s-1", T0 + 2, Says::NeedsOwner, "Blue or green?", None).unwrap();
        assert!(!asks(T0 + 3));
        f.hook(T0 + 3, "Stop", tasks.clone());
        // Another turn, begun by whatever, says nothing of the question.
        turn(T0 + 10);
        assert!(asks(T0 + 11));
        f.hook(T0 + 11, "Stop", tasks.clone());
        assert_eq!(f.is("s-1").0, Is::Working);
        // Held back, it says that the question is still open.
        f.hook(T0 + 12, "PreToolUse", json!({"tool_name": "Bash"}));
        let same = (T0 + 13, T0 + 13);
        f.reg.say("here/claude/s-1", None, None, same).unwrap();
        let mut held = tasks.clone();
        held["stop_hook_active"] = json!(true);
        f.hook(T0 + 14, "Stop", held.clone());
        assert_eq!(f.is("s-1"), (Is::NeedsYou, T0 + 2, some("Blue or green?")));
        // One that does not answer is left alone in its next turn.
        turn(T0 + 20);
        assert!(asks(T0 + 21));
        f.hook(T0 + 21, "Stop", held);
        turn(T0 + 30);
        assert!(!asks(T0 + 31));
        f.hook(T0 + 31, "Stop", tasks.clone());
        // Once it says something else, its work speaks for it again.
        turn(T0 + 40);
        assert!(asks(T0 + 41));
        says(&f, "s-1", T0 + 42, Says::Waits, "the full check", None).unwrap();
        f.hook(T0 + 43, "Stop", tasks.clone());
        turn(T0 + 50);
        assert!(!asks(T0 + 51));
    }

    #[test]
    fn what_a_stop_leaves_running_need_not_be_said() {
        let f = fx();
        let asks = |at, extra| {
            f.look(at);
            f.reg.stops("here", stop(at, extra), at).unwrap().asks
        };
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        f.task(30, "b2", "sleep", T0);
        let tasks = [("m1", "monitor", "Watch"), ("b2", "shell", "Loop")];
        assert!(!asks(T0 + 9, left(&tasks)));
        f.hook(T0 + 9, "Stop", left(&tasks));
        assert!(asks(T0 + 9 + LOOP, left(&tasks)));
        // A heavy command counts at any age, in the queue and when it runs.
        f.hook(T0 + 9 + LOOP, "Stop", left(&tasks));
        for state in ["waiting", "running"] {
            f.job(50, "s-1", state, T0 + 5000);
            assert!(!asks(T0 + 3 * LOOP, left(&tasks)), "{state}");
        }
        f.gone(50);
        f.gone(30);
        f.gone(31);
        // A watch alone has no process.
        assert!(asks(T0 + 3 * LOOP, left(&tasks[..1])));
        let helper = json!({"agent_id": "a1", "agent_type": "Explore"});
        f.hook(T0 + 3 * LOOP, "SubagentStart", helper);
        assert!(!asks(T0 + 3 * LOOP + 1, json!({})));
    }

    #[test]
    fn a_wait_for_another_agent_goes_by_how_that_one_stands() {
        let f = fx();
        for sid in ["s-1", "s-2", "s-3"] {
            f.on("here", sid, T0, "UserPromptSubmit", json!({"prompt": "go"}));
        }
        let number = |sid: &str| f.record(sid).number.unwrap();
        let (one, two, three) = (number("s-1"), number("s-2"), number("s-3"));
        let waits = |sid, at, on: &str| says(&f, sid, at, Says::Waits, "the review", Some(on));
        assert!(waits("s-1", T0 + 1, &one).unwrap_err().contains("itself"));
        assert!(
            waits("s-1", T0 + 1, "999")
                .unwrap_err()
                .contains("no live agent")
        );
        waits("s-1", T0 + 1, &two).unwrap();
        f.hook(T0 + 2, "Stop", json!({}));
        assert_eq!(f.is("s-1"), (Is::Waiting, T0 + 1, some("the review")));
        assert_eq!(f.status("s-1").ids, [f.record("s-2").id]);
        // One that asks its owner goes on some time, one that only stopped does not.
        says(&f, "s-2", T0 + 3, Says::NeedsOwner, "Which?", None).unwrap();
        f.on("here", "s-2", T0 + 4, "Stop", json!({}));
        assert_eq!(f.is("s-1").0, Is::Waiting);
        f.on(
            "here",
            "s-2",
            T0 + 5,
            "UserPromptSubmit",
            json!({"prompt": "go"}),
        );
        f.on("here", "s-2", T0 + 6, "Stop", json!({}));
        let why = |what: &str| some(&format!("{two} {what}: the review"));
        assert_eq!(
            f.is("s-1"),
            (
                Is::Stalled,
                T0 + 6,
                why("ended its turn without saying done")
            )
        );
        // Two and three wait for each other; one waits for them.
        f.on(
            "here",
            "s-2",
            T0 + 7,
            "UserPromptSubmit",
            json!({"prompt": "go"}),
        );
        waits("s-2", T0 + 8, &three).unwrap();
        waits("s-3", T0 + 8, &two).unwrap();
        for sid in ["s-2", "s-3"] {
            f.on("here", sid, T0 + 9, "Stop", json!({}));
        }
        let circle = some(&format!("{three} waits for this one: the review"));
        assert_eq!((f.is("s-2").0, f.is("s-2").2), (Is::Stalled, circle));
        assert_eq!((f.is("s-3").0, f.is("s-1").0), (Is::Stalled, Is::Waiting));
        // Done, after the wait began.
        f.on(
            "here",
            "s-2",
            T0 + 20,
            "UserPromptSubmit",
            json!({"prompt": "go"}),
        );
        says(&f, "s-2", T0 + 21, Says::Done, "Reviewed", None).unwrap();
        f.on("here", "s-2", T0 + 22, "Stop", json!({}));
        assert_eq!(
            (f.is("s-1").0, f.is("s-1").2),
            (Is::Stalled, why("is done"))
        );
        assert!(waits("s-1", T0 + 30, &two).unwrap_err().contains("go on"));
        let again = f.reg.say("here/claude/s-1", None, None, (T0 + 31, T0 + 31));
        assert!(again.unwrap_err().contains("go on"));
        assert!(says(&f, "s-1", T0, Says::Done, "All", None).is_err());
        f.on("here", "s-2", T0 + 40, "SessionEnd", json!({}));
        assert_eq!(f.is("s-1").2, why("has ended"));
    }

    #[test]
    fn a_worker_that_waits_for_the_one_that_waits_for_it_is_stalled() {
        let f = fx();
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        let start = |sid: &str| {
            json!({"harness": "claude", "at": T0, "pid": PID,
                "parent": {"harness": "claude", "session_id": "s-1"},
                "payload": {"session_id": sid, "hook_event_name": "UserPromptSubmit", "prompt": "go"}})
        };
        for sid in ["s-2", "s-3"] {
            f.reg.ingest("here", start(sid), T0).unwrap();
        }
        let (one, two) = (f.record("s-1").number, f.record("s-2").number);
        says(&f, "s-2", T0 + 1, Says::Waits, "a word", one.as_deref()).unwrap();
        f.on("here", "s-2", T0 + 2, "Stop", json!({}));
        f.hook(T0 + 2, "Stop", json!({}));
        // The other worker can still wake it.
        assert_eq!((f.is("s-1").0, f.is("s-2").0), (Is::Working, Is::Waiting));
        f.on("here", "s-3", T0 + 3, "Stop", json!({}));
        let circle = format!("{} waits for this one: a word", one.unwrap());
        // In whatever order they are looked at.
        for at in T0 + 4..T0 + 40 {
            f.look(at);
            assert_eq!(f.is("s-1").0, Is::Waiting);
            assert_eq!((f.is("s-2").0, f.is("s-2").2), (Is::Stalled, some(&circle)));
        }
        // What it said of another counts only while it waits for that.
        f.hook(T0 + 50, "UserPromptSubmit", json!({"prompt": "go"}));
        says(&f, "s-1", T0 + 51, Says::Waits, "a word", two.as_deref()).unwrap();
        f.task(20, "b1", "cargo", T0);
        f.hook(T0 + 52, "Stop", left(&[("b1", "shell", "Build")]));
        f.look(T0 + 53);
        assert_eq!((f.is("s-1").0, f.is("s-2").0), (Is::Working, Is::Waiting));
    }

    #[test]
    fn a_failed_turn_is_stalled_until_the_next() {
        let f = fx();
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        f.hook(T0 + 1, "StopFailure", json!({"error": "rate_limit"}));
        let failed = some("its last turn failed: rate_limit");
        assert_eq!(f.is("s-1"), (Is::Stalled, T0 + 1, failed));
        f.hook(T0 + 2, "UserPromptSubmit", json!({"prompt": "go"}));
        let said = "Both pages are fixed.\nThe tests pass.";
        f.hook(T0 + 3, "Stop", json!({"last_assistant_message": said}));
        let words = some("Both pages are fixed. The tests pass.");
        assert_eq!(f.is("s-1"), (Is::TurnEnded, T0 + 3, words));
        // A turn that ends without a word does not say those of the one before it.
        f.hook(T0 + 4, "UserPromptSubmit", json!({"prompt": "go"}));
        f.hook(T0 + 5, "Stop", json!({}));
        assert_eq!(f.is("s-1"), (Is::TurnEnded, T0 + 5, None));
    }

    /// Claude Code reports neither the start nor the end of a helper such as `web-fetch`.
    #[test]
    fn a_helper_without_an_end_ends_with_its_call_or_its_file() {
        let f = fx();
        let step = |id: &str, at: u64| {
            let tool = json!({"agent_id": id, "agent_type": "web-fetch", "tool_name": "WebFetch"});
            f.hook(at, "PreToolUse", tool);
        };
        let answer = |id: &str, status: &str, at: u64| {
            let input = json!({"description": "Read a page", "subagent_type": "web-fetch"});
            let response = json!({"status": status, "agentId": id});
            let call =
                json!({"tool_name": "Agent", "tool_input": input, "tool_response": response});
            f.hook(at, "PostToolUse", call);
        };
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        step("a1", T0 + 1);
        step("a2", T0 + 1);
        answer("a1", "completed", T0 + 2);
        answer("a2", "async_launched", T0 + 2);
        assert_eq!(
            (f.is("s-1/a1").0, f.is("s-1/a2").0),
            (Is::Ended, Is::Working)
        );
        // It was given more work.
        step("a1", T0 + 9);
        assert_eq!(f.is("s-1/a1").0, Is::Working);
        let noted = |at: u64| {
            move |s: &ObservedSession| OwnFile {
                finished: s.key.ends_with("/a2").then_some(at),
                ..OwnFile::default()
            }
        };
        step("a2", T0 + 60_000);
        f.look_with(T0 + 61_000, noted(T0 + 50_000));
        assert_eq!(f.is("s-1/a2").0, Is::Working);
        f.look_with(T0 + 61_000, noted(T0 + 60_500));
        assert_eq!(f.is("s-1/a2"), (Is::Ended, T0 + 60_500, None));
        // A file that says nothing ends nobody.
        assert_eq!(f.is("s-1/a1").0, Is::Working);
    }

    /// A page reader whose last word is the end of a tool call, saved by a version that
    /// knew no status.
    #[test]
    fn a_helper_left_by_an_older_version_ends_at_the_first_look() {
        let f = fx();
        let tool = json!({"agent_id": "a1", "agent_type": "web-fetch", "tool_name": "WebFetch"});
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        f.hook(T0 + 1, "PreToolUse", tool.clone());
        f.hook(T0 + 2, "PostToolUse", tool);
        f.reg.save().unwrap();
        let file = f.dir.path().join("observed.json");
        let mut saved: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        for s in saved["sessions"].as_array_mut().unwrap() {
            for new in ["status", "about", "failed", "backgroundIds"] {
                assert!(s.as_object_mut().unwrap().remove(new).is_some(), "{new}");
            }
        }
        fs::write(&file, saved.to_string()).unwrap();
        let later = T0 + 4 * LOOP;
        let again = Registry::load(f.dir.path(), "here", &f.proc(), later, Default::default());
        let noted = |s: &ObservedSession| OwnFile {
            written: Some(T0 + 8_000),
            finished: s.key.ends_with("/a1").then_some(T0 + 8_000),
            stopped: None,
        };
        again.look(None, noted, later);
        let all = again.list();
        let helper = all.iter().find(|s| s.key.ends_with("/a1")).unwrap();
        assert_eq!(helper.ended_at, Some(T0 + 8_000));
        assert_eq!(helper.status.as_ref().unwrap().state, Is::Ended);
    }

    #[test]
    fn another_host_is_given_more_time_and_its_processes_are_not_known() {
        let f = fx();
        f.task(20, "b1", "cargo", T0);
        let id = f.on(
            "away",
            "s-1",
            T0,
            "UserPromptSubmit",
            json!({"prompt": "go"}),
        );
        let is = || {
            let s = f.reg.get(&id).unwrap().status.unwrap();
            (s.state, s.reason)
        };
        f.look(T0 + SILENT_SEEN);
        assert_eq!(is(), (Is::Working, None));
        f.look(T0 + SILENT_UNSEEN);
        assert_eq!(is(), (Is::Stalled, some("no news")));
        f.on(
            "away",
            "s-1",
            T0 + LOOP,
            "Stop",
            left(&[("b1", "shell", "Build")]),
        );
        f.look(T0 + LOOP + 1);
        assert_eq!(is(), (Is::Waiting, some("Build")));
        f.look(T0 + 2 * LOOP);
        assert_eq!(is(), (Is::TurnEnded, some("left running for 1 h: Build")));
    }

    #[test]
    fn a_quiet_session_stays_while_its_process_lives_and_keeps_its_time() {
        let f = fx();
        f.hook(T0, "UserPromptSubmit", json!({"prompt": "go"}));
        f.hook(T0 + 1, "Stop", json!({}));
        let later = T0 + 2 * OBS_SILENT_END.as_millis() as u64;
        f.reg.sweep(later);
        assert_eq!(f.is("s-1"), (Is::TurnEnded, T0 + 1, None));
        f.reg.save().unwrap();
        let before = f.status("s-1");
        let proc_root = f.proc();
        let again = Registry::load(
            Path::new(f.dir.path()),
            "here",
            &proc_root,
            later,
            Default::default(),
        );
        assert_eq!(again.list()[0].status.as_ref(), Some(&before));
        // A look that finds nothing new is no reason to write.
        again.look(None, |_| OwnFile::default(), later + 1);
        assert!(again.drain().is_empty());
        f.gone(PID);
        f.reg.sweep(later + 1);
        assert_eq!(f.is("s-1").0, Is::Ended);
    }
}
