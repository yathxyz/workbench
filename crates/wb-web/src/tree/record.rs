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

// A body read uses precisely the same block numbering as the indexer. No
// raw-record endpoint: the rest of the line can contain unrelated metadata.
pub(super) fn blocks(row: &Value) -> Vec<Block<'_>> {
    let m = &row["message"];
    let role = m["role"].as_str().or_else(|| row["type"].as_str());
    match role {
        Some("toolResult") => return vec![result(m, "toolCallId", "isError")],
        Some("error") => return vec![Block::new(Kind::Error, "Error", output(m))],
        Some("user" | "assistant") => {}
        _ => return Vec::new(),
    }
    let owner = role == Some("user") && row["isMeta"] != true && row["isCompactSummary"] != true;
    let error = row["isApiErrorMessage"] == true || m["stopReason"] == "error";
    let mut first = true;
    let mut out = Vec::new();
    let content = &m["content"];
    let parts = content
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(content));
    for b in parts {
        if out.len() == 1024 {
            out.push(Block::new(
                Kind::Gap,
                "Skipped",
                "Too many blocks in one record",
            ));
            break;
        }
        if let Some(text) = b
            .as_str()
            .or_else(|| b["text"].as_str().filter(|_| b["type"] == "text"))
        {
            let (kind, label) = if error {
                (Kind::Error, "Error")
            } else if owner && first {
                (Kind::Turn, "You")
            } else if role == Some("user") {
                (Kind::Note, if owner { "You" } else { "Context" })
            } else {
                (Kind::Message, "Assistant")
            };
            out.push(Block::new(kind, label, text));
            first = false;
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
            first = false;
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
