//! Both formats put the display blocks in a message. Keep references into one
//! decoded JSON record only until its summaries and file coordinates are indexed.
use std::borrow::Cow;

use serde::Serialize;
use serde_json::Value;

use super::codex;
use super::does::does;
use super::{Kind, Node};
use crate::observed::excerpt;
use crate::util::from_utc;

#[derive(Clone)]
pub(super) struct Block<'a> {
    pub kind: Kind,
    pub label: &'a str,
    pub text: Cow<'a, str>,
    /// The one line to show for it, where that is not simply how the text starts.
    pub headline: Option<String>,
    /// What a call does.
    pub does: Option<&'static str>,
    pub call: Option<&'a str>,
    pub error: bool,
    /// Of a result: the owner stopped or refused the call, which is no failure.
    pub stopped: bool,
    /// Of a note: which one ([`Node::note`]).
    pub note: Option<&'static str>,
    pub files: Vec<String>,
    pub lines: Option<[usize; 2]>,
    pub tokens: Option<[Option<u64>; 2]>,
    /// How a call or a result of Codex's belongs to others.
    pub tie: Option<codex::Tie>,
}

impl<'a> Block<'a> {
    pub(super) fn new(kind: Kind, label: &'a str, text: impl Into<Cow<'a, str>>) -> Self {
        Self {
            kind,
            label,
            text: text.into(),
            headline: None,
            does: None,
            call: None,
            error: kind == Kind::Error,
            stopped: false,
            note: None,
            files: Vec::new(),
            lines: None,
            tokens: None,
            tie: None,
        }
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

fn result<'a>(block: &'a Value, call: &str, failed: &str) -> Block<'a> {
    let mut result = Block::new(Kind::Result, "Result", output(&block["content"]));
    result.call = key(&block[call]);
    result.error = block[failed] == true;
    if result.error {
        result.label = "Failed";
    }
    result
}

/// The input fields that say what a call does, best first, by tool.
/// Claude Code asks its agents for a `description`; omp calls it `i`.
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
    "description",
    "i",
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

pub(super) fn first_line(text: &str) -> &str {
    let mut lines = text.lines().map(str::trim).filter(|l| !l.is_empty());
    lines.next().unwrap_or_default()
}

/// What a call does, on one line.
pub(crate) fn headline(name: &str, input: &Value, cwd: &str) -> String {
    let lower = name.to_ascii_lowercase();
    let own = SAYS.iter().find(|(names, _)| names.contains(&&*lower));
    let mut fields = own.map_or(&[][..], |(_, f)| f).iter().chain(SAYS_ANY);
    let Some(says) =
        fields.find_map(|f| input[f].as_str().map(first_line).filter(|s| !s.is_empty()))
    else {
        if let Some(q) = input["questions"][0]["question"].as_str() {
            return first_line(q).to_owned();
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
    let near = |path: &str| {
        let inside = path.strip_prefix(cwd).and_then(|p| p.strip_prefix('/'));
        inside
            .filter(|_| !cwd.is_empty())
            .unwrap_or(path)
            .to_owned()
    };
    match (&*lower, input["path"].as_str(), input["to"].as_str()) {
        ("grep" | "glob", Some(path), _) => format!("{says} in {}", near(path)),
        ("sendmessage", _, Some(to)) => format!("to {to}: {says}"),
        _ => near(says),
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
        "You" => {
            let mut rest = text.trim_start();
            if rest.starts_with("<command-") {
                let part = |tag: &str| between(rest, &format!("<{tag}>"), &format!("</{tag}>"));
                let args = part("command-args").unwrap_or_default();
                return Some(format!("{} {args}", part("command-name")?));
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
    let said = match all.trim_start().starts_with("<command-") {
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
            return vec![Block::new(Kind::Note, "Compacted", output(&row["content"]))];
        }
        Some("compaction") => {
            return vec![Block::new(Kind::Note, "Compacted", output(&row["summary"]))];
        }
        _ => return Vec::new(),
    };
    let user = match role {
        Some("toolResult") => return vec![result(m, "toolCallId", "isError")],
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
            let (kind, label) = match user {
                _ if error => (Kind::Error, "Error"),
                Some("You") if out.is_empty() => (Kind::Turn, "You"),
                Some(label) => (Kind::Note, label),
                None => (Kind::Message, "Assistant"),
            };
            let mut block = Block::new(kind, label, text);
            block.headline = gist(label, text, &source["origin"]);
            out.push(block);
        } else if matches!(b["type"].as_str(), Some("tool_use" | "toolCall")) {
            let name = key(&b["name"]).unwrap_or("Tool");
            let input = b.get("input").unwrap_or(&b["arguments"]);
            let text = match input["command"].as_str().or(input["code"].as_str()) {
                Some(command) => command.into(),
                None => Cow::from(readable(input)),
            };
            let mut tool = Block::new(Kind::Tool, name, text);
            tool.headline = Some(headline(
                name,
                input,
                row["cwd"].as_str().unwrap_or_default(),
            ));
            tool.does = Some(does(name, input));
            tool.call = key(&b["id"]);
            out.push(tool);
        } else if b["type"] == "tool_result" {
            out.push(result(b, "tool_use_id", "is_error"));
        }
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
    let (mut done, mut stopped, mut first) = (false, false, true);
    for line in bytes.rsplit(|b| *b == b'\n').take(64) {
        let Ok(row) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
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
                Kind::Result => done = true,
                Kind::Tool | Kind::Message | Kind::Error => {
                    let node = Node::of(part);
                    let doing = Doing {
                        label: node.label,
                        does: node.does,
                        summary: node.summary,
                        at: time(&row),
                        done: done || part.kind != Kind::Tool,
                    };
                    return Some((doing, stopped));
                }
                _ => {}
            }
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
        Some(excerpt(first_line(&task.text), 120))
    })
}
