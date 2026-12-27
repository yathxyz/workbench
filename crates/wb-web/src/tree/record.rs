//! Both formats put the display blocks in a message. Keep references into one
//! decoded JSON record only until its summaries and file coordinates are indexed.
use std::borrow::Cow;

use serde::Serialize;
use serde_json::Value;

use super::codex;
use super::does::does;
use super::entry::{heard, intended, last, lines, made};
use super::{Kind, Node};
use crate::observed::excerpt;
use crate::util::from_utc;

/// What a block has no JSON of its own for.
static NOTHING: Value = Value::Null;

#[derive(Clone)]
pub(super) struct Block<'a> {
    pub kind: Kind,
    pub label: &'a str,
    pub text: Cow<'a, str>,
    /// The one line to show for it, where that is not simply how the text starts.
    pub headline: Option<String>,
    /// What a call does.
    pub does: Option<&'static str>,
    /// Of a call and of a result: the part of the record it was made from.
    pub source: &'a Value,
    pub call: Option<&'a str>,
    pub error: bool,
    /// Of a result: the owner stopped or refused the call, which is no failure.
    pub stopped: bool,
    /// Its words are saved, but only for the model: encrypted.
    pub sealed: bool,
    /// Of a note: which one ([`Node::note`]).
    pub note: Option<&'static str>,
    pub files: Vec<String>,
    pub lines: Option<[usize; 2]>,
    pub tokens: Option<[Option<u64>; 2]>,
    /// How a call or a result of Codex's belongs to others.
    pub tie: Option<codex::Tie>,
}

impl<'a> Block<'a> {
    pub fn new(kind: Kind, label: &'a str, text: impl Into<Cow<'a, str>>) -> Self {
        Self {
            kind,
            label,
            text: text.into(),
            headline: None,
            does: None,
            source: &NOTHING,
            call: None,
            error: kind == Kind::Error,
            stopped: false,
            sealed: false,
            note: None,
            files: Vec::new(),
            lines: None,
            tokens: None,
            tie: None,
        }
    }

    pub fn note(note: &'static str, label: &'a str, text: impl Into<Cow<'a, str>>) -> Self {
        Self {
            note: Some(note),
            ..Self::new(Kind::Note, label, text)
        }
    }

    /// Where the owner, or the end of the program, cut what the agent was doing.
    pub fn interruption() -> Self {
        Self::note("interruption", "Interrupted", "Interrupted")
    }

    /// One compaction. `summary` is what took the place of what was said before.
    pub fn compaction(summary: impl Into<Cow<'a, str>>, tokens: [Option<u64>; 2]) -> Self {
        Self {
            headline: Some("Compacted".to_owned()),
            tokens: Some(tokens).filter(|t| t.iter().any(Option::is_some)),
            ..Self::note("compaction", "Compacted", summary)
        }
    }

    /// Thinking without words says only that the session thought: it makes no row.
    pub fn silent(&self) -> bool {
        self.kind == Kind::Thought && self.text.trim().is_empty()
    }
}

pub(super) fn key(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty() && s.len() <= 256)
}

fn output(content: &Value) -> Cow<'_, str> {
    if let Some(s) = content.as_str() {
        return s.into();
    }
    if let Some(parts) = content.as_array() {
        let mut text = String::new();
        for part in parts {
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str(part["text"].as_str().unwrap_or("[non-text result]"));
        }
        return text.into();
    }
    content.to_string().into()
}

/// How the result of a call starts that the owner refused or stopped, in Claude Code. Its
/// own reasons not to run a call are failures.
pub(super) const REFUSED: [&str; 7] = [
    "The user doesn't want to proceed with this tool use.",
    "The user doesn't want to take this action right now.",
    "Permission for this tool use was denied. The tool use was rejected",
    "[Request interrupted",
    "[Tool call skipped:",
    "[Tool call interrupted:",
    "[Tool call did not complete:",
];

/// The words that omp has for it.
const ABORTED: &[&str] = &[
    "Operation aborted",
    "[cancelled]",
    "Tool was not executed because the run was aborted",
    "Previous OMP process exited before this tool returned",
];

/// Whether a result that is marked as failed is that of a call which was cut or refused.
fn stopped(text: &str, details: &Value) -> bool {
    let source = details["source"].as_str();
    (REFUSED.iter().chain(ABORTED)).any(|start| text.starts_with(start))
        // Only omp ends so; above what a command printed Claude Code puts its exit status.
        || text.trim_end().ends_with("[aborted]") && !text.starts_with("Exit code ")
        || source.is_some_and(|s| {
            matches!(
                s,
                "assistant_stop_aborted" | "assistant_stop_skipped" | "interrupt_skipped"
            )
        })
}

fn result<'a>(block: &'a Value, call: &str, failed: &str) -> Block<'a> {
    let mut result = Block::new(Kind::Result, "Result", output(&block["content"]));
    result.source = block;
    result.call = key(&block[call]);
    let failed = block[failed] == true;
    result.stopped = failed && stopped(&result.text, &block["details"]);
    result.error = failed && !result.stopped;
    if result.stopped {
        result.label = "Stopped";
    } else if result.error {
        result.label = "Failed";
    }
    result
}

/// More than any row shows of a line.
const HEADLINE_MAX: usize = 1024;

/// A result with what its record says of it.
fn told<'a>(mut result: Block<'a>, row: &'a Value) -> Block<'a> {
    if !result.error && !result.stopped {
        let made = made(row);
        result.lines = lines(&made);
        result.files = made.into_iter().map(|c| c.path).collect();
    }
    result.headline = match heard(row, &result) {
        None if result.stopped => Some("Stopped".to_owned()),
        None => Some("Started".to_owned()),
        Some(heard) if heard.text == result.text => None,
        Some(heard) => Some(excerpt(heard.text, HEADLINE_MAX)),
    };
    result
}

/// A tool's own name, without that of the server it comes from.
fn plain(name: &str) -> &str {
    let Some(rest) = name.strip_prefix("mcp__") else {
        return name;
    };
    rest.split_once("__").map_or(rest, |(_, tool)| tool)
}

/// The command that a shell was started for: `bash -lc 'ls'` is `ls`.
pub(super) fn unwrapped(command: &str) -> Cow<'_, str> {
    let own = || {
        let (shell, rest) = command.trim().split_once(char::is_whitespace)?;
        let name = shell.rsplit('/').next()?;
        let (flag, rest) = rest.trim_start().split_once(char::is_whitespace)?;
        let runs = matches!(name, "bash" | "sh" | "zsh") && matches!(flag, "-c" | "-lc");
        let (inner, rest) = word(rest.trim_start()).filter(|_| runs)?;
        // More words would be arguments of the command.
        rest.is_empty().then_some(inner)
    };
    own().map_or(command.into(), Cow::from)
}

/// The first word of a command without its quotes, and what follows it.
fn word(text: &str) -> Option<(String, &str)> {
    let (mut out, mut quote) = (String::new(), None);
    let mut chars = text.char_indices();
    while let Some((at, c)) = chars.next() {
        match (c, quote) {
            ('\'', Some('\'')) | ('"', Some('"')) => quote = None,
            (_, Some('\'')) => out.push(c),
            ('\\', _) => {
                let (_, next) = chars.next()?;
                if quote.is_some() && !matches!(next, '"' | '\\' | '$' | '`') {
                    out.push(c);
                }
                out.push(next);
            }
            ('\'' | '"', None) => quote = Some(c),
            (_, None) if c.is_whitespace() || c == '&' || c == ';' => {
                return Some((out, text[at..].trim_start()));
            }
            _ => out.push(c),
        }
    }
    quote.is_none().then_some((out, ""))
}

/// The directory that a command goes to first, and the command it runs there.
pub(super) fn placed(command: &str) -> (Option<String>, &str) {
    let own = || {
        let (dir, rest) = word(command.trim_start().strip_prefix("cd ")?.trim_start())?;
        Some((dir, rest.strip_prefix("&&")?.trim_start()))
    };
    match own() {
        Some((dir, rest)) if !rest.is_empty() => (Some(dir), rest),
        _ => (None, command),
    }
}

/// A text with the paths below `cwd` as they are from there.
pub(super) fn near(text: &str, cwd: &str) -> String {
    let within = |c: char| c.is_alphanumeric() || "/._-~".contains(c);
    let (mut out, mut rest) = (String::new(), text);
    while cwd.len() > 1
        && let Some(at) = rest.find(cwd)
    {
        let after = &rest[at + cwd.len()..];
        out.push_str(&rest[..at]);
        let inside = after.strip_prefix('/');
        rest = after;
        if out.ends_with(within) {
            out.push_str(cwd);
        } else if let Some(inside) = inside.filter(|p| p.starts_with(within)) {
            rest = inside;
        } else if inside.is_none() && after.starts_with(within) {
            out.push_str(cwd);
        } else {
            out.push('.');
        }
    }
    out + rest
}

/// omp's selector after a path, as in `a.rs:50-80`: the path, the first and the last line.
pub(super) fn selected(path: &str) -> (&str, Option<u64>, Option<u64>) {
    let Some((file, lines)) = path.rsplit_once(':') else {
        return (path, None, None);
    };
    if lines == "raw" {
        return (file, None, None);
    }
    if lines.is_empty()
        || !lines
            .chars()
            .all(|c| c.is_ascii_digit() || "-+,".contains(c))
    {
        return (path, None, None);
    }
    let number = |s: &str| s.parse::<u64>().ok();
    if let Some((from, count)) = lines.split_once('+') {
        let from = number(from);
        let to = from.zip(number(count)).and_then(|(a, n)| last(a, n));
        return (file, from, to);
    }
    match lines.split_once('-') {
        Some((from, to)) => (file, number(from), number(to)),
        None => (file, number(lines), number(lines)),
    }
}

/// The files that a call reads or edits.
fn files(input: &Value) -> Vec<String> {
    let own = ["file_path", "notebook_path"];
    if let Some(path) = own.iter().find_map(|f| input[f].as_str()) {
        return vec![path.to_owned()];
    }
    if let Some(path) = input["path"].as_str() {
        let path = selected(path).0;
        // omp reads and writes more than files under a path with a scheme.
        return Some(path.to_owned())
            .filter(|p| !p.contains("://"))
            .into_iter()
            .collect();
    }
    let mut found = Vec::new();
    for line in input["input"].as_str().unwrap_or_default().lines() {
        // The head of a file in the forms that omp has for a patch: `[a.rs#1F2E]`,
        // `@@:open a.rs` and `*** Update File: a.rs`.
        let tagged = (line.strip_prefix('[')).and_then(|l| l.split_once('#'));
        let opened = line.strip_prefix("@@:open ").map(str::trim);
        let named = (line.strip_prefix("*** ")).and_then(|l| l.split_once(" File: "));
        if let Some(path) = (tagged.map(|t| t.0).or(opened)).or(named.map(|n| n.1.trim()))
            && !found.iter().any(|p| p == path)
        {
            found.push(path.to_owned());
        }
    }
    found
}

/// What an agent says a call is for: Claude Code asks it for a `description`, omp for `i`.
pub(super) const PURPOSE: &[&str] = &["description", "i"];

/// The input fields that say what a call does, best first, by tool.
const SAYS: [(&[&str], &[&str]); 4] = [
    (
        &[
            "read",
            "write",
            "edit",
            "multiedit",
            "notebookedit",
            "apply_patch",
        ],
        &["file_path", "path", "notebook_path"],
    ),
    (
        &["grep", "glob", "websearch", "web_search", "toolsearch"],
        &["pattern", "query"],
    ),
    (&["webfetch"], &["url"]),
    (&["sendmessage"], &["summary", "message"]),
];
const SAYS_ANY: &[&str] = &[
    "title",
    "summary",
    "command",
    "query",
    "pattern",
    "url",
    "file_path",
    "path",
    "message",
    "prompt",
    "skill",
    "topic",
    "name",
    "code",
];

/// The tools that wait for a helper or a command which goes on by itself: omp's and
/// Claude Code's. What they are given is an ID at most.
const WAITS: [&str; 2] = ["wait", "taskoutput"];

/// What such a call says.
pub(super) const WAITING: &str = "Wait for work in the background";

pub(super) fn first_line(text: &str) -> &str {
    let mut lines = text.lines().map(str::trim).filter(|l| !l.is_empty());
    lines.next().unwrap_or_default()
}

/// What the agent said that a call of its is for. omp can keep it beside the arguments.
pub(super) fn purpose<'a>(call: &'a Value, input: &'a Value) -> Option<&'a str> {
    let fields = PURPOSE.iter().map(|f| &input[f]);
    (fields.chain([&call["intent"]])).find_map(|v| v.as_str().filter(|s| !s.trim().is_empty()))
}

/// What a call does, on one line, with the paths below `cwd` as they are from there.
pub(crate) fn headline(name: &str, input: &Value, cwd: &str) -> String {
    codex::reported(name, input, cwd)
        .unwrap_or_else(|| local(&says(name, input), does(name, input), cwd))
}

/// The line of a call in a session that started in `cwd`.
pub(super) fn local(says: &str, does: &str, cwd: &str) -> String {
    let says = near(says, cwd);
    let all = says.strip_suffix(" in .").filter(|_| does == "search");
    all.map_or_else(|| says.clone(), str::to_owned)
}

fn says(name: &str, input: &Value) -> String {
    let lower = name.to_ascii_lowercase();
    let own = SAYS.iter().find(|(names, _)| names.contains(&&*lower));
    let own = own.map_or(&[][..], |(_, f)| f).iter();
    let mut fields = PURPOSE.iter().chain(own).chain(SAYS_ANY);
    let found =
        fields.find_map(|f| Some((f, input[f].as_str()?)).filter(|(_, s)| !s.trim().is_empty()));
    let Some((field, text)) = found else {
        if let Some(file) = files(input).first() {
            return file.clone();
        }
        if let Some(q) = input["questions"][0]["question"].as_str() {
            return first_line(q).to_owned();
        }
        // omp names each helper that a call starts.
        if let Some(tasks) = input["tasks"].as_array() {
            let name = |t: &Value| {
                let words = [&t["name"], &t["task"]];
                let words = words.iter().find_map(|v| v.as_str())?;
                Some(first_line(words).to_owned())
            };
            return tasks.iter().filter_map(name).collect::<Vec<_>>().join(", ");
        }
        if WAITS.contains(&&*lower) {
            return WAITING.to_owned();
        }
        // The script of a workflow opens with its own description.
        if let Some(script) = input["script"].as_str()
            && let Some((_, rest)) = script.split_once("description:")
            && let rest = rest.trim_start()
            && let Some(quote) = rest.chars().next().filter(|c| "'\"`".contains(*c))
            && let Some((text, _)) = rest[1..].split_once(quote)
        {
            return first_line(text).to_owned();
        }
        return readable(input).replace('\n', ", ");
    };
    if *field == "command" {
        return first_line(placed(&unwrapped(text)).1).to_owned();
    }
    let says = first_line(text);
    match (&*lower, input["path"].as_str(), input["to"].as_str()) {
        _ if PURPOSE.contains(field) => says.to_owned(),
        ("grep" | "glob", Some(path), _) if *field != "path" => format!("{says} in {path}"),
        ("sendmessage", _, Some(to)) => format!("to {to}: {says}"),
        _ => says.to_owned(),
    }
}

/// An input as `name: value` lines, with the long values last.
pub(super) fn readable(input: &Value) -> String {
    let Some(map) = input.as_object() else {
        return output(input).into_owned();
    };
    let mut fields: Vec<_> = map.iter().map(|(k, v)| (k, output_one(v))).collect();
    // Read an edit in the order it happens.
    fields.sort_by_key(|(k, v)| (v.contains('\n'), k.starts_with("new"), *k));
    let line = |(k, v): &(&String, Cow<str>)| match v.contains('\n') {
        true => format!("{k}:\n{v}"),
        false => format!("{k}: {v}"),
    };
    fields.iter().map(line).collect::<Vec<_>>().join("\n")
}

fn output_one(value: &Value) -> Cow<'_, str> {
    (value.as_str()).map_or_else(|| value.to_string().into(), Cow::from)
}

fn between<'a>(text: &'a str, open: &str, close: &str) -> Option<&'a str> {
    Some(text.split_once(open)?.1.split_once(close)?.0.trim())
}

/// What a message under the user role says: not its markup, nor what it quotes.
fn gist(label: &str, text: &str, origin: &Value) -> Option<String> {
    match label {
        "Notice" => between(text, "<summary>", "</summary>").map(|s| {
            (s.replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace("&quot;", "\""))
            .replace("&amp;", "&")
        }),
        "Agent message" => {
            let body = origin["body"].as_str().unwrap_or(text);
            let mut lines = body.lines().map(str::trim).filter(|l| {
                // The harness's own sentence above the message.
                !l.is_empty() && !l.starts_with("The coordinator sent a message")
            });
            let says = lines.next()?;
            Some(match origin["name"].as_str().filter(|n| !n.is_empty()) {
                Some(name) => format!("{name}: {says}"),
                None => says.to_owned(),
            })
        }
        "Command" => {
            let rest = text.trim_start().strip_prefix('<')?;
            let tag = rest.split_once('>')?.0;
            between(text, &format!("<{tag}>"), &format!("</{tag}>")).map(uncoloured)
        }
        "Context" => tagged(text),
        // The heading that omp gives every task.
        PARENT_TASK => {
            (text.strip_prefix("Complete assignment thoroughly:\n\n")).map(str::to_owned)
        }
        "You" => {
            let mut rest = text.trim_start();
            if let Some(command) = between(rest, SHELL, "</bash-input>") {
                return Some(format!("! {command}"));
            }
            if rest.starts_with("<command-") {
                let part = |tag: &str| between(rest, &format!("<{tag}>"), &format!("</{tag}>"));
                let args = part("command-args").unwrap_or_default();
                return Some(
                    format!("{} {args}", part("command-name")?)
                        .trim_end()
                        .to_owned(),
                );
            }
            if rest.starts_with("<!--") {
                rest = rest.split_once("-->")?.1;
            }
            let own = rest.lines().skip_while(|l| {
                let l = l.trim_start();
                l.is_empty() || l.starts_with('>')
            });
            let own = own.collect::<Vec<_>>().join("\n");
            Some(own).filter(|s| !s.trim().is_empty())
        }
        _ => None,
    }
}

/// How much of such a text is looked at, far more than a row shows, and how deep its tags go.
const TAGGED_MAX: usize = 4 << 10;
const TAGS_DEEP: usize = 8;

/// What a harness tells its agent between tags, with their names in words:
/// `<system-reminder>Be brief</system-reminder>` is "System reminder: Be brief".
pub(super) fn tagged(text: &str) -> Option<String> {
    let text = text.trim_start();
    within(&text[..text.floor_char_boundary(TAGGED_MAX)], TAGS_DEEP)
}

/// The words of all tags of a text, one after another, and what stands behind them.
fn within(text: &str, deep: usize) -> Option<String> {
    let (first, mut rest) = tag(text, deep)?;
    let mut says = vec![first];
    while let Some((next, more)) = tag(rest, deep) {
        says.push(next);
        rest = more;
    }
    says.extend(Some(rest.trim().to_owned()).filter(|s| !s.is_empty()));
    Some(says.join("; "))
}

/// The words of the tag with which a text begins, and what follows it.
fn tag(text: &str, deep: usize) -> Option<(String, &str)> {
    let (tag, rest) = text.trim_start().strip_prefix('<')?.split_once('>')?;
    let plain = |c: char| c.is_ascii_alphanumeric() || "-_".contains(c);
    let (first, more) = tag.split_at_checked(1).filter(|_| tag.chars().all(plain))?;
    let name = first.to_uppercase() + &more.replace(['-', '_'], " ");
    let (inner, more) = (rest.split_once(&format!("</{tag}>"))).unwrap_or((rest, ""));
    let says = (deep > 0).then(|| within(inner, deep - 1)).flatten();
    let says = says.unwrap_or_else(|| inner.trim().to_owned());
    let says = match says.is_empty() {
        true => name,
        false => format!("{name}: {says}"),
    };
    Some((says, more))
}

/// A text for a terminal without its colours.
fn uncoloured(text: &str) -> String {
    let mut parts = text.split("\u{1b}[");
    let first = parts.next().unwrap_or_default();
    let rest = parts.map(|p| {
        p.split_once(|c: char| c.is_alphabetic())
            .map_or("", |(_, t)| t)
    });
    std::iter::once(first).chain(rest).collect()
}

/// A shell command that the owner typed at Claude Code's prompt.
const SHELL: &str = "<bash-input>";

/// What a command of the owner's printed, which Claude Code files under his name.
const PRINTED: &[&str] = &["<local-command-std", "<bash-std"];

fn printed(text: &str) -> bool {
    PRINTED.iter().any(|tag| text.trim_start().starts_with(tag))
}

const INTERRUPTED: &str = "[Request interrupted by user";

/// Which note a text of the user role is, by its label.
fn noted(label: &str) -> &'static str {
    match label {
        "Notice" => "notice",
        "Agent message" => "agent",
        PARENT_TASK => "task",
        "You" => "owner",
        "Command" => "command",
        _ => "context",
    }
}

/// Who wrote the text of a user record. The harness files its own notices and other
/// agents' messages under the user role; only the owner's words are "You".
fn speaker(row: &Value, source: &Value) -> &'static str {
    let m = &row["message"];
    match source["origin"]["kind"].as_str() {
        Some("human") => "You",
        Some("task-notification") => "Notice",
        Some("peer" | "coordinator") => "Agent message",
        Some(_) => "Context",
        None if source["isMeta"] == true || row["isCompactSummary"] == true => "Context",
        None if m["attribution"] == "agent" && m["steering"] == true => "Agent message",
        None if m["attribution"] == "agent" => PARENT_TASK,
        // The index keeps this for the first one in a transcript; the rest are Context.
        None if row["isSidechain"] == true => PARENT_TASK,
        None => "You",
    }
}

pub(super) const PARENT_TASK: &str = "Task from the parent agent";

fn parts(content: &Value) -> &[Value] {
    content
        .as_array()
        .map_or(std::slice::from_ref(content), Vec::as_slice)
}

fn text(part: &Value) -> Option<&str> {
    part.as_str()
        .or_else(|| part["text"].as_str().filter(|_| part["type"] == "text"))
}

/// The words of a message of the owner's as he typed them, and how many files and pictures
/// came with them.
pub(super) fn typed(row: &Value) -> (String, usize) {
    let content = match row["type"].as_str() {
        Some("attachment") => &row["attachment"]["prompt"],
        _ => &row["message"]["content"],
    };
    let parts = parts(content);
    let words: Vec<&str> = parts.iter().filter_map(text).collect();
    let all = words.join("\n\n");
    let said =
        match all.trim_start().starts_with("<command-") || all.trim_start().starts_with(SHELL) {
            true => gist("You", &all, &Value::Null).unwrap_or(all),
            false => all,
        };
    (said, parts.len() - words.len())
}

// A body read uses precisely the same block numbering as the indexer.
// Other record types may repeat messages (Claude Code logs its API requests
// in the same file), so a role alone does not make a record conversation.
pub(super) fn blocks(row: &Value) -> Vec<Block<'_>> {
    if row["payload"].is_object() {
        return codex::blocks(row);
    }
    let m = &row["message"];
    let (role, content, source) = match row["type"].as_str() {
        Some("user" | "assistant" | "message") => (m["role"].as_str(), &m["content"], row),
        // What the owner types during a turn is stored only as an attachment.
        Some("attachment") if row["attachment"]["type"] == "queued_command" => {
            let queued = &row["attachment"];
            (Some("user"), &queued["prompt"], queued)
        }
        Some("system") if row["subtype"] == "compact_boundary" => {
            let facts = &row["compactMetadata"];
            let tokens = ["preTokens", "postTokens"].map(|f| facts[f].as_u64());
            return vec![Block::compaction(output(&row["content"]), tokens)];
        }
        // What Workbench's extension of omp gave the agent. Other programs' notes stay hidden.
        Some("custom_message") if row["customType"] == "workbench-message" => {
            return vec![Block::note("context", "Context", output(&row["content"]))];
        }
        Some("compaction") => {
            let tokens = ["tokensBefore", "tokensAfter"].map(|f| row[f].as_u64());
            return vec![Block::compaction(output(&row["summary"]), tokens)];
        }
        _ => return Vec::new(),
    };
    let user = match role {
        Some("user") if row["isCompactSummary"] == true => {
            return vec![Block::compaction(output(content), [None, None])];
        }
        Some("toolResult") => return vec![told(result(m, "toolCallId", "isError"), row)],
        Some("user") => Some(speaker(row, source)),
        Some("assistant") => None,
        _ => return Vec::new(),
    };
    let error = row["isApiErrorMessage"] == true || m["stopReason"] == "error";
    let mut out = Vec::new();
    for b in parts(content) {
        if out.len() == 1024 {
            out.push(Block::new(
                Kind::Gap,
                "Skipped",
                "Too many blocks in one record",
            ));
            break;
        }
        if let Some(text) = text(b) {
            if user.is_some() && text.trim_start().starts_with(INTERRUPTED) {
                out.push(Block::interruption());
                continue;
            }
            // omp writes an empty answer where a run was cut before the model spoke.
            if user.is_none() && text.trim().is_empty() {
                continue;
            }
            let user = user.map(|label| if printed(text) { "Command" } else { label });
            let (kind, label) = match user {
                _ if error => (Kind::Error, "Error"),
                Some("You") if out.is_empty() => (Kind::Turn, "You"),
                Some(label) => (Kind::Note, label),
                None => (Kind::Message, "Assistant"),
            };
            let mut block = Block::new(kind, label, text);
            block.headline = gist(label, text, &source["origin"]);
            block.note = (kind == Kind::Note).then(|| noted(label));
            out.push(block);
        } else if matches!(b["type"].as_str(), Some("tool_use" | "toolCall")) {
            let name = key(&b["name"]).unwrap_or("Tool");
            let input = b.get("input").unwrap_or(&b["arguments"]);
            let text = match input["command"].as_str().or(input["code"].as_str()) {
                Some(command) => command.into(),
                None => Cow::from(readable(input)),
            };
            let mut tool = Block::new(Kind::Tool, plain(name), text);
            let does = does(name, input);
            let stated = purpose(b, input).map(|p| first_line(p).to_owned());
            tool.headline = Some(stated.unwrap_or_else(|| says(name, input)));
            tool.does = Some(does);
            tool.source = b;
            tool.call = key(&b["id"]);
            if matches!(does, "read" | "edit") {
                tool.files = files(input);
            }
            if does == "edit" {
                tool.lines = lines(&intended(b));
            }
            out.push(tool);
        } else if b["type"] == "tool_result" {
            out.push(told(result(b, "tool_use_id", "is_error"), row));
        } else if let Some(field) = match b["type"].as_str() {
            Some("thinking") => Some("thinking"),
            Some("redacted_thinking" | "redactedThinking") => Some("text"),
            _ => None,
        } {
            let words = b[field].as_str().unwrap_or_default();
            out.push(Block::new(Kind::Thought, "Thought", words));
        }
    }
    if m["stopReason"] == "aborted" {
        out.push(Block::interruption());
    }
    if error && out.is_empty() {
        out.push(Block::new(
            Kind::Error,
            "Error",
            m["errorMessage"].as_str().unwrap_or("Model error"),
        ));
    }
    out
}

/// Whether the agent stops with this record until someone says something.
pub(super) fn ends(row: &Value) -> bool {
    let m = &row["message"];
    let reason = m["stop_reason"].as_str().or(m["stopReason"].as_str());
    row["subtype"] == "turn_duration"
        || row["isApiErrorMessage"] == true
        // A command that the owner ran has no answer but what it printed.
        || m["content"].as_str().is_some_and(printed)
        || reason.is_some_and(|r| !matches!(r, "tool_use" | "toolUse" | "pause_turn"))
}

/// The last thing a transcript's end says was done.
#[derive(Clone, PartialEq, Serialize)]
pub(super) struct Doing {
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub does: Option<&'static str>,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<u64>,
    /// Its result is in, or it has none to wait for.
    pub done: bool,
}

pub(super) fn time(row: &Value) -> Option<u64> {
    row["timestamp"].as_str().and_then(from_utc)
}

/// Reads whole records back from the end; also whether omp says the agent stopped there.
pub(super) fn latest(bytes: &[u8]) -> Option<(Doing, bool)> {
    let (mut done, mut stopped, mut first) = (Vec::new(), false, true);
    let lines = bytes.rsplit(|b| *b == b'\n').take(64);
    let mut rows = lines.map(serde_json::from_slice::<Value>);
    while let Some(row) = rows.next() {
        let Ok(row) = row else {
            continue;
        };
        if codex::late(&row, rows.clone().flatten()) {
            continue;
        }
        let parts = blocks(&row);
        let rests = codex::rests(&row);
        if parts.is_empty() && rests.is_none() {
            continue;
        }
        if std::mem::take(&mut first) {
            stopped = rests.unwrap_or(row["message"]["stopReason"] == "stop");
        }
        for part in parts.iter().rev() {
            match part.kind {
                Kind::Result => done.push(part.call.map(str::to_owned)),
                Kind::Tool | Kind::Message | Kind::Error => {
                    let node = Node::of(part);
                    let doing = Doing {
                        label: node.label,
                        does: node.does,
                        summary: node.summary,
                        at: time(&row),
                        done: part.kind != Kind::Tool
                            || done.iter().any(|call| call.as_deref() == part.call),
                    };
                    return Some((doing, stopped));
                }
                _ => {}
            }
        }
    }
    None
}

/// When the owner stopped the agent, if that is the last thing a transcript's end tells.
pub(super) fn interrupted(bytes: &[u8]) -> Option<u64> {
    let lines = bytes.rsplit(|b| *b == b'\n').take(64);
    let mut rows = lines.filter_map(|line| serde_json::from_slice::<Value>(line).ok());
    while let Some(row) = rows.next() {
        if codex::rests(&row) == Some(false) {
            return None;
        }
        let parts = blocks(&row);
        // The result of a call that was stopped can come after the interruption.
        let late = parts.iter().all(|p| p.kind == Kind::Result) || codex::late(&row, rows.clone());
        if !late {
            let last = parts.last().and_then(|p| p.note);
            return time(&row).filter(|_| last == Some("interruption"));
        }
    }
    None
}

/// How the task of a worker starts, from the start of its transcript.
pub(super) fn task(bytes: &[u8]) -> Option<String> {
    bytes.split(|b| *b == b'\n').take(64).find_map(|line| {
        let row = serde_json::from_slice::<Value>(line).ok()?;
        let parts = blocks(&row);
        let task = parts.iter().find(|p| p.label == PARENT_TASK)?;
        let says = task.headline.as_deref().unwrap_or(&task.text);
        Some(excerpt(first_line(says), 120))
    })
}
