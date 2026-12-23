//! Both formats put the display blocks in a message. Keep references into one
//! decoded JSON record only until its summaries and file coordinates are indexed.
use std::borrow::Cow;

use serde_json::Value;

use super::Kind;

pub(super) struct Block<'a> {
    pub kind: Kind,
    pub label: &'a str,
    pub text: Cow<'a, str>,
    pub call: Option<&'a str>,
    pub error: bool,
}

impl<'a> Block<'a> {
    fn new(kind: Kind, label: &'a str, text: impl Into<Cow<'a, str>>) -> Self {
        Self {
            kind,
            label,
            text: text.into(),
            call: None,
            error: kind == Kind::Error,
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

// A body read uses precisely the same block numbering as the indexer. No
// raw-record endpoint: the rest of the line can contain unrelated metadata.
// Other record types may repeat messages (Claude Code logs its API requests
// in the same file), so a role alone does not make a record conversation.
pub(super) fn blocks(row: &Value) -> Vec<Block<'_>> {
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
            out.push(Block::new(kind, label, text));
        } else if matches!(b["type"].as_str(), Some("tool_use" | "toolCall")) {
            let name = key(&b["name"]).unwrap_or("Tool");
            let input = b.get("input").unwrap_or(&b["arguments"]);
            let text = if name.eq_ignore_ascii_case("bash") && input["command"].is_string() {
                output(&input["command"])
            } else {
                output(input)
            };
            let mut tool = Block::new(Kind::Tool, name, text);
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
