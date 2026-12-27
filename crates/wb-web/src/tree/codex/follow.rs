//! Follows a Codex thread through its file. Its records have no parents, so the order of
//! the file is that of the history; what comes of a call is told in records of its own.
use std::collections::HashMap;

use serde::Deserialize;
use serde_json::Value;

use super::super::index::{Index, Location};
use super::super::record::{Block, PARENT_TASK, key, local, near, time};
use super::super::{Did, Kind, Node};
use super::files::began;
use super::usage::{Info, Responses};
use super::{Tie, blocks, rests};

/// How many calls are kept to find what is told of them later.
const CALLS_MAX: usize = 256;
/// How many files of an edit are looked at to know it again.
const FILES_MAX: usize = 64;
/// How the records begin of which no more is decoded than what is used, and in how much of
/// their start that stands. In a long thread two of three are such.
const BRIEF: [&[u8]; 2] = [
    br#""payload":{"type":"token_count""#,
    br#""payload":{"type":"agent_message""#,
];
const BRIEF_WITHIN: usize = 160;

/// What is used of them.
#[derive(Deserialize)]
struct Brief<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    ordinal: Option<u64>,
    #[serde(borrow)]
    payload: Told<'a>,
}

#[derive(Deserialize)]
struct Told<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    info: Option<Info>,
}

/// What is known of the thread so far.
#[derive(Default)]
pub(in super::super) struct Thread {
    /// Its own id, from the first record.
    id: Option<String>,
    /// Another agent started it.
    helper: bool,
    /// The one who started it writes to it under the role of the user.
    spoken: bool,
    /// Its file begins with a copy of its parent's history, up to this ordinal.
    start: u64,
    /// The copy has no end that is told: the next records are the parent's still.
    copied: bool,
    calls: Vec<Open>,
    /// Calls that started a helper whose file does not say yet that it is the session's.
    pub sought: Vec<(usize, String)>,
    /// How much the model had in front of it.
    used: Option<u64>,
    /// The compaction after which that was not counted yet.
    compacted: Option<usize>,
    pub responses: Responses,
    /// The turn that runs, and the prompt of each one.
    turn: Box<str>,
    /// That turn is over.
    rested: bool,
    prompts: HashMap<Box<str>, usize>,
    /// The first row of the round.
    step: Option<usize>,
    /// Something came back since, so what the agent does next is a new round.
    back: bool,
}

/// A call of which more may be told.
struct Open {
    row: usize,
    id: Box<str>,
    turn: Box<str>,
    tie: Tie,
    /// Codex told what came of it.
    told: bool,
    /// Its call has its output. What it started can still go on.
    over: bool,
}

impl Thread {
    fn begins(&mut self, p: &Value) {
        let id = key(&p["id"]);
        if self.id.is_some() {
            self.copied |= self.helper && self.start == 0 && id != self.id.as_deref();
            return;
        }
        self.id = id.map(str::to_owned);
        self.helper = p["parent_thread_id"].is_string() || p["source"]["subagent"].is_object();
        self.spoken = self.helper && p["multi_agent_version"] != "v2";
        self.start = p["subagent_history_start_ordinal"].as_u64().unwrap_or(0);
        self.copied = self.helper && self.start == 0 && p["forked_from_id"].is_string();
    }

    /// Whether a record is only a copy from the parent's history.
    fn inherits(&mut self, row: &Value) -> bool {
        let p = &row["payload"];
        // The ids of threads and turns begin with the time. Some turns that Codex starts by
        // itself have other ids, but never the first one of a helper.
        if self.copied && p["type"] == "task_started" {
            let turn = p["turn_id"].as_str().and_then(began);
            self.copied = turn.is_none() || turn < self.id.as_deref().and_then(began);
        }
        self.before(row["ordinal"].as_u64())
    }

    /// Whether a record with this number is of the copy.
    fn before(&self, ordinal: Option<u64>) -> bool {
        self.copied || ordinal.is_some_and(|n| n < self.start)
    }

    /// The call of which a record of a turn tells. Of several that say the same it is the
    /// first in the same directory. A cell that goes on does its later calls in the turn
    /// that waits for it.
    fn find(&self, id: Option<&str>, tie: &Tie, turn: &str) -> Option<usize> {
        let by = |fits: &dyn Fn(&Open) -> bool| {
            let goes_on = |c: &Open| c.tie.runs.is_some() && !c.over && *self.turn == *turn;
            let same = |c: &Open| turn.is_empty() || c.turn.is_empty() || *c.turn == *turn;
            let all = self.calls.iter().enumerate();
            let all = all.filter(|(_, c)| !c.told && (same(c) || goes_on(c)) && fits(c));
            all.min_by_key(|(_, c)| (!same(c), c.tie.place != tie.place))
                .map(|(n, _)| n)
        };
        (self.calls.iter().position(|c| Some(&*c.id) == id))
            .or_else(|| by(&|c| !c.over && c.tie.whole && c.tie.fits(tie)))
            .or_else(|| by(&|c| !c.over && !c.tie.whole && c.tie.tool == tie.tool))
            .or_else(|| by(&|c| c.tie.whole && c.tie.fits(tie)))
    }

    fn keep(&mut self, call: Open) {
        if self.calls.len() == CALLS_MAX {
            self.calls.retain(|c| !(c.told && c.over));
            // What goes on is told of later, so more of that stays. It does not push out all
            // the rest: some never end.
            for (over, most) in [(true, CALLS_MAX / 8), (false, CALLS_MAX / 4 * 3)] {
                let all = self.calls.iter().filter(|c| c.over == over).count();
                let mut spare = all.saturating_sub(most);
                self.calls.retain(|c| {
                    let goes = c.over == over && spare > 0;
                    spare -= usize::from(goes);
                    !goes
                });
            }
        }
        self.calls.push(call);
    }
}

impl Tie {
    fn fits(&self, told: &Self) -> bool {
        let same = |a: &String, b: &String| {
            // Code names files from its directory.
            a == b
                || self.tool == "apply_patch"
                    && a.strip_suffix(&**b).is_some_and(|a| a.ends_with('/'))
        };
        let (mine, told_) = (&self.words, &told.words);
        self.tool == told.tool
            && (mine.is_empty()
                || told_.is_empty()
                || mine.len() == told_.len()
                    && (told_.iter().take(FILES_MAX)).all(|t| mine.iter().any(|m| same(t, m))))
    }
}

impl Index {
    /// Reads a record of Codex of which little or nothing is used, without decoding the rest.
    /// False when it is another one or has an unusual form.
    pub(in super::super) fn brief(&mut self, line: &[u8]) -> bool {
        let head = &line[..line.len().min(BRIEF_WITHIN)];
        let quotes = (0..head.len()).filter(|n| head[*n] == b'"');
        let mut starts = quotes.map(|n| &head[n..]);
        if !starts.any(|part| BRIEF.iter().any(|b| part.starts_with(b))) {
            return false;
        }
        let Ok(brief) = serde_json::from_slice::<Brief>(line) else {
            return false;
        };
        match (brief.kind, brief.payload.kind) {
            ("event_msg", "token_count") => {
                let copy = self.thread.before(brief.ordinal);
                self.used(brief.payload.info, copy);
                true
            }
            // The same words stand in the model's own form.
            ("event_msg", "agent_message") => true,
            _ => false,
        }
    }

    /// Notes how much the model had in front of it, unless that is a `copy` from the parent.
    fn used(&mut self, info: Option<Info>, copy: bool) {
        let Some(info) = info else {
            return;
        };
        self.thread.responses.count(&info, copy);
        if copy {
            return;
        }
        let tokens = info.last_token_usage.and_then(|last| last.total_tokens);
        self.thread.used = tokens.or(self.thread.used);
        if tokens.is_some()
            && let Some(note) = self.thread.compacted.take()
            && let Some(both) = &mut self.rows[note - 1].tokens
        {
            both[1] = tokens;
            self.touch(note);
        }
    }

    /// Reads a record of Codex.
    pub(in super::super) fn codex(&mut self, row: &Value, loc: Location) {
        let p = &row["payload"];
        if row["type"] == "session_meta" {
            if self.thread.id.is_none() {
                self.cwd = p["cwd"].as_str().map(str::to_owned);
            }
            return self.thread.begins(p);
        }
        let copy = self.thread.inherits(row);
        if p["type"] == "token_count" {
            return self.used(Info::deserialize(&p["info"]).ok(), copy);
        }
        if copy {
            return;
        }
        if row["type"] == "turn_context" {
            if let Some(version) = p["multi_agent_version"].as_str() {
                self.thread.spoken = self.thread.helper && version != "v2";
            }
            return;
        }
        if p["type"] == "thread_rolled_back" {
            return self.thread.responses.cut(self.rows.len() + 1);
        }
        if p["type"] == "task_started" {
            self.thread.responses.begin();
            self.thread.turn = p["turn_id"].as_str().unwrap_or_default().into();
            self.thread.rested = false;
        }
        // A command can end long after the turn that started it.
        let turn = p["turn_id"].as_str().unwrap_or_default();
        let before =
            (self.thread.prompts.get(turn).copied()).filter(|_| turn != &*self.thread.turn);
        let now = self.last.turn;
        if before.is_some() {
            self.last.turn = before;
        }
        // What comes after the end of a turn does not begin it again.
        let old = (self.last.turn).filter(|_| before.is_some() || self.thread.rested);
        let ended = old.and_then(|t| self.rows[t - 1].did.as_ref()?.ended);
        self.parts(row, loc);
        if ended.is_some()
            && let Some(did) = old.and_then(|t| self.rows[t - 1].did.as_mut())
        {
            did.ended = ended;
        }
        if rests(row) == Some(true) {
            self.end(self.last.turn, time(row));
            self.thread.rested |= before.is_none();
        }
        if before.is_some() {
            self.last.turn = now;
        }
    }

    fn parts(&mut self, row: &Value, mut loc: Location) {
        let at = time(row);
        let cwd = self.cwd.clone().unwrap_or_default();
        let mut blocks = blocks(row);
        for part in &mut blocks {
            part.files.iter_mut().for_each(|f| *f = near(f, &cwd));
            if let Some(tie) = part.tie.as_mut().filter(|t| t.tool == "command") {
                tie.place.get_or_insert_with(|| cwd.clone());
            }
            if let (Some(says), Some(does)) = (&part.headline, part.does) {
                part.headline = Some(local(says, does, &cwd));
            }
        }
        let turn = row["payload"]["turn_id"].as_str().unwrap_or_default();
        let mut parts = blocks.into_iter().enumerate();
        while let Some((i, part)) = parts.next() {
            loc.block = i;
            let native = format!("@{}.{i}", loc.start);
            let tie = part.tie.clone().unwrap_or_default();
            match part.kind {
                Kind::Tool if tie.told => {
                    let Some((n, result)) = parts.next() else {
                        return;
                    };
                    let call = match self.thread.find(part.call, &tie, turn) {
                        Some(call) => {
                            self.told(call, &part);
                            call
                        }
                        None => self.call(part, native.clone(), loc, at),
                    };
                    loc.block = n;
                    self.outcome(call, result, format!("@{}.{n}", loc.start), loc, at);
                }
                Kind::Tool => {
                    self.call(part, native, loc, at);
                }
                Kind::Result => self.output(part, native, loc, at),
                _ => self.words(part, native, loc, at),
            }
        }
    }

    /// Puts a row under the prompt.
    fn under(&mut self, part: &Block, key: String, at: Option<u64>) -> Node {
        let mut node = Node::of(part);
        node.at = at;
        node.key = key;
        node.error = part.error;
        node.errors = usize::from(part.error);
        node.parent = self.last.turn;
        if matches!(part.kind, Kind::Tool | Kind::Message | Kind::Thought) {
            // What Codex tells late belongs to the round that did it.
            let late = part.tie.as_ref().is_some_and(|t| t.told);
            let new = std::mem::take(&mut self.thread.back) && !late;
            if new || self.thread.step.is_none() {
                self.thread.step = Some(self.rows.len() + 1);
            }
            self.thread.back |= late;
            if !late {
                self.thread.responses.row(self.rows.len() + 1, new);
            }
            node.step = self.thread.step;
        }
        node
    }

    fn words(&mut self, mut part: Block, key: String, loc: Location, at: Option<u64>) {
        if part.kind == Kind::Thought {
            self.thought[usize::from(part.silent())] = true;
        }
        if part.silent() {
            self.thread.responses.unseen();
            return;
        }
        if part.kind == Kind::Turn && self.thread.spoken {
            (part.kind, part.label, part.note) = (Kind::Note, PARENT_TASK, Some("task"));
        }
        if part.label == PARENT_TASK && std::mem::replace(&mut self.tasked, true) {
            (part.label, part.note) = ("Agent message", Some("agent"));
        }
        let heading = part.kind == Kind::Turn || part.label == PARENT_TASK;
        let mut node = self.under(&part, key, at);
        if heading {
            node.parent = None;
            self.end(self.prompt, None);
            node.did = Some(Box::new(Did {
                seen: at,
                ..Did::default()
            }));
            self.thread.step = None;
            self.thread.responses.begin();
        }
        if part.note == Some("compaction") {
            self.thread.responses.cut(self.rows.len() + 1);
            node.tokens = Some([self.thread.used, None]);
            self.thread.compacted = Some(self.rows.len() + 1);
        }
        let id = self.push(node, loc);
        self.count(id, &part);
        if heading {
            self.prompt = Some(id);
            self.last.turn = Some(id);
            let turn = self.thread.turn.clone();
            self.thread.prompts.entry(turn).or_insert(id);
        }
        if part.note == Some("interruption") {
            for n in 0..self.thread.calls.len() {
                let call = &self.thread.calls[n];
                // What earlier turns left in the background goes on.
                if !call.told && !call.over && call.turn == self.thread.turn {
                    self.cease(n, "stopped", at);
                }
            }
        }
    }

    fn call(&mut self, part: Block, key: String, loc: Location, at: Option<u64>) -> usize {
        let mut node = self.under(&part, key, at);
        node.edit = part.does == Some("edit");
        node.open = usize::from(part.label == "request_user_input");
        let row = self.push(node, loc);
        self.count(row, &part);
        self.thread.keep(Open {
            row,
            id: part.call.unwrap_or_default().into(),
            turn: self.thread.turn.clone(),
            tie: part.tie.unwrap_or_default(),
            told: false,
            over: false,
        });
        self.thread.calls.len() - 1
    }

    /// Codex tells what a call did of which the code did not say it.
    fn told(&mut self, call: usize, part: &Block) {
        let open = &mut self.thread.calls[call];
        let same = Some(&open.tie.tool) == part.tie.as_ref().map(|t| &t.tool);
        if open.told || open.tie.whole && same {
            return;
        }
        let told = Node::of(part);
        let row = &mut self.rows[open.row - 1];
        let (was, turn) = (row.does, row.parent);
        row.edit = part.does == Some("edit");
        row.does = told.does;
        row.label = told.label;
        row.summary = told.summary;
        row.files = told.files;
        row.lines = told.lines;
        if let Some(did) = turn.and_then(|t| self.rows[t - 1].did.as_deref_mut()) {
            *did.of(was) -= 1;
            *did.of(part.does) += 1;
        }
    }

    /// What came of a call, as Codex tells it.
    fn outcome(&mut self, call: usize, part: Block, key: String, loc: Location, at: Option<u64>) {
        let open = &mut self.thread.calls[call];
        let row = open.row;
        let known = std::mem::replace(&mut open.told, true);
        if let Some(worker) = part.tie.as_ref().and_then(|t| t.worker.as_deref()) {
            self.thread.sought.push((row, worker.to_owned()));
        }
        // The output of a call that Codex tells of by the same id says the same.
        let answered =
            self.thread.calls[call].over && Some(&*self.thread.calls[call].id) == part.call;
        // One that was stopped can run on. How that ended is no answer to the call.
        let stopped = self.rows[row - 1].state == Some("stopped");
        if !known && !answered && !stopped {
            self.close(call, part, key, loc, at);
        }
    }

    /// The output of a call: that of a cell is for all the calls in it.
    fn output(&mut self, mut part: Block, key: String, loc: Location, at: Option<u64>) {
        let tie = part.tie.clone().unwrap_or_default();
        let mine = |c: &Open| Some(&*c.id) == part.call && !c.over;
        let all: Vec<usize> = (self.thread.calls.iter().enumerate())
            .filter_map(|(n, c)| mine(c).then_some(n))
            .collect();
        let Some(&last) = all.last() else {
            return;
        };
        let call = &self.thread.calls[last];
        let row = call.row;
        // Codex marks no error in what it answers in words.
        if call.tie.json && !call.told && !tie.json && !part.stopped && !part.text.trim().is_empty()
        {
            (part.error, part.label) = (true, "Failed");
        }
        if let Some(worker) = tie
            .worker
            .filter(|_| self.rows[row - 1].does == Some("helper"))
        {
            self.thread.sought.push((row, worker));
        }
        let state = match (part.error, part.stopped) {
            (true, _) => "failed",
            (_, true) => "stopped",
            _ => "done",
        };
        // What it waited for ended as well, or goes on.
        let waited = self.thread.calls[last].tie.runs.clone();
        if waited.is_some() && tie.runs.is_none() {
            for n in 0..self.thread.calls.len() {
                let c = &self.thread.calls[n];
                if all.contains(&n) || c.tie.runs != waited || c.over {
                    continue;
                }
                if !c.told {
                    // What is still told of it is told in the turn that waited.
                    self.thread.calls[n].turn = self.thread.turn.clone();
                    self.cease(n, state, at);
                    continue;
                }
                // It has failed once, there.
                part.error &= self.rows[c.row - 1].state != Some("failed");
                self.thread.calls[n].over = true;
            }
        }
        if let Some(runs) = tie.runs.filter(|_| waited.is_none()) {
            // Codex begins to count again when it starts again: an older one is gone.
            for (n, c) in self.thread.calls.iter_mut().enumerate() {
                if all.contains(&n) {
                    c.tie.runs = Some(runs.clone());
                } else if c.tie.runs.as_ref() == Some(&runs) {
                    (c.tie.runs, c.over) = (None, true);
                }
            }
            return;
        }
        let failed = |s: &Self, n: usize| s.rows[s.thread.calls[n].row - 1].state == Some("failed");
        let broke = all.iter().any(|n| failed(self, *n));
        let open: Vec<usize> = (all.iter().copied())
            .filter(|n| !self.thread.calls[*n].told)
            .collect();
        for n in &all {
            self.thread.calls[*n].over = true;
        }
        match open.split_first() {
            Some((&first, rest)) => {
                // After the call that failed the code went no further.
                let after = if part.error { "stopped" } else { state };
                if part.error && broke {
                    self.cease(first, "stopped", at);
                } else {
                    self.close(first, part, key, loc, at);
                }
                for n in rest {
                    self.cease(*n, after, at);
                }
            }
            // The code itself failed after its calls had ended well.
            None if part.error && !broke => {
                let row = self.thread.calls[last].row;
                self.reply(row, &part, key, loc, at);
            }
            None => {}
        }
    }

    /// Ends a call that has no result of its own.
    fn cease(&mut self, call: usize, state: &'static str, at: Option<u64>) {
        let open = &mut self.thread.calls[call];
        open.over = true;
        let id = open.row;
        let row = &mut self.rows[id - 1];
        row.state = Some(state);
        row.took = at.zip(row.at).and_then(|(b, a)| b.checked_sub(a));
        // A question that is stopped waits for no answer.
        let asked = std::mem::take(&mut row.open);
        let mut up = row.parent;
        self.touch(id);
        while let Some(n) = up.filter(|_| asked > 0) {
            self.rows[n - 1].open -= asked;
            up = self.rows[n - 1].parent;
            self.touch(n);
        }
    }

    fn close(&mut self, call: usize, part: Block, key: String, loc: Location, at: Option<u64>) {
        let id = self.thread.calls[call].row;
        let row = &mut self.rows[id - 1];
        row.state = Some(match (part.error, part.stopped) {
            (true, _) => "failed",
            (_, true) => "stopped",
            _ => "done",
        });
        row.took = at.zip(row.at).and_then(|(b, a)| b.checked_sub(a));
        self.reply(id, &part, key, loc, at);
    }

    fn reply(&mut self, row: usize, part: &Block, key: String, loc: Location, at: Option<u64>) {
        let mut node = self.under(part, key, at);
        node.parent = Some(row);
        let tool = &mut self.rows[row - 1];
        tool.size += node.size;
        match tool.state {
            // What Codex tells was changed counts for more than what the code says.
            Some("done") => {
                tool.lines = part.lines.or(tool.lines);
                if !node.files.is_empty() {
                    tool.files = std::mem::take(&mut node.files);
                }
            }
            _ => tool.lines = None,
        }
        node.lines = None;
        let id = self.push(node, loc);
        self.count(id, part);
        self.thread.back = true;
    }
}
