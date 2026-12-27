//! Source order is stable. A turn is a heading, not a chain of increasingly
//! indented replies. The native predecessor graph identifies alternative paths;
//! call IDs, never adjacency, supply the tool/result and spawn edges.
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::os::unix::fs::{FileExt, MetadataExt};
use std::time::SystemTime;

use serde_json::Value;

use super::codex::Thread;
use super::context::{Record, What};
use super::entry::{self, Entry};
use super::files::{PIECES_MAX, Sources, part, valid_id};
use super::record::{
    Block, Doing, PARENT_TASK, blocks, ends, key, latest, local, near, task, time,
};
use super::{Did, FILES_SHOWN, Kind, Node, Said};
use crate::observed::{ObsKind, ObservedSession, excerpt};
use crate::util::now_ms;

/// An image in a tool result is stored twice, so a record is often over 1 MiB.
pub(super) const RECORD_MAX: usize = 16 << 20;
/// Many times what a long session has. A row takes more memory than a short record.
pub(super) const ROWS_MAX: usize = 1 << 19;
/// As many workers as a session has files. Many calls can name the same ones.
const WORKERS_MAX: usize = PIECES_MAX;
/// Helpers of Codex without a file that are looked for again; the newest.
const SOUGHT_MAX: usize = 256;
const SUMMARY_MAX: usize = 192;
/// What the owner and the agent say is read, not scanned.
const TEXT_MAX: usize = 700;
/// How much of an answer is shown with its prompt.
const ANSWER_MAX: usize = 300;
/// Workers are not records: they appear when their file does, wherever their call stands.
/// Their ids lie above every record's, so the ids of records stay the order of the file.
const WORKERS: usize = 1_000_000_000;
/// Enough of a worker's end to hold its last call, even beside a long result.
pub(super) const END_BYTES: usize = 256 << 10;
const QUIET_MS: u64 = 3_600_000;

#[derive(Clone, Copy, Default)]
pub(super) struct Link {
    pub turn: Option<usize>,
    point: Option<usize>,
    pub record: Option<usize>,
    continued: bool,
}

#[derive(Clone, Copy, Default)]
pub(super) struct Location {
    pub start: u64,
    pub len: usize,
    pub block: usize,
}

struct Worker {
    node: Node,
    /// By its transcript or its run. Its metadata says it anew each time, because a
    /// message can set a finished worker to work again.
    finished: bool,
    len: u64,
    /// The index's tick when this last changed.
    tick: usize,
}

/// Claude Code's mark of a compaction. The summary that follows makes the row of both; a
/// mark without one gets its own when something else follows.
struct Boundary {
    node: Node,
    location: Location,
    record: Option<usize>,
}

#[derive(Default)]
pub(super) struct Index {
    pub rows: Vec<Node>,
    workers: Vec<Worker>,
    pub tick: usize,
    locations: Vec<Location>,
    pub records: Vec<Record>,
    /// Where the session started.
    pub cwd: Option<String>,
    pub links: HashMap<Box<str>, Link>,
    calls: HashMap<Box<str>, usize>,
    agents: HashSet<(usize, String)>,
    /// Agent calls whose worker is not known yet: it may be running.
    spawning: HashMap<Box<str>, usize>,
    /// Those of them that are over: their workers are looked for once more.
    spent: Vec<Box<str>>,
    workflows: BTreeSet<(usize, String)>,
    pub last: Link,
    /// What is known of a thread of Codex's.
    pub thread: Thread,
    /// The rows that changed without a new one below them, and at which tick.
    touched: Vec<(usize, usize)>,
    boundary: Option<Boundary>,
    /// The prompt read last.
    pub prompt: Option<usize>,
    /// The files changed below each prompt.
    changed: HashSet<(usize, String)>,
    /// Whether there was thinking with its words, and without.
    pub thought: [bool; 2],
    /// Whether there was a helper's task, and a compaction, that is only encrypted.
    pub sealed: [bool; 2],
    /// The model response read last, and its first row. Claude Code writes one response as
    /// several records, with the results of its earlier calls between them.
    step: (Box<str>, usize),
    /// The worker's task was seen. Notices can come before it.
    pub tasked: bool,
    /// A record was skipped, so the next unknown parent is probably that one.
    skipped: bool,
    pub generation: String,
    identity: (u64, u64),
    modified: Option<SystemTime>,
    length: u64,
    pub end: u64,
    /// How far a record over the limit was read that has no end yet.
    passed: u64,
    checkpoint: Vec<u8>,
}

impl Index {
    pub fn tail(s: &ObservedSession) -> Self {
        let mut index = Self {
            generation: format!("tail-{}-{}", s.started_at, s.counts.events),
            ..Self::default()
        };
        let mut turn = None;
        let (mut at, mut nth) = (0, 0);
        for line in &s.tail {
            let (kind, label) = match line.kind {
                ObsKind::Prompt => (Kind::Turn, "You"),
                ObsKind::ToolFail => (Kind::Error, "Failed"),
                ObsKind::TurnEnd => (Kind::Message, "Assistant"),
                ObsKind::Question | ObsKind::Permission => (Kind::Note, "Request"),
                _ => (Kind::Note, "Activity"),
            };
            let mut node = Node::new(kind, label, &line.text);
            if kind != Kind::Turn {
                node.parent = turn;
            }
            // The observed tail is already excerpted. There is no file body.
            node.summary = line.text.clone();
            // The tail is a window that slides under its positions.
            nth = if line.at == at { nth + 1 } else { 0 };
            at = line.at;
            node.key = format!("{at}.{nth}");
            node.body = false;
            let id = index.push(node, Location::default());
            if kind == Kind::Turn {
                turn = Some(id);
            }
        }
        index
    }

    pub fn push(&mut self, mut node: Node, location: Location) -> usize {
        let id = self.rows.len() + 1;
        node.id = id;
        if let Some(parent) = node.parent {
            self.rows[parent - 1].children += 1;
            let answered = node.kind == Kind::Result
                && self.rows[parent - 1].kind == Kind::Tool
                && self.rows[parent - 1].open != 0;
            let mut up = Some(parent);
            while let Some(n) = up {
                let a = &mut self.rows[n - 1];
                a.errors += node.errors;
                a.open = a.open + node.open - usize::from(answered);
                up = a.parent;
            }
        }
        self.rows.push(node);
        self.locations.push(location);
        id
    }

    /// The record a row comes from, if that has an id.
    pub fn record_of(&self, row: usize) -> Option<usize> {
        let after = self.records.partition_point(|r| r.rows.start < row);
        let record = after.checked_sub(1)?;
        self.records[record]
            .rows
            .contains(&(row - 1))
            .then_some(record)
    }

    pub fn node(&self, id: usize) -> Option<&Node> {
        match id.checked_sub(WORKERS) {
            Some(n) => self.workers.get(n).map(|w| &w.node),
            None => self.rows.get(id.checked_sub(1)?),
        }
    }

    /// Says that a row changed without a new one below it.
    pub fn touch(&mut self, id: usize) {
        self.tick += 1;
        self.touched.push((self.tick, id));
    }

    /// The rows that changed so since a tick.
    pub fn touched(&self, since: usize) -> impl Iterator<Item = usize> {
        let old = self.touched.partition_point(|(tick, _)| *tick <= since);
        self.touched[old..].iter().map(|(_, id)| *id)
    }

    /// The workers that are new or changed since a tick.
    pub fn workers(&self, since: usize) -> impl Iterator<Item = &Node> {
        (self.workers.iter().filter(move |w| w.tick > since)).map(|w| &w.node)
    }

    fn hire(&mut self, call: usize, mut node: Node) {
        self.tick += 1;
        self.rows[call - 1].children += 1;
        node.id = WORKERS + self.workers.len();
        node.parent = Some(call);
        node.at = self.rows[call - 1].at;
        self.workers.push(Worker {
            node,
            finished: false,
            len: 0,
            tick: self.tick,
        });
    }

    /// Lists a worker below its call, and answers whether there was room for it.
    pub fn agent(&mut self, call: usize, id: &str, agent_type: Option<&str>) -> bool {
        let known = (call, id.to_owned());
        if !valid_id(id) || self.agents.contains(&known) {
            return true;
        }
        if self.workers.len() >= WORKERS_MAX {
            self.more(call);
            return false;
        }
        self.agents.insert(known);
        let mut node = Node::new(Kind::Agent, agent_type.unwrap_or("Agent"), id);
        node.agent = Some(id.to_owned());
        node.key = format!("{}/{id}", self.rows[call - 1].key);
        self.hire(call, node);
        true
    }

    /// Says that a call has more workers than are listed. Of all that come after the last
    /// one with room, only the first call says it.
    fn more(&mut self, call: usize) {
        if self.workers.len() <= WORKERS_MAX && self.agents.insert((call, String::new())) {
            let text = "Too many workers to list them all";
            let mut node = Node::new(Kind::Gap, "History gap", text);
            node.key = format!("{}/more", self.rows[call - 1].key);
            self.hire(call, node);
        }
    }

    /// Names the workers and looks at what they do.
    fn look(&mut self, sources: &Sources, session: &ObservedSession) {
        for (call, id) in std::mem::take(&mut self.thread.sought) {
            match sources.worker(session, &id) {
                Ok(_) => {
                    self.agent(call, &id, None);
                }
                Err(_) => self.thread.sought.push((call, id)),
            }
        }
        let spare = self.thread.sought.len().saturating_sub(SOUGHT_MAX);
        self.thread.sought.drain(..spare);
        let mut returned = HashMap::new();
        let mut started = HashMap::<_, usize>::new();
        for w in &self.workers {
            *started.entry(w.node.parent).or_default() += 1;
        }
        for w in &mut self.workers {
            let Some(id) = w.node.agent.clone() else {
                continue;
            };
            let Ok((file, meta)) = sources.worker(session, &id) else {
                continue;
            };
            let Ok((len, modified)) = extent(&file) else {
                continue;
            };
            let mut node = w.node.clone();
            if w.len == 0 {
                let call = &self.rows[node.parent.unwrap_or(1) - 1];
                let name = (meta.name)
                    .or_else(|| {
                        // A call of omp's can start several, and then names none of them.
                        let own = match &*call.label {
                            "Agent" | "Task" => true,
                            "task" => started[&node.parent] == 1,
                            _ => false,
                        };
                        own.then(|| call.summary.clone())
                    })
                    .or_else(|| title(&session.harness, &id, &file));
                node.summary = name.unwrap_or_else(|| id.clone());
                if let Some(kind) = meta.agent_type {
                    node.label = kind;
                }
            }
            let fresh = len != w.len || state(false, modified).is_some();
            if let Some(run) = meta.run {
                if !w.finished && fresh {
                    let done = returned.entry(run);
                    let done = done.or_insert_with_key(|run| sources.returned(session, run));
                    w.finished = done.contains(&id);
                }
            } else if len != w.len {
                w.finished = false;
            }
            if len != w.len
                && let Ok(end) = part(&file, len, END_BYTES, true)
            {
                let cwd = self.cwd.as_deref().unwrap_or_default();
                let last = latest(&end);
                w.finished |= last.as_ref().is_some_and(|(_, stopped)| *stopped);
                node.doing = last.map(|(doing, _)| Doing {
                    summary: near(&doing.summary, cwd),
                    ..doing
                });
            }
            w.len = len;
            let finished = w.finished || meta.finished;
            node.state = state(finished, modified);
            node.took = (node.at.filter(|_| finished)).and_then(|at| modified.checked_sub(at));
            if node != w.node {
                self.tick += 1;
                w.tick = self.tick;
                w.node = node;
            }
        }
    }

    /// What this agent did last.
    pub fn doing(&self) -> Option<Doing> {
        let last = |n: &&Node| matches!(n.kind, Kind::Tool | Kind::Message | Kind::Error);
        self.rows.iter().rev().find(last).map(|n| Doing {
            label: n.label.clone(),
            does: n.does,
            summary: n.summary.clone(),
            at: n.at,
            done: n.kind != Kind::Tool || n.state.is_some(),
        })
    }

    fn spawn(&mut self, call: usize, row: &Value) {
        let result = &row["toolUseResult"];
        if self.rows[call - 1].does != Some("helper") {
            return;
        }
        match self.rows[call - 1].label.as_str() {
            "Agent" | "Task" => {
                if let Some(id) = key(&result["agentId"]) {
                    self.agent(call, id, None);
                }
            }
            "Workflow" => {
                if let Some(run) = key(&result["runId"])
                    && valid_id(run)
                {
                    self.workflows.insert((call, run.to_owned()));
                }
            }
            "task" => {
                // A task in the background answers at once, with its workers as progress.
                let details = &row["message"]["details"];
                for list in ["results", "progress"] {
                    for worker in details[list].as_array().into_iter().flatten().take(256) {
                        if let Some(id) = key(&worker["id"]) {
                            self.agent(call, id, key(&worker["agent"]));
                        }
                    }
                }
            }
            _ => {}
        }
    }

    /// Counts a row where its prompt is.
    pub fn count(&mut self, id: usize, part: &Block) {
        if part.sealed {
            self.sealed[usize::from(part.note == Some("compaction"))] = true;
        }
        let row = &self.rows[id - 1];
        let (at, does, parent) = (row.at, row.does, row.parent);
        let call = parent.filter(|p| self.rows[p - 1].kind == Kind::Tool);
        let Some(turn) = call.map_or(parent, |p| self.rows[p - 1].parent) else {
            return;
        };
        let mut new = 0;
        if let Some(call) = call
            && part.kind == Kind::Result
            && !part.error
            && !part.stopped
            && self.rows[call - 1].does == Some("edit")
        {
            let files = match part.files.is_empty() {
                true => &self.rows[call - 1].files,
                false => &part.files,
            };
            for file in files {
                new += usize::from(self.changed.insert((turn, file.clone())));
            }
        }
        let Some(did) = self.rows[turn - 1].did.as_deref_mut() else {
            return;
        };
        did.seen = at.or(did.seen);
        did.failed += usize::from(part.error);
        did.files += new;
        match part.kind {
            Kind::Tool => {
                did.calls += 1;
                *did.of(does) += 1;
                did.answer = None;
            }
            Kind::Message => {
                did.answer = Some(Said {
                    id,
                    text: excerpt(part.text.trim(), ANSWER_MAX),
                });
            }
            _ => {}
        }
        // What others say to it does not set it to work; what it does itself shows that it is.
        // The result of a call that was stopped can come after the interruption.
        let works = matches!(part.kind, Kind::Tool | Kind::Message | Kind::Thought);
        if works || part.kind == Kind::Result && !part.stopped {
            did.ended = None;
        } else if matches!(part.note, Some("interruption" | "command")) {
            did.ended = did.ended.or(at);
        }
    }

    /// Ends the work on a prompt. No row may say so, so its count comes anew by itself.
    pub fn end(&mut self, turn: Option<usize>, at: Option<u64>) {
        let did = turn.and_then(|t| self.rows[t - 1].did.as_deref_mut());
        if let Some(did) = did.filter(|d| d.ended.is_none()) {
            did.ended = at.or(did.seen);
            self.tick += 1;
            did.tick = self.tick;
        }
    }

    /// Gives a compaction without a summary its row, once it is clear that none follows.
    fn settle(&mut self) {
        let Some(boundary) = self.boundary.take() else {
            return;
        };
        let id = self.push(boundary.node, boundary.location);
        if let Some(record) = boundary.record {
            self.records[record].rows.end = id;
            for later in &mut self.records[record + 1..] {
                later.rows = id..id;
            }
        }
    }

    fn gap(&mut self, text: &str, parent: Option<usize>, key: String) {
        let mut node = Node::new(Kind::Gap, "History gap", text);
        node.parent = parent;
        node.key = key;
        self.push(node, Location::default());
    }

    fn skip(&mut self, text: &str) {
        self.settle();
        self.gap(text, self.last.turn, format!("@{}", self.end));
        self.skipped = true;
    }

    fn record(&mut self, row: &Value, mut loc: Location) {
        if row["payload"].is_object() {
            return self.codex(row, loc);
        }
        let native = key(&row["uuid"]).or_else(|| key(&row["id"]));
        let own = native.map_or_else(|| format!("@{}", loc.start), str::to_owned);
        // A compaction starts a new chain. It continues the record above it; its
        // logicalParentUuid is either that one or one that was never stored.
        let parent = (row.get("parentUuid"))
            .filter(|_| row["subtype"] != "compact_boundary")
            .or_else(|| row.get("parentId"));
        let what = What::of(row);
        let mut parts: Vec<(usize, Block)> = blocks(row).into_iter().enumerate().collect();
        for (_, thought) in parts.iter().filter(|(_, p)| p.kind == Kind::Thought) {
            self.thought[usize::from(thought.silent())] = true;
        }
        parts.retain(|(_, p)| !p.silent());
        if !parts.is_empty() {
            let continued = match parent {
                None => self.last.record,
                Some(p) => key(p).and_then(|k| self.links.get(k)?.record),
            };
            match &self.boundary {
                Some(boundary) if what == What::Summary && continued >= boundary.record => {
                    parts[0].1.tokens = boundary.node.tokens;
                    self.boundary = None;
                }
                _ => self.settle(),
            }
        }
        let round = (row["message"]["role"] == "assistant")
            .then(|| key(&row["message"]["id"]).unwrap_or(&own));
        if self.cwd.is_none() {
            self.cwd = row["cwd"].as_str().map(str::to_owned);
        }
        let mut branch = None;
        let mut broken = false;
        let mut link = match parent {
            None => self.last,
            Some(Value::Null) => Link::default(),
            Some(p) => match key(p).and_then(|k| self.links.get_mut(k)) {
                Some(previous) => {
                    if !parts.is_empty() {
                        if previous.continued && parts[0].1.kind != Kind::Result {
                            branch = previous.point;
                        }
                        previous.continued = true;
                    }
                    *previous
                }
                None if self.skipped => {
                    self.skipped = false;
                    broken = true;
                    self.last
                }
                None => {
                    broken = true;
                    if !parts.is_empty() {
                        self.gap("Missing parent record", None, format!("{own}.gap"));
                    }
                    Link::default()
                }
            },
        };
        link.continued = false;
        let first = self.rows.len();
        for (i, mut part) in parts {
            let task = part.label == PARENT_TASK;
            if task && std::mem::replace(&mut self.tasked, true) {
                part.label = "Context";
                part.note = Some("context");
            }
            loc.block = i;
            let cwd = self.cwd.as_deref().unwrap_or_default();
            part.files.iter_mut().for_each(|f| *f = near(f, cwd));
            if let (Some(says), Some(does)) = (&part.headline, part.does) {
                part.headline = Some(local(says, does, cwd));
            }
            let mut node = Node::of(&part);
            node.at = time(row);
            node.key = format!("{own}.{i}");
            node.branch = branch.take();
            node.error = part.error;
            node.errors = usize::from(node.error);
            let mut call = None;
            // A worker's task heads its transcript as an owner's prompt heads a turn.
            let heading = part.kind == Kind::Turn || part.label == PARENT_TASK;
            match part.kind {
                _ if heading => {}
                Kind::Result => {
                    call = part.call.and_then(|id| self.calls.get(id)).copied();
                    if let Some(tool) = call.map(|id| &mut self.rows[id - 1]) {
                        tool.state = Some(match part.error {
                            true => "failed",
                            false if part.stopped => "stopped",
                            false => "done",
                        });
                        tool.size += node.size;
                        match tool.state {
                            // What the result says was changed counts for more than the call.
                            Some("done") => {
                                tool.lines = part.lines.or(tool.lines);
                                if !node.files.is_empty() {
                                    tool.files = std::mem::take(&mut node.files);
                                }
                            }
                            _ => tool.lines = None,
                        }
                        node.lines = None;
                        tool.took = node.at.zip(tool.at).and_then(|(b, a)| b.checked_sub(a));
                    }
                    self.spent.extend(part.call.map(Box::from));
                    node.parent = call.or(link.turn);
                    if call.is_none() {
                        node.label.push_str(" (call unavailable)");
                    }
                }
                Kind::Tool => {
                    node.parent = link.turn;
                    node.edit = part.does == Some("edit");
                    node.open = usize::from(matches!(part.label, "AskUserQuestion" | "ask"));
                }
                _ => node.parent = link.turn,
            }
            if let Some(round) = round.filter(|_| part.kind != Kind::Note) {
                if *self.step.0 != *round {
                    self.step = (round.into(), self.rows.len() + 1);
                }
                node.step = Some(self.step.1);
            }
            if what == What::Boundary {
                self.boundary = Some(Boundary {
                    node,
                    location: loc,
                    record: native.map(|_| self.records.len()),
                });
                continue;
            }
            if heading {
                self.end(self.prompt, None);
                node.did = Some(Box::new(Did {
                    seen: node.at,
                    ..Did::default()
                }));
            }
            let id = self.push(node, loc);
            if heading {
                link.turn = Some(id);
                self.prompt = Some(id);
            }
            self.count(id, &part);
            link.point = Some(id);
            if part.kind == Kind::Tool
                && let Some(cid) = part.call
            {
                self.calls.insert(cid.into(), id);
                if matches!(part.label, "Agent" | "Task") {
                    self.spawning.insert(cid.into(), id);
                }
            }
            if let Some(call) = call {
                self.spawn(call, row);
            }
        }
        if let Some(id) = native {
            self.records.push(Record {
                before: link.record,
                broken,
                what,
                start: loc.start,
                len: loc.len,
                rows: first..self.rows.len(),
            });
            link.record = Some(self.records.len() - 1);
            self.links.insert(id.into(), link);
        }
        if ends(row) {
            self.end(link.turn, time(row));
        }
        self.last = link;
    }

    // Verify the join on growth too: a truncate followed by a longer rewrite
    // between polls can otherwise leave valid-looking offsets into unrelated text.
    fn checkpoint(file: &File, end: u64) -> io::Result<Vec<u8>> {
        let mut bytes = vec![0; end.min(128) as usize];
        file.read_exact_at(&mut bytes, end.saturating_sub(128))?;
        Ok(bytes)
    }

    pub fn update(
        &mut self,
        file: &mut File,
        sources: &Sources,
        session: &ObservedSession,
    ) -> io::Result<()> {
        let meta = file.metadata()?;
        let identity = (meta.dev(), meta.ino());
        let length = meta.len();
        let modified = meta.modified().ok();
        if self.identity != identity
            || length < self.length
            || (length == self.length && modified != self.modified)
            || (length > self.length
                && Self::checkpoint(file, self.end + self.passed)? != self.checkpoint)
        {
            *self = Self {
                generation: format!(
                    "{:x}",
                    SystemTime::now()
                        .duration_since(SystemTime::UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_nanos()
                ),
                identity,
                ..Self::default()
            };
        }
        if length > self.length {
            let mut passed = std::mem::take(&mut self.passed);
            let from = self.end + passed;
            file.seek(SeekFrom::Start(from))?;
            let mut input = BufReader::with_capacity(64 << 10, (&*file).take(length - from));
            let mut buf = Vec::new();
            loop {
                if self.rows.len() >= ROWS_MAX {
                    if self.rows.last().is_none_or(|n| n.kind != Kind::Gap) {
                        self.skip("Too many records to show them all");
                    }
                    self.end = length;
                    break;
                }
                let n = match std::mem::take(&mut passed) {
                    0 => record(&mut input, &mut buf)?,
                    passed => passed as usize + input.skip_until(b'\n')?,
                };
                // Do not commit even an oversize record before its newline.
                if n <= RECORD_MAX && !buf.ends_with(b"\n") {
                    break;
                }
                if n > RECORD_MAX && self.end + n as u64 == length {
                    let mut last = [0];
                    file.read_exact_at(&mut last, length - 1)?;
                    if last[0] != b'\n' {
                        self.passed = n as u64;
                        break;
                    }
                }
                if n > RECORD_MAX {
                    self.skip("Record exceeds 16 MiB");
                } else if self.brief(&buf) {
                    // That was all of it.
                } else if let Ok(row) = serde_json::from_slice(&buf) {
                    self.record(
                        &row,
                        Location {
                            start: self.end,
                            len: n,
                            block: 0,
                        },
                    );
                } else {
                    self.skip("Invalid transcript record");
                }
                self.end += n as u64;
            }
            self.checkpoint = Self::checkpoint(file, self.end + self.passed)?;
            self.length = length;
        }
        self.modified = modified;
        // Workers appear without an append to this transcript.
        let mut runs = HashMap::new();
        for (call, run) in self.workflows.clone() {
            let ids = runs.entry(run);
            let (ids, all) = ids.or_insert_with_key(|run| sources.workers(session, Some(run)));
            let room = ids.iter().all(|id| self.agent(call, id, None));
            if room && !*all {
                self.more(call);
            }
        }
        if !self.spawning.is_empty() {
            let known = |s: &Self, id: &str| {
                (s.workers.iter()).any(|w| w.node.agent.as_deref() == Some(id))
            };
            for id in sources.workers(session, None).0 {
                if !known(self, &id)
                    && let Ok((_, meta)) = sources.worker(session, &id)
                    && let Some(&call) = meta.call.and_then(|c| self.spawning.get(&*c))
                {
                    self.agent(call, &id, None);
                }
            }
        }
        for call in self.spent.drain(..) {
            self.spawning.remove(&call);
        }
        self.look(sources, session);
        Ok(())
    }

    pub fn stored(file: &File, loc: Location) -> io::Result<Value> {
        let mut buf = vec![0; loc.len];
        file.read_exact_at(&mut buf, loc.start)?;
        Ok(serde_json::from_slice(&buf)?)
    }

    /// Where the record of a row is, if it has one.
    pub fn location(&self, id: usize) -> Option<Location> {
        let loc = self.locations.get(id - 1).copied();
        loc.filter(|loc| loc.len > 0)
    }

    /// Every word of a row: of a call with its results.
    pub fn entry(&self, file: Option<&File>, id: usize) -> io::Result<Entry> {
        let read = |id: usize| {
            let loc = self.locations[id - 1];
            if loc.len == 0 {
                return Ok(Entry {
                    text: Some(self.rows[id - 1].summary.clone()),
                    ..Entry::default()
                });
            }
            let changed = || io::Error::other("record changed");
            let file = file.ok_or(io::ErrorKind::NotFound)?;
            entry::of(&Self::stored(file, loc)?, loc.block).ok_or_else(changed)
        };
        let mut entry = read(id)?;
        if self.rows[id - 1].kind == Kind::Tool {
            // Codex can have told later what the call did.
            entry.does = self.rows[id - 1].does;
            let results = self.rows[id..].iter();
            for n in results.filter(|n| n.kind == Kind::Result && n.parent == Some(id)) {
                if (entry.output.as_ref()).is_some_and(|o| o.text.len() > RECORD_MAX) {
                    entry.join(Entry::said("…"));
                    break;
                }
                entry.join(read(n.id)?);
            }
        }
        entry.localize(self.cwd.as_deref().unwrap_or_default());
        Ok(entry)
    }

    pub fn body(&self, file: &File, id: usize) -> io::Result<String> {
        let loc = self.locations.get(id - 1).copied().unwrap_or_default();
        if loc.len == 0 {
            return Ok(self.node(id).map(|n| n.summary.clone()).unwrap_or_default());
        }
        let row = Self::stored(file, loc)?;
        blocks(&row)
            .into_iter()
            .nth(loc.block)
            .map(|p| p.text.into_owned())
            .ok_or_else(|| io::Error::other("record changed"))
    }

    /// A window of the records behind a row, byte for byte: its own, then its results'.
    /// Also whether more follows.
    pub fn raw(
        &self,
        file: &File,
        id: usize,
        from: u64,
        max: usize,
    ) -> io::Result<(Vec<u8>, bool)> {
        let results = (self.rows[id - 1..].iter())
            .filter(|n| n.id == id || n.kind == Kind::Result && n.parent == Some(id));
        let mut lines: Vec<(u64, u64)> = results
            .map(|n| self.locations[n.id - 1])
            .filter(|loc| loc.len > 0)
            .map(|loc| (loc.start, loc.len as u64))
            .collect();
        lines.dedup();
        let (mut skip, mut out) = (from, Vec::new());
        for (start, len) in lines {
            if skip >= len {
                skip -= len;
                continue;
            }
            let room = (max - out.len()) as u64;
            if room == 0 {
                return Ok((out, true));
            }
            let mut bytes = vec![0; (len - skip).min(room) as usize];
            file.read_exact_at(&mut bytes, start + skip)?;
            out.extend(bytes);
            if len - skip > room {
                return Ok((out, true));
            }
            skip = 0;
        }
        Ok((out, false))
    }
}

impl Did {
    /// The count of the calls that do this.
    pub(super) fn of(&mut self, does: Option<&str>) -> &mut usize {
        match does {
            Some("run") => &mut self.runs,
            Some("read") => &mut self.reads,
            Some("edit") => &mut self.edits,
            Some("search") => &mut self.searches,
            Some("web") => &mut self.webs,
            Some("message") => &mut self.messages,
            Some("helper") => &mut self.helpers,
            _ => &mut self.others,
        }
    }
}

/// Reads the next record of a transcript, and gives its length with its end of line, if it
/// has one. Of a record over the limit only the start is kept.
pub(super) fn record(input: &mut impl BufRead, buf: &mut Vec<u8>) -> io::Result<usize> {
    buf.clear();
    let mut start = (&mut *input).take(RECORD_MAX as u64 + 1);
    let n = start.read_until(b'\n', buf)?;
    if n <= RECORD_MAX || buf.ends_with(b"\n") {
        return Ok(n);
    }
    Ok(n + input.skip_until(b'\n')?)
}

/// What a worker without a description is called: how its task starts. An omp worker's id
/// is a name that its parent gave it, and stands before that.
pub(super) fn title(harness: &str, id: &str, file: &File) -> Option<String> {
    let (len, _) = extent(file).ok()?;
    let start = task(&part(file, len, END_BYTES, false).ok()?)?;
    Some(match harness {
        "omp" => format!("{id}: {start}"),
        _ => start,
    })
}

/// A transcript's length, and when it was last written.
pub(super) fn extent(file: &File) -> io::Result<(u64, u64)> {
    let meta = file.metadata()?;
    let since = meta.modified()?.duration_since(SystemTime::UNIX_EPOCH);
    let modified = since.unwrap_or_default().as_millis() as u64;
    Ok((meta.len(), modified))
}

/// Nothing tells when a worker was killed: after an hour without a word, say nothing.
pub(super) fn state(finished: bool, modified: u64) -> Option<&'static str> {
    match finished {
        true => Some("done"),
        false => (now_ms().saturating_sub(modified) < QUIET_MS).then_some("running"),
    }
}

impl Node {
    fn new(kind: Kind, label: &str, text: &str) -> Self {
        let summary = excerpt(text, SUMMARY_MAX);
        let body = text.len() != summary.len() || summary.contains(['\n', '\r']);
        let error = kind == Kind::Error;
        Self {
            id: 0,
            key: String::new(),
            parent: None,
            step: None,
            kind,
            does: None,
            label: excerpt(label, 80),
            summary: if body {
                summary.replace(['\n', '\r'], " ")
            } else {
                summary
            },
            text: None,
            body,
            children: 0,
            errors: usize::from(error),
            open: 0,
            question: kind == Kind::Turn,
            edit: false,
            error,
            at: None,
            took: None,
            state: None,
            note: None,
            files: Vec::new(),
            lines: None,
            tokens: None,
            size: 0,
            did: None,
            doing: None,
            branch: None,
            agent: None,
            observed: None,
        }
    }

    pub(super) fn of(part: &Block) -> Self {
        let says = part.headline.as_deref().unwrap_or(&part.text).trim();
        let mut node = Self::new(part.kind, part.label, says);
        if matches!(part.kind, Kind::Turn | Kind::Message) || part.label == PARENT_TASK {
            node.text = Some(excerpt(says, TEXT_MAX)).filter(|t| *t != node.summary);
        }
        node.body |= says != part.text;
        node.does = part.does;
        node.note = part.note;
        node.files = part.files.iter().take(FILES_SHOWN).cloned().collect();
        node.lines = part.lines;
        node.tokens = part.tokens;
        node.size = part.text.chars().count();
        node
    }
}
