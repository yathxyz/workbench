//! Every word of one entry, in fields that are the same for every harness.
use serde::Serialize;
use serde_json::Value;

use super::Kind;
use super::codex;
use super::record::{
    Block, PURPOSE, REFUSED, blocks, near, placed, purpose, selected, typed, unwrapped,
};

/// The longest text of an answer. The rest is asked for by the name of its field.
const TEXT_BYTES: usize = 64 << 10;
/// Beyond this many pairs of lines in one call an edit is shown as everything removed and added.
const PAIRS_MAX: usize = 4_000_000;

/// What an entry says. A call and each of its results fill in their own part, and
/// [`Entry::join`] makes one of them.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub(super) struct Entry {
    /// Of anything but a call; of a message to an agent what it says.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub does: Option<&'static str>,
    /// The tool's own plain name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub purpose: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub directory: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// The first and the last line of a read.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recipient: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task: Option<String>,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub agent_type: Option<String>,
    /// The fields of a call that no other field of the entry stands for, by name.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<(String, String)>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub changes: Vec<Change>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<Output>,
}

/// What an edit did to one file.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub(super) struct Change {
    pub path: String,
    pub how: How,
    /// The path before a move.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub was: Option<String>,
    /// Lines that begin with `+`, `-` or a blank. ` …` stands between two places in the file.
    pub diff: String,
    /// It shows more lines as changed than were.
    #[serde(skip)]
    pub rough: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum How {
    New,
    Changed,
    Deleted,
    Moved,
}

/// What a tool said, without the words that its harness put around it.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub(super) struct Output {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seconds: Option<f64>,
}

impl Entry {
    /// A result that says only this.
    pub fn said(text: &str) -> Self {
        Self {
            output: Some(Output {
                text: text.to_owned(),
                ..Output::default()
            }),
            ..Self::default()
        }
    }

    /// Adds what a result of the call says.
    pub fn join(&mut self, result: Self) {
        // A result says what was changed, the call only what was asked for.
        if !result.changes.is_empty() {
            self.changes = result.changes;
            self.args.retain(|(name, _)| !EDITS.contains(&&**name));
        }
        // Code can put a command together that no one could read from it.
        self.command = result.command.or(self.command.take());
        self.from = result.from.or(self.from);
        self.to = result.to.or(self.to);
        match (&mut self.output, result.output) {
            (Some(own), Some(more)) => {
                own.text.push('\n');
                own.text.push_str(&more.text);
                own.exit = more.exit.or(own.exit);
                own.seconds = more.seconds.or(own.seconds);
            }
            (own, more) => *own = more.or(own.take()),
        }
    }

    /// Gives the paths as they are from the session's directory.
    pub fn localize(&mut self, cwd: &str) {
        let changed = self
            .changes
            .iter_mut()
            .flat_map(|c| [Some(&mut c.path), c.was.as_mut()]);
        let own = [self.path.as_mut(), self.directory.as_mut()];
        for path in own.into_iter().chain(changed).flatten() {
            *path = near(path, cwd);
        }
        self.directory = self.directory.take().filter(|d| d != ".");
    }

    /// Everything in it that is made of words.
    pub fn texts(&self) -> impl Iterator<Item = &str> {
        let own = [
            &self.text,
            &self.tool,
            &self.purpose,
            &self.command,
            &self.directory,
            &self.path,
            &self.query,
            &self.url,
            &self.recipient,
            &self.task,
            &self.agent_type,
        ];
        let args = self.args.iter().flat_map(|(name, value)| [name, value]);
        let changes = self.changes.iter();
        let changes = changes.flat_map(|c| [Some(&c.path), c.was.as_ref(), Some(&c.diff)]);
        let output = self.output.iter().map(|o| &o.text);
        let own = own.into_iter().filter_map(Option::as_ref);
        let all = own.chain(args).chain(changes.flatten()).chain(output);
        all.map(String::as_str)
    }

    /// The answer, with each long text cut and `next` beside it.
    pub fn answer(&self) -> Value {
        let mut all = serde_json::to_value(self).unwrap_or_default();
        let cut = |text: &mut Value| {
            let (part, next) = page(text.as_str()?, 0)?;
            *text = part.into();
            next.map(Value::from)
        };
        for field in OWN {
            if let Some(next) = all.get_mut(field).and_then(cut) {
                all["next"] = next;
            }
        }
        if let Some(next) = all.pointer_mut("/output/text").and_then(cut) {
            all["output"]["next"] = next;
        }
        for change in all
            .get_mut("changes")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            if let Some(next) = change.get_mut("diff").and_then(cut) {
                change["next"] = next;
            }
        }
        for arg in all
            .get_mut("args")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            if let Some(next) = arg.get_mut(1).and_then(cut)
                && let Some(arg) = arg.as_array_mut()
            {
                arg.push(next);
            }
        }
        all
    }

    /// A part of one of its long texts: `text`, `command`, `task`, `query`, `output`,
    /// `changes.0` or `args.0`.
    pub fn field(&self, name: &str, from: usize) -> Option<(String, Option<usize>)> {
        let nth = |s: &str| s.parse::<usize>().ok();
        let text = match name.split_once('.') {
            Some(("changes", n)) => &self.changes.get(nth(n)?)?.diff,
            Some(("args", n)) => &self.args.get(nth(n)?)?.1,
            Some(_) => return None,
            None if name == "output" => &self.output.as_ref()?.text,
            None => {
                let own = [&self.text, &self.command, &self.task, &self.query];
                let at = OWN.iter().position(|f| *f == name)?;
                own[at].as_ref()?
            }
        };
        page(text, from)
    }
}

/// The long texts of an entry itself, of which it has one at most.
const OWN: [&str; 4] = ["text", "command", "task", "query"];

/// The part of a text from an offset, and where the next one starts.
fn page(text: &str, from: usize) -> Option<(String, Option<usize>)> {
    let rest = text.get(from..)?;
    let end = rest.floor_char_boundary(TEXT_BYTES.min(rest.len()));
    let next = (end < rest.len()).then_some(from + end);
    Some((rest[..end].to_owned(), next))
}

/// What one block of a record says, made only when it is asked for.
pub(super) type Later<'a> = Box<dyn FnOnce() -> Entry + 'a>;

/// What the block `nth` of a record says.
pub(super) fn of(row: &Value, nth: usize) -> Option<Entry> {
    each(row).into_iter().nth(nth).map(|entry| entry())
}

/// What each block of a record says.
pub(super) fn each(row: &Value) -> Vec<Later<'_>> {
    if row["payload"].is_object() {
        return codex::entries(row);
    }
    let says = move |block: Block| match block.kind {
        Kind::Tool => call(&block),
        Kind::Result => result(row, &block),
        _ => Entry {
            text: Some(words(row, &block)),
            ..Entry::default()
        },
    };
    let blocks = blocks(row).into_iter();
    let later = blocks.map(|block| Box::new(move || says(block)) as Later);
    later.collect()
}

fn owned(value: &Value) -> Option<String> {
    let text = value.as_str().filter(|s| !s.is_empty())?;
    Some(text.to_owned())
}

fn first(input: &Value, fields: &[&str]) -> Option<String> {
    fields.iter().find_map(|f| owned(&input[f]))
}

fn input(call: &Value) -> &Value {
    call.get("input").unwrap_or(&call["arguments"])
}

/// The input fields that `changes` stands for.
const EDITS: [&str; 9] = [
    "file_path",
    "notebook_path",
    "path",
    "content",
    "old_string",
    "new_string",
    "new_source",
    "edits",
    "input",
];

fn call(block: &Block) -> Entry {
    let input = input(block.source);
    let mut entry = Entry {
        does: block.does,
        tool: Some(block.label.to_owned()),
        purpose: purpose(block.source, input).map(str::to_owned),
        ..Entry::default()
    };
    let mut taken = Vec::new();
    let mut take = |fields: &[&'static str]| {
        let field = fields.iter().find(|f| owned(&input[f]).is_some())?;
        taken.push(*field);
        owned(&input[field])
    };
    match block.does {
        Some("other") => {}
        _ if input["command"].is_string() => {
            let command = take(&["command"]).unwrap_or_default();
            let command = unwrapped(&command);
            let (dir, rest) = placed(&command);
            entry.command = Some(rest.to_owned());
            entry.directory = dir.or_else(|| take(&["cwd"]));
        }
        Some("run") => entry.command = take(&["code"]),
        Some("read") => {
            entry.path = take(&["file_path", "notebook_path"]);
            entry.from = input["offset"].as_u64();
            let count = input["limit"].as_u64();
            entry.to = count.and_then(|n| last(entry.from.unwrap_or(1), n));
            if let Some(path) = take(&["path"]) {
                let (path, from, to) = selected(&path);
                entry.path = Some(path.to_owned());
                entry.from = from.or(entry.from);
                entry.to = to.or(entry.to);
            }
            taken.extend(["offset", "limit"].iter().filter(|f| input[f].is_u64()));
        }
        Some("search") => {
            entry.query = take(&["pattern", "query"]);
            entry.path = take(&["path"]);
            // omp gives a glob as the path.
            if entry.query.is_none() {
                entry.query = entry.path.take();
            }
        }
        Some("web") => {
            entry.url = take(&["url", "path"]);
            entry.query = take(&["query"]);
        }
        Some("message") => {
            let peer = |p: String| Some(p.split_once("://")?.1.to_owned());
            entry.recipient = take(&["to"]).or_else(|| take(&["path"]).and_then(peer));
            entry.text = take(&["message", "content"]);
        }
        Some("helper") => {
            entry.agent_type = take(&["subagent_type", "agent"]);
            entry.task = take(&["prompt", "task"]);
            if let Some(tasks) = input["tasks"].as_array() {
                // omp can start several, with something that all are told first.
                let each = tasks.iter().filter_map(|t| owned(&t["task"]));
                let all: Vec<_> = take(&["context"]).into_iter().chain(each).collect();
                entry.task = Some(all.join("\n\n"));
                let types: Vec<_> = tasks.iter().filter_map(|t| owned(&t["agent"])).collect();
                let same = types.first().filter(|a| types.iter().all(|b| b == *a));
                entry.agent_type = same.cloned().or(entry.agent_type);
                taken.push("tasks");
            }
        }
        Some("edit") => {
            entry.changes = intended(block.source);
            if !entry.changes.is_empty() {
                taken.extend(EDITS);
            }
        }
        _ => {}
    }
    let purpose = entry.purpose.as_deref();
    let rest = input.as_object().into_iter().flatten().filter(|(name, v)| {
        let name = name.as_str();
        !taken.contains(&name) && !(PURPOSE.contains(&name) && v.as_str() == purpose)
    });
    entry.args = rest
        .filter_map(|(name, v)| Some((name.clone(), given(v)?)))
        .collect();
    entry
}

/// The value of an input field as text, unless it is empty.
pub(super) fn given(value: &Value) -> Option<String> {
    let empty = match value {
        Value::Null => true,
        Value::String(s) => s.is_empty(),
        Value::Array(a) => a.is_empty(),
        Value::Object(o) => o.is_empty(),
        _ => false,
    };
    let text = || {
        value
            .as_str()
            .map_or_else(|| value.to_string(), str::to_owned)
    };
    (!empty).then(text)
}

fn result(row: &Value, block: &Block) -> Entry {
    let heard = heard(row, block);
    let changed = !block.error && !block.stopped;
    Entry {
        from: heard.as_ref().and_then(|h| h.from),
        to: heard.as_ref().and_then(|h| h.to),
        changes: if changed { made(row) } else { Vec::new() },
        output: heard.map(|h| Output {
            text: h.text.to_owned(),
            exit: h.exit,
            seconds: h.seconds,
        }),
        ..Entry::default()
    }
}

/// What a tool said, apart from what its harness says about it.
#[derive(Default)]
pub(super) struct Heard<'a> {
    pub text: &'a str,
    exit: Option<i64>,
    seconds: Option<f64>,
    from: Option<u64>,
    to: Option<u64>,
}

/// Nothing where all of a result is the harness's.
pub(super) fn heard<'a>(row: &'a Value, block: &'a Block) -> Option<Heard<'a>> {
    if block.stopped {
        return cut(&block.text).map(|text| Heard {
            text,
            ..Heard::default()
        });
    }
    // Claude Code tells of one call here, whatever the record holds.
    let told = alone(row).then_some(&row["toolUseResult"]);
    let told = told.unwrap_or(&Value::Null);
    let details = &row["message"]["details"];
    // Words for the agent about a helper that has only started.
    if told["status"] == "async_launched"
        || details["progress"].is_array() && block.text.starts_with("Spawned agent `")
    {
        return None;
    }
    let mut heard = Heard {
        text: &block.text,
        exit: details["exitCode"].as_i64(),
        seconds: details["wallTimeMs"].as_f64().map(|ms| ms / 1000.0),
        ..Heard::default()
    };
    // The file as it is, without the numbers of its lines.
    let file = [&told["file"], &details["displayContent"]];
    let file = (file.iter()).find_map(|f| {
        let text = f["content"].as_str().or(f["text"].as_str())?;
        Some((text, f["startLine"].as_u64()?))
    });
    if let Some((text, from)) = file.filter(|_| !block.error) {
        heard.text = text;
        heard.from = Some(from);
        heard.to = last(from, text.lines().count() as u64);
    } else if let Some(text) = told["content"][0]["text"]
        .as_str()
        .filter(|_| told["agentId"].is_string())
    {
        // Below it Claude Code tells the agent how to go on with the helper.
        heard.text = text;
        heard.seconds = told["totalDurationMs"].as_f64().map(|ms| ms / 1000.0);
    } else if !details.is_null() {
        heard.text = unnoticed(heard.text);
    } else if block.error {
        // Claude Code puts the exit status of a command above what it printed.
        if let Some(rest) = heard.text.strip_prefix("Exit code ")
            && let (exit, rest) = rest.split_once('\n').unwrap_or((rest, ""))
            && let Ok(exit) = exit.trim().parse()
        {
            heard.exit = Some(exit);
            heard.text = rest;
        }
        let inner = heard.text.strip_prefix("<tool_use_error>");
        let inner = inner.and_then(|t| t.trim_end().strip_suffix("</tool_use_error>"));
        heard.text = inner.unwrap_or(heard.text);
    }
    heard.text = heard.text.trim_end_matches('\n');
    Some(heard)
}

/// What is known of a call that was cut or refused: what it had printed, or what the owner
/// said to it. The rest is for the agent.
fn cut(text: &str) -> Option<&str> {
    let said = ["the user said:", "The user said:"];
    let said = said.iter().find_map(|s| Some(text.split_once(s)?.1.trim()));
    if said.is_some() && REFUSED.iter().any(|start| text.starts_with(start)) {
        return said;
    }
    let printed = text.trim_end().strip_suffix("[aborted]");
    let printed = printed.or_else(|| text.strip_prefix("[cancelled]"));
    printed.map(str::trim).filter(|t| !t.is_empty())
}

/// Whether a record has one result: only then it is clear which call its details tell of.
fn alone(row: &Value) -> bool {
    let parts = row["message"]["content"].as_array().into_iter().flatten();
    let results = parts.filter(|p| p["type"] == "tool_result");
    results.take(2).count() < 2
}

/// What a command of omp's printed, without the notices below it.
fn unnoticed(mut text: &str) -> &str {
    const NOTICES: [&str; 4] = ["[took ", "[exit code ", "(no output", "[timed out after "];
    loop {
        let rest = text.trim_end();
        let (above, last) = rest.rsplit_once('\n').unwrap_or(("", rest));
        let notice = NOTICES.iter().any(|n| last.starts_with(n)) && last.ends_with([']', ')']);
        if !notice {
            return text;
        }
        text = above.trim_end();
    }
}

/// The words of anything but a call.
fn words(row: &Value, block: &Block) -> String {
    match (block.kind, block.note) {
        // As he typed it, not how Claude Code stores a command.
        (Kind::Turn, _) => match typed(row).0 {
            text if text.starts_with(['/', '!']) => text,
            _ => block.text.clone().into_owned(),
        },
        (_, Some("command" | "task")) if block.headline.is_some() => {
            block.headline.clone().unwrap_or_default()
        }
        (_, Some("compaction")) => summary(&block.text).to_owned(),
        _ => block.text.clone().into_owned(),
    }
}

/// The summary of a compaction, without what the harness tells the model around it.
fn summary(text: &str) -> &str {
    let own = text
        .strip_prefix("This session is being continued from a previous conversation")
        .and_then(|t| Some(t.split_once("\n\n")?.1));
    let Some(own) = own else {
        // omp lists the files below it.
        let files = text.trim_end().strip_suffix("</files>");
        let above = files.and_then(|t| Some(t.rsplit_once("\n\n<files>")?.0));
        return above.unwrap_or(text);
    };
    let end = own.find("\n\nIf you need specific details from before compaction");
    let own = own[..end.unwrap_or(own.len())].trim();
    let own = (own.strip_prefix("<system-reminder>"))
        .and_then(|t| Some(t.split_once("</system-reminder>")?.1.trim_start()))
        .unwrap_or(own);
    own.strip_prefix("Summary:\n").unwrap_or(own)
}

/// The last of `count` lines.
pub(super) fn last(from: u64, count: u64) -> Option<u64> {
    from.checked_add(count)?.checked_sub(1)
}

/// How many lines the changes added and removed, where that is known.
pub(super) fn lines(changes: &[Change]) -> Option<[usize; 2]> {
    let known = !changes.is_empty() && !changes.iter().any(|c| c.rough);
    known.then(|| {
        let mut count = [0, 0];
        for line in changes.iter().flat_map(|c| c.diff.lines()) {
            count[0] += usize::from(line.starts_with('+'));
            count[1] += usize::from(line.starts_with('-'));
        }
        count
    })
}

/// All lines of a text with a sign before them.
pub(super) fn signed(sign: char, text: &str) -> String {
    let lines: Vec<String> = text.lines().map(|l| format!("{sign}{l}")).collect();
    lines.join("\n")
}

/// The change that makes `new` of `old`, line by line. `pairs` is how many pairs of lines
/// may still be compared; without enough of them it is `None`.
fn compared(old: &str, new: &str, pairs: &mut Option<usize>) -> String {
    let (a, b): (Vec<&str>, Vec<&str>) = (old.lines().collect(), new.lines().collect());
    let same = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let (left, right) = (&a[same..], &b[same..]);
    let end = (left.iter().rev().zip(right.iter().rev()))
        .take_while(|(x, y)| x == y)
        .count();
    let (left, right) = (&left[..left.len() - end], &right[..right.len() - end]);
    let mut out: Vec<String> = a[..same].iter().map(|l| format!(" {l}")).collect();
    let (n, m) = (left.len(), right.len());
    let left_over = pairs.and_then(|p| p.checked_sub(n * m));
    *pairs = left_over;
    // How many lines the rests from here have in common.
    let mut common = vec![
        0u32;
        if left_over.is_some() {
            (n + 1) * (m + 1)
        } else {
            0
        }
    ];
    if !common.is_empty() {
        for (i, x) in left.iter().enumerate().rev() {
            for (j, y) in right.iter().enumerate().rev() {
                let at = |i: usize, j: usize| i * (m + 1) + j;
                common[at(i, j)] = match x == y {
                    true => common[at(i + 1, j + 1)] + 1,
                    false => common[at(i + 1, j)].max(common[at(i, j + 1)]),
                };
            }
        }
    }
    let rest = |i: usize, j: usize| common.get(i * (m + 1) + j).copied().unwrap_or_default();
    let (mut i, mut j) = (0, 0);
    while i < n || j < m {
        if i < n && j < m && left[i] == right[j] {
            out.push(format!(" {}", left[i]));
            (i, j) = (i + 1, j + 1);
        } else if i < n && (j == m || rest(i + 1, j) >= rest(i, j + 1)) {
            out.push(format!("-{}", left[i]));
            i += 1;
        } else {
            out.push(format!("+{}", right[j]));
            j += 1;
        }
    }
    out.extend(a[a.len() - end..].iter().map(|l| format!(" {l}")));
    out.join("\n")
}

/// What an edit asks for, where its call has the old and the new text.
pub(super) fn intended(call: &Value) -> Vec<Change> {
    let input = input(call);
    let Some(path) = first(input, &["file_path", "notebook_path", "path"]) else {
        return Vec::new();
    };
    let mut pairs = Some(PAIRS_MAX);
    let mut replaced = |edit: &Value| {
        let new = edit["new_string"]
            .as_str()
            .or(edit["new_source"].as_str())?;
        Some(compared(
            edit["old_string"].as_str().unwrap_or_default(),
            new,
            &mut pairs,
        ))
    };
    let (how, diff) = match (input["content"].as_str(), input["edits"].as_array()) {
        (Some(content), _) => (How::New, signed('+', content)),
        (_, Some(edits)) => {
            let each: Vec<String> = edits.iter().filter_map(&mut replaced).collect();
            (How::Changed, each.join("\n …\n"))
        }
        _ => (How::Changed, replaced(input).unwrap_or_default()),
    };
    if diff.is_empty() && how == How::Changed {
        return Vec::new();
    }
    vec![Change {
        path,
        how,
        was: None,
        diff,
        rough: pairs.is_none(),
    }]
}

/// What a result says was changed.
pub(super) fn made(row: &Value) -> Vec<Change> {
    let result = &row["toolUseResult"];
    if alone(row)
        && let Some(path) = owned(&result["filePath"])
    {
        let hunks = result["structuredPatch"].as_array();
        let hunks = hunks.into_iter().flatten().map(|hunk| {
            let lines = hunk["lines"].as_array().into_iter().flatten();
            let lines = lines
                .filter_map(Value::as_str)
                .filter(|l| !l.starts_with('\\'));
            lines.collect::<Vec<_>>().join("\n")
        });
        let diff = hunks.collect::<Vec<_>>().join("\n …\n");
        let (how, diff) = match (&result["type"], result["content"].as_str()) {
            (t, Some(content)) if *t == "create" => (How::New, signed('+', content)),
            _ => (How::Changed, diff),
        };
        return vec![Change {
            path,
            how,
            was: None,
            diff,
            rough: false,
        }];
    }
    let details = &row["message"]["details"];
    if !details["diff"].is_string() {
        return Vec::new();
    }
    let own = std::slice::from_ref(details);
    let files = details["perFileResults"]
        .as_array()
        .map_or(own, Vec::as_slice);
    files
        .iter()
        .filter(|f| f["isError"] != true)
        .filter_map(numbered)
        .collect()
}

/// A change as omp stores it: with the number of each line after its sign.
fn numbered(file: &Value) -> Option<Change> {
    let path = owned(&file["path"])?;
    let moved = owned(&file["move"]);
    let was = owned(&file["sourcePath"]).or_else(|| moved.as_ref().map(|_| path.clone()));
    let how = match file["op"].as_str() {
        _ if was.is_some() => How::Moved,
        Some("create") => How::New,
        Some("delete") => How::Deleted,
        _ => How::Changed,
    };
    let line = |line: &str| {
        let sign = line.chars().next().filter(|c| "+- ".contains(*c));
        let rest = sign.and_then(|_| line[1..].split_once('|'));
        match rest.filter(|(n, _)| n.trim().parse::<u64>().is_ok()) {
            Some((_, text)) => format!("{}{text}", sign.unwrap_or(' ')),
            None => " …".to_owned(),
        }
    };
    let diff: Vec<String> = file["diff"].as_str()?.lines().map(line).collect();
    Some(Change {
        path: moved.unwrap_or(path),
        how,
        was,
        diff: diff.join("\n"),
        rough: false,
    })
}
