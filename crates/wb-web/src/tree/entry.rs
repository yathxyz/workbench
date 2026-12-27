//! Every word of one entry, in fields that are the same for every harness.
use serde::Serialize;

/// What an entry says. A call and each of its results fill in their own part, and
/// [`Entry::join`] makes one of them.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]

pub(super) struct Entry {
    /// Of anything but a call.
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
    /// The fields of a call that has none of the above, by name.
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
    /// Lines that begin with `+`, `-` or a blank.
    pub diff: String,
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
