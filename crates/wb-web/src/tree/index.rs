//! Source order is stable. A turn is a heading, not a chain of increasingly
//! indented replies. The native predecessor graph identifies alternative paths;
//! call IDs, never adjacency, supply the tool/result and spawn edges.
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::os::unix::fs::{FileExt, MetadataExt};
use std::time::SystemTime;

use serde_json::Value;

use super::files::{Sources, valid_id};
use super::record::{blocks, key};
use super::{Kind, Node};
use crate::observed::{ObsKind, ObservedSession, excerpt};

const RECORD_MAX: usize = 1 << 20;
const SUMMARY_MAX: usize = 192;

#[derive(Clone, Copy, Default)]
struct Link {
    turn: Option<usize>,
    point: Option<usize>,
    continued: bool,
}

#[derive(Clone, Copy, Default)]
struct Location {
    start: u64,
    len: usize,
    block: usize,
}

#[derive(Default)]
pub(super) struct Index {
    pub rows: Vec<Node>,
    locations: Vec<Location>,
    links: HashMap<Box<str>, Link>,
    calls: HashMap<Box<str>, usize>,
    agents: HashSet<(usize, String)>,
    workflows: Vec<(usize, String)>,
    last: Link,
    pub generation: String,
    identity: (u64, u64),
    modified: Option<SystemTime>,
    length: u64,
    pub end: u64,
    checkpoint: Vec<u8>,
}

impl Index {
    pub fn tail(s: &ObservedSession) -> Self {
        let mut index = Self {
            generation: format!("tail-{}-{}", s.started_at, s.counts.events),
            ..Self::default()
        };
        let mut turn = None;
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
            node.body = false;
            let id = index.push(node, Location::default());
            if kind == Kind::Turn {
                turn = Some(id);
            }
        }
        index
    }

    fn push(&mut self, mut node: Node, location: Location) -> usize {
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

    fn agent(&mut self, call: usize, id: &str) {
        if valid_id(id) && self.agents.insert((call, id.to_owned())) {
            let mut node = Node::new(Kind::Agent, "Agent", id);
            node.agent = Some(id.to_owned());
            node.parent = Some(call);
            self.push(node, Location::default());
        }
    }

    fn spawn(&mut self, call: usize, row: &Value) {
        let result = &row["toolUseResult"];
        match self.rows[call - 1].label.as_str() {
            "Agent" | "Task" => {
                if let Some(id) = key(&result["agentId"]) {
                    self.agent(call, id);
                }
            }
            "Workflow" => {
                if let Some(run) = key(&result["runId"])
                    && valid_id(run)
                {
                    self.workflows.push((call, run.to_owned()));
                }
            }
            "task" => {
                if let Some(results) = row["message"]["details"]["results"].as_array() {
                    for result in results.iter().take(256) {
                        if let Some(id) = key(&result["id"]) {
                            self.agent(call, id);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    fn gap(&mut self, text: &str) -> usize {
        self.push(
            Node::new(Kind::Gap, "History gap", text),
            Location::default(),
        )
    }

    fn record(&mut self, row: &Value, mut loc: Location) {
        let native = key(&row["uuid"]).or_else(|| key(&row["id"]));
        let parent = row.get("parentUuid").or_else(|| row.get("parentId"));
        let parts = blocks(row);
        let mut branch = None;
        let mut link = match parent {
            None => self.last,
            Some(Value::Null) => Link::default(),
            Some(p) => match key(p).and_then(|k| self.links.get_mut(k)) {
                Some(previous) => {
                    if !parts.is_empty() {
                        if previous.continued && parts[0].kind != Kind::Result {
                            branch = previous.point;
                        }
                        previous.continued = true;
                    }
                    *previous
                }
                None => {
                    if !parts.is_empty() {
                        self.gap("Missing parent record");
                    }
                    Link::default()
                }
            },
        };
        link.continued = false;
        for (i, part) in parts.into_iter().enumerate() {
            loc.block = i;
            let mut node = Node::new(part.kind, part.label, &part.text);
            node.branch = branch.take();
            node.error = part.error;
            node.errors = usize::from(node.error);
            let mut call = None;
            match part.kind {
                Kind::Turn => {}
                Kind::Result => {
                    call = part.call.and_then(|id| self.calls.get(id)).copied();
                    node.parent = call.or(link.turn);
                    if call.is_none() {
                        node.label.push_str(" (call unavailable)");
                    }
                }
                Kind::Tool => {
                    node.parent = link.turn;
                    node.edit = matches!(
                        part.label,
                        "Write"
                            | "Edit"
                            | "MultiEdit"
                            | "NotebookEdit"
                            | "write"
                            | "edit"
                            | "apply_patch"
                    );
                    node.open = usize::from(matches!(part.label, "AskUserQuestion" | "ask"));
                }
                _ => node.parent = link.turn,
            }
            let id = self.push(node, loc);
            if part.kind == Kind::Turn {
                link.turn = Some(id);
            }
            link.point = Some(id);
            if part.kind == Kind::Tool
                && let Some(cid) = part.call
            {
                self.calls.insert(cid.into(), id);
            }
            if let Some(call) = call {
                self.spawn(call, row);
            }
        }
        if let Some(id) = native {
            self.links.insert(id.into(), link);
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
            || (length > self.length && Self::checkpoint(file, self.end)? != self.checkpoint)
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
            file.seek(SeekFrom::Start(self.end))?;
            let mut input = BufReader::with_capacity(64 << 10, (&*file).take(length - self.end));
            let mut buf = Vec::new();
            loop {
                buf.clear();
                let mut n = (&mut input)
                    .take(RECORD_MAX as u64 + 1)
                    .read_until(b'\n', &mut buf)?;
                if !buf.ends_with(b"\n") {
                    if n <= RECORD_MAX {
                        break;
                    }
                    // Discard the rest without extending the buffer. Do not
                    // commit even an oversize record before its newline.
                    let rest = input.skip_until(b'\n')?;
                    n += rest;
                    if self.end + n as u64 == length {
                        let mut last = [0];
                        file.read_exact_at(&mut last, length - 1)?;
                        if last[0] != b'\n' {
                            break;
                        }
                    }
                }
                if n > RECORD_MAX {
                    self.gap("Record exceeds 1 MiB");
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
                    self.gap("Invalid transcript record");
                }
                self.end += n as u64;
            }
            self.checkpoint = Self::checkpoint(file, self.end)?;
            self.length = length;
        }
        self.modified = modified;
        // A workflow may add workers without appending to the root transcript.
        for i in 0..self.workflows.len() {
            let (call, run) = &self.workflows[i];
            let call = *call;
            for id in sources.workflow_agents(session, run) {
                self.agent(call, &id);
            }
        }
        Ok(())
    }

    pub fn body(&self, file: &File, id: usize) -> io::Result<String> {
        let loc = self.locations[id - 1];
        if loc.len == 0 {
            return Ok(self.rows[id - 1].summary.clone());
        }
        let mut buf = vec![0; loc.len];
        file.read_exact_at(&mut buf, loc.start)?;
        let row: Value = serde_json::from_slice(&buf)?;
        blocks(&row)
            .into_iter()
            .nth(loc.block)
            .map(|p| p.text.into_owned())
            .ok_or_else(|| io::Error::other("record changed"))
    }
}

impl Node {
    fn new(kind: Kind, label: &str, text: &str) -> Self {
        let summary = excerpt(text, SUMMARY_MAX);
        let body = text.len() != summary.len() || summary.contains(['\n', '\r']);
        let error = kind == Kind::Error;
        Self {
            id: 0,
            parent: None,
            kind,
            label: excerpt(label, 80),
            summary: if body {
                summary.replace(['\n', '\r'], " ")
            } else {
                summary
            },
            body,
            children: 0,
            errors: usize::from(error),
            open: 0,
            question: kind == Kind::Turn,
            edit: false,
            error,
            branch: None,
            agent: None,
            observed: None,
        }
    }
}
