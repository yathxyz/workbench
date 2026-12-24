//! The hub protocol on `hub.sock`.
//!
//! The hub sends [`HubMessage`] lines and reads [`HubRequest`] lines; it speaks first,
//! with [`HubMessage::Hello`]. A request that carries a `rid` gets exactly one reply,
//! [`HubMessage::Ok`] or [`HubMessage::Err`], with the same `rid`. The fields of an `ok`
//! reply depend on the request, so the client matches the reply by `rid` and decodes its
//! `result` into the reply type of the request it sent: [`SessionsReply`],
//! [`PtyOpenReply`], [`CaptureReply`], [`AcpOpenReply`], or nothing for `{}`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::journal::JournalEvent;
use crate::policy::Policy;

/// Protocol version carried by both hellos.
pub const PROTO: u32 = 1;

/// HTTP capability name for durable, keyed ACP prompt submissions.
pub const PROMPT_DELIVERY: &str = "idempotency-key-v1";
/// The largest epoch a JavaScript client can represent exactly.
pub const PROMPT_EPOCH_MAX: u64 = (1 << 53) - 1;

/// A line from a client to the hub.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all_fields = "camelCase")]
pub enum HubRequest {
    /// The client's answer to the hub's hello, and its first line.
    #[serde(rename = "hello")]
    Hello { proto: u32, client: String },
    /// Every known session. `stream` allows `sessions.page` before the [`SessionsReply`].
    #[serde(rename = "list")]
    List {
        rid: u64,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        stream: bool,
    },
    /// Like `list`, then a `session` event on every Summary change and `gone` on forget.
    #[serde(rename = "watch")]
    Watch {
        rid: u64,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        stream: bool,
    },
    /// End the session of either kind matching `epoch`; `forget` also deletes it.
    #[serde(rename = "session.kill")]
    SessionKill {
        rid: u64,
        sid: String,
        epoch: u64,
        forget: bool,
    },
    /// Attach to a PTY session. Only a request with `spawn` starts a process.
    /// Reply: [`PtyOpenReply`].
    #[serde(rename = "pty.open")]
    PtyOpen {
        rid: u64,
        sid: String,
        cols: u32,
        rows: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        spawn: Option<SpawnPty>,
        #[serde(skip_serializing_if = "Option::is_none")]
        resume: Option<Resume>,
        /// Observe this incarnation without spawning, resizing, or nudging it on open.
        #[serde(
            default,
            rename = "expectedEpoch",
            deserialize_with = "crate::policy::deserialize_optional",
            skip_serializing_if = "Option::is_none"
        )]
        expected_epoch: Option<u64>,
    },
    /// Stop events for `sid` on this connection. Reply: `{}`.
    #[serde(rename = "pty.detach")]
    PtyDetach { rid: u64, sid: String },
    /// Input for the PTY, at most `PTY_INPUT_FRAME` bytes. No reply.
    #[serde(rename = "pty.input")]
    PtyInput {
        sid: String,
        d: String,
        #[serde(
            default,
            deserialize_with = "crate::policy::deserialize_optional",
            skip_serializing_if = "Option::is_none"
        )]
        epoch: Option<u64>,
    },
    /// New terminal size; the hub clamps it to cols 2..=1000, rows 1..=500. No reply.
    #[serde(rename = "pty.resize")]
    PtyResize {
        sid: String,
        cols: u32,
        rows: u32,
        #[serde(
            default,
            deserialize_with = "crate::policy::deserialize_optional",
            skip_serializing_if = "Option::is_none"
        )]
        epoch: Option<u64>,
    },
    /// End the PTY session; with `forget`, also delete it. Reply: `{}`.
    #[serde(rename = "pty.kill")]
    PtyKill {
        rid: u64,
        sid: String,
        forget: bool,
        #[serde(
            default,
            deserialize_with = "crate::policy::deserialize_optional",
            skip_serializing_if = "Option::is_none"
        )]
        epoch: Option<u64>,
    },
    /// Plain text of the last `lines` lines (default 200, at most `CAPTURE_MAX`).
    /// Reply: [`CaptureReply`].
    #[serde(rename = "pty.capture")]
    PtyCapture {
        rid: u64,
        sid: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        lines: Option<u32>,
    },
    /// Attach to an ACP session, creating it when `spawn` is present and the sid is
    /// unknown. Reply: [`AcpOpenReply`], then the replay as `acp.ev`, then
    /// `acp.replayed`, then live events.
    #[serde(rename = "acp.open")]
    AcpOpen {
        rid: u64,
        sid: String,
        /// Replay the events after this seq.
        since: u64,
        /// The incarnation the client last saw; a different one means `reset`.
        #[serde(skip_serializing_if = "Option::is_none")]
        epoch: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        spawn: Option<SpawnAcp>,
    },
    /// Stop events for `sid` on this connection. Reply: `{}`.
    #[serde(rename = "acp.detach")]
    AcpDetach { rid: u64, sid: String },
    /// Send a prompt: ACP content blocks, verbatim. Reply: `{}` once written.
    #[serde(rename = "acp.prompt")]
    AcpPrompt {
        rid: u64,
        sid: String,
        prompt: Vec<Value>,
        #[serde(
            default,
            deserialize_with = "crate::policy::deserialize_optional",
            skip_serializing_if = "Option::is_none"
        )]
        epoch: Option<u64>,
    },
    /// Accept a prompt once in this incarnation. Reply: `{}` after durable acceptance.
    #[serde(rename = "acp.submit_prompt")]
    AcpSubmitPrompt {
        rid: u64,
        sid: String,
        epoch: u64,
        submission_id: String,
        content: PromptContent,
    },
    /// Look up a keyed submission, including for a forgotten incarnation.
    #[serde(rename = "acp.prompt_receipt")]
    AcpPromptReceipt {
        rid: u64,
        sid: String,
        epoch: u64,
        submission_id: String,
    },
    /// Cancel the turn and every pending request. Reply: `{}`.
    #[serde(rename = "acp.cancel")]
    AcpCancel {
        rid: u64,
        sid: String,
        #[serde(
            default,
            deserialize_with = "crate::policy::deserialize_optional",
            skip_serializing_if = "Option::is_none"
        )]
        epoch: Option<u64>,
    },
    /// Answer the permission request `req` with an ACP `RequestPermissionOutcome`,
    /// verbatim. Reply: `{}`.
    #[serde(rename = "acp.permission")]
    AcpPermission {
        rid: u64,
        sid: String,
        req: u64,
        epoch: u64,
        outcome: Value,
    },
    /// Answer the elicitation `req` with an ACP elicitation response, verbatim.
    /// Reply: `{}`.
    #[serde(rename = "acp.elicitation")]
    AcpElicitation {
        rid: u64,
        sid: String,
        req: u64,
        epoch: u64,
        response: Value,
    },
    /// Switch the session mode. Reply: `{}` after the agent answers.
    #[serde(rename = "acp.set_mode")]
    AcpSetMode {
        rid: u64,
        sid: String,
        mode_id: String,
        #[serde(
            default,
            deserialize_with = "crate::policy::deserialize_optional",
            skip_serializing_if = "Option::is_none"
        )]
        epoch: Option<u64>,
    },
    /// Change an offered session configuration option. Reply: `{}` after journaling
    /// the agent's complete resulting configuration.
    #[serde(rename = "acp.set_config_option")]
    AcpSetConfigOption {
        rid: u64,
        sid: String,
        epoch: u64,
        /// Check the incarnation while routing, before kind and session-state checks.
        /// Without this opt-in, preserve the existing config validation order.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        check_epoch_first: bool,
        config_id: String,
        value: Value,
    },
    /// Replace or clear the session's task reference. Reply: `{}` after journaling.
    #[serde(rename = "acp.set_task")]
    AcpSetTask {
        rid: u64,
        sid: String,
        // The member is required; only an explicit null or empty string clears it.
        #[serde(deserialize_with = "Deserialize::deserialize")]
        task: Option<String>,
    },
    /// Replace the session permission policy; existing pending requests are unchanged.
    #[serde(rename = "acp.set_policy")]
    AcpSetPolicy {
        rid: u64,
        sid: String,
        epoch: u64,
        policy: Policy,
    },
    /// The client has seen the events up to `seq`. Reply: `{}`.
    #[serde(rename = "acp.seen")]
    AcpSeen { rid: u64, sid: String, seq: u64 },
    /// Start the agent again and resume or load its session. Reply: `{}` once started.
    #[serde(rename = "acp.revive")]
    AcpRevive {
        rid: u64,
        sid: String,
        #[serde(
            default,
            deserialize_with = "crate::policy::deserialize_optional",
            skip_serializing_if = "Option::is_none"
        )]
        epoch: Option<u64>,
    },
    /// Run an agent-handled auth method after a failed setup. Reply: `{}` after the
    /// agent answers.
    #[serde(rename = "acp.authenticate")]
    AcpAuthenticate {
        rid: u64,
        sid: String,
        method_id: String,
        #[serde(
            default,
            deserialize_with = "crate::policy::deserialize_optional",
            skip_serializing_if = "Option::is_none"
        )]
        epoch: Option<u64>,
    },
    /// End the agent; with `forget`, also delete the session. Reply: `{}`.
    #[serde(rename = "acp.kill")]
    AcpKill {
        rid: u64,
        sid: String,
        forget: bool,
        /// Only if no turn runs, at the moment it would end; `busy` otherwise.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        idle: bool,
        #[serde(
            default,
            deserialize_with = "crate::policy::deserialize_optional",
            skip_serializing_if = "Option::is_none"
        )]
        epoch: Option<u64>,
    },
    /// Remove only this dead session's recorded managed worktree. Reply: `{}`.
    #[serde(rename = "acp.remove_worktree")]
    AcpRemoveWorktree { rid: u64, sid: String },
    /// Any request type this version does not know.
    #[serde(other)]
    Unknown,
}

/// Both HTTP prompt forms, kept distinct when comparing submissions.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum PromptContent {
    Text { text: String },
    Blocks { blocks: Vec<Value> },
}

/// A line from the hub to a client: a hello, a reply or an event.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all_fields = "camelCase")]
pub enum HubMessage {
    /// The hub's first line on every connection.
    #[serde(rename = "hello")]
    Hello {
        proto: u32,
        server: String,
        version: String,
        /// Build id of the hub; absent in local cargo builds.
        #[serde(skip_serializing_if = "Option::is_none")]
        build: Option<String>,
        host: String,
        pid: u32,
        started_at: u64,
        agents: Vec<Agent>,
        /// Names of the configured shells that had an executable path when this
        /// connection opened, in the hub's config order. Empty from an older hub.
        #[serde(default)]
        shells: Vec<String>,
        /// The shell a [`SpawnPty`] without `shell` gets. Empty from an older hub.
        #[serde(default)]
        default_shell: String,
        /// The other hosts the hub can start agents on, by name. Empty from an older
        /// hub.
        #[serde(default)]
        hosts: Vec<Host>,
        /// Whether ordered startup configuration and live config requests are supported.
        /// False from an older hub.
        #[serde(default)]
        acp_config: bool,
        /// The hub has git configured for local ACP worktrees.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        acp_worktree: bool,
        /// Whether the hub journals ACP task references. False from an older hub.
        #[serde(default)]
        acp_task: bool,
        /// Whether a spawn may say `fork` and `firstPromptMode`. A hub without this would ignore it and start
        /// an empty session.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        acp_fork: bool,
        /// Guarded session actions check the caller's epoch before acting.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        session_action_epoch: bool,
        /// Extends epoch preconditions to ACP revive and authenticate. Hubs
        /// predating this bit may advertise session_action_epoch but ignore
        /// the epoch on these two commands.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        acp_incarnation_actions: bool,
        /// Durable keyed ACP prompt submissions and receipt lookup.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        prompt_receipts: bool,
    },
    /// Success reply to the request with this `rid`; `result` holds the reply fields.
    #[serde(rename = "ok")]
    Ok {
        rid: u64,
        #[serde(flatten)]
        result: Map<String, Value>,
    },
    /// Failure reply (with `rid`) or asynchronous error (with `sid`, or neither).
    #[serde(rename = "err")]
    Err {
        #[serde(skip_serializing_if = "Option::is_none")]
        rid: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        sid: Option<String>,
        code: ErrorCode,
        message: String,
    },
    /// PTY output decoded as text; `out` is the stream's byte offset after `d`.
    #[serde(rename = "pty.out")]
    PtyOut { sid: String, d: String, out: u64 },
    /// The PTY's foreground process changed.
    #[serde(rename = "pty.fg")]
    PtyFg {
        sid: String,
        comm: String,
        cwd: String,
    },
    /// The PTY's child exited.
    #[serde(rename = "pty.exit")]
    PtyExit {
        sid: String,
        code: Option<i32>,
        signal: Option<i32>,
        reason: ExitReason,
    },
    /// A journal event of an attached ACP session: the replay, then live.
    #[serde(rename = "acp.ev")]
    AcpEv { sid: String, ev: Box<JournalEvent> },
    /// The replay of an `acp.open` is complete.
    #[serde(rename = "acp.replayed")]
    AcpReplayed {
        sid: String,
        head: u64,
        /// Older history was dropped from disk or omitted to fit the replay budget.
        truncated: bool,
    },
    /// A page of the initial snapshot, before the matching `ok` or `err`.
    #[serde(rename = "sessions.page")]
    SessionsPage { rid: u64, sessions: Vec<Summary> },
    /// An attached ACP session's Summary or session info changed.
    #[serde(rename = "acp.info")]
    AcpInfo {
        sid: String,
        summary: Box<Summary>,
        session: Box<AcpSessionInfo>,
    },
    /// A session's Summary changed (sent to watchers).
    #[serde(rename = "session")]
    Session { session: Box<Summary> },
    /// The incarnation `epoch` of `sid` was forgotten.
    #[serde(rename = "gone")]
    Gone { sid: String, epoch: u64 },
    /// Any message type this version does not know.
    #[serde(other)]
    Unknown,
}

impl HubMessage {
    /// An `ok` reply whose fields are those of `result`.
    ///
    /// # Panics
    ///
    /// If `result` does not serialize to a JSON object. Every reply type in this module
    /// does.
    pub fn ok(rid: u64, result: &impl Serialize) -> Self {
        match serde_json::to_value(result) {
            Ok(Value::Object(result)) => Self::Ok { rid, result },
            _ => panic!("an ok reply must serialize to a JSON object"),
        }
    }
}

/// The closed set of error codes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    /// Malformed request or a limit exceeded.
    BadRequest,
    /// The worktree path, branch or session state prevents this operation.
    Conflict,
    /// Unknown sid, or an open without spawn fields for an unknown sid.
    NotFound,
    /// The sid exists with the other kind.
    KindMismatch,
    /// Needs a live process.
    NotAlive,
    /// An ACP turn is outstanding.
    Busy,
    /// The permission or elicitation was already answered.
    AlreadyResolved,
    /// `optionId`, `modeId` or `methodId` not offered.
    BadOption,
    /// Revive is impossible.
    NotRevivable,
    /// Spawn or exec failed.
    SpawnFailed,
    /// The agent returned a JSON-RPC error.
    AgentError,
    /// The agent did not answer in time.
    Timeout,
    /// Agent name not in the hub's table.
    UnknownAgent,
    /// PTY input queue full.
    InputOverflow,
    /// `epoch` does not match the session's current incarnation.
    Stale,
    /// The prompt submission ID already has different content.
    IdConflict,
    /// The hub cannot establish the receipt or safely retry the submission.
    ReceiptUnavailable,
    /// The session has a fault and refuses this action.
    Faulted,
    /// Protocol version mismatch.
    Proto,
    /// Unknown request type.
    UnknownType,
    /// Hub-side failure.
    Internal,
    /// A code this version does not know.
    #[serde(other)]
    Unknown,
}

/// An agent in the hub's table, as listed in the hello.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Agent {
    pub name: String,
    pub label: String,
}

/// Another host of the mesh and the agents its launcher knows, as listed in the hello.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Host {
    pub name: String,
    pub agents: Vec<Agent>,
}

/// How to start a PTY child.
///
/// The program is always one of the hub's configured shells, never a path the client
/// names. The hub executes the shell's first configured path that exists and is
/// executable, checked again at every spawn, and gives the child `argv` with `argv[0]`
/// replaced by that path. `argv[0]` is neither executed nor looked up; clients send the
/// shell's name there. `argv[1..]` go to the shell unchanged, for example
/// `["-c", cmd]`. When `argv` has a single item, the hub appends the shell's configured
/// `args` instead, which start it as an interactive shell.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnPty {
    /// 1..=256 items, at most 256 KiB in total.
    pub argv: Vec<String>,
    /// The name of a shell in the hub's hello `shells`, never a path. Absent means the
    /// shell the session last ran when this is a respawn, and the hub's `defaultShell`
    /// otherwise. An unknown or unavailable name gets `bad_request`
    /// "shell <name> not available".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shell: Option<String>,
    /// Absolute path.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// A sid whose live cwd takes precedence over `cwd`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd_from: Option<String>,
    /// Extra environment, at most 32 entries; cannot override keys the hub sets.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
}

/// A typed value for a session configuration option.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(untagged)]
pub enum ConfigValue {
    String(String),
    Boolean(bool),
}

impl From<ConfigValue> for Value {
    fn from(value: ConfigValue) -> Self {
        match value {
            ConfigValue::String(value) => Self::String(value),
            ConfigValue::Boolean(value) => Self::Bool(value),
        }
    }
}

/// One session configuration option to apply at startup.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConfigOption {
    pub id: String,
    pub value: ConfigValue,
}

/// A startup configuration option that could not be applied.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConfigError {
    pub id: String,
    pub value: ConfigValue,
    pub code: ErrorCode,
    pub error: String,
}

/// Validate a hub or harness task reference. An empty trimmed value clears it.
pub fn normalize_task(raw: &str) -> Result<Option<&str>, &'static str> {
    let task = raw.trim();
    if task.len() > crate::limits::TASK_MAX {
        return Err("task too long");
    }
    // Inspect the original input: trimming must not hide a trailing newline or separator.
    if raw.chars().any(|c| {
        c.is_control()
            || matches!(c, '\u{2028}' | '\u{2029}' | '\u{061c}' | '\u{200e}' | '\u{200f}'
                | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    }) {
        return Err("control character or line separator in task");
    }
    Ok((!task.is_empty()).then_some(task))
}

/// How to start an ACP agent.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawnAcp {
    /// A name from the agent table of the hub, or of `host` when that is another host.
    pub agent: String,
    /// Absolute path of an existing directory. On another host, an absolute path
    /// without NUL of at most 4096 bytes, not looked up on the hub's host.
    pub cwd: String,
    /// A name from the hello's `hosts`. Absent, or the hub's own `host`, means local.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    /// Startup options, applied sequentially in the supplied order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub config: Vec<ConfigOption>,
    /// Create a local git worktree and start the agent at its root.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "WorktreeRequest::deserialize_option"
    )]
    pub worktree: Option<WorktreeRequest>,
    /// Optional task reference for the new session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<String>,
    /// Start from a copy of another session of the agent's, on the hub's own host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fork: Option<ForkFrom>,
    /// Send no first prompt while the session is not in this mode.
    #[serde(
        default,
        rename = "firstPromptMode",
        skip_serializing_if = "Option::is_none"
    )]
    pub first_prompt_mode: Option<String>,
    /// Permission rules used only when creating a session, not when attaching.
    #[serde(
        default,
        deserialize_with = "crate::policy::deserialize_optional",
        skip_serializing_if = "Option::is_none"
    )]
    pub policy: Option<Policy>,
}

/// The conversation a new session starts with: that of `session` up to `cursor`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ForkFrom {
    /// The agent's own id of the session to copy.
    pub session: String,
    /// The `cursorId` that `session/fork` takes; its form is the agent's.
    pub cursor: String,
}

/// A branch to check out and, for a new branch, the revision to start it at.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorktreeRequest {
    pub branch: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present_string"
    )]
    pub base: Option<String>,
}

fn present_string<'de, D: serde::Deserializer<'de>>(de: D) -> Result<Option<String>, D::Error> {
    String::deserialize(de).map(Some)
}

impl WorktreeRequest {
    /// An omitted request is optional; a present one must be an object, not null
    /// or serde's positional array representation of a struct.
    pub fn deserialize_option<'de, D: serde::Deserializer<'de>>(
        de: D,
    ) -> Result<Option<Self>, D::Error> {
        use serde::de::{MapAccess, Visitor, value::MapAccessDeserializer};
        struct Object;
        impl<'de> Visitor<'de> for Object {
            type Value = WorktreeRequest;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a worktree object")
            }
            fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
                WorktreeRequest::deserialize(MapAccessDeserializer::new(map))
            }
        }
        de.deserialize_map(Object).map(Some)
    }

    pub fn valid_name(s: &str) -> bool {
        (1..=crate::limits::GIT_NAME_MAX).contains(&s.len())
            && s != "HEAD"
            && !s.starts_with('-')
            && !s.contains("..")
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._/-".contains(&c))
            && s.split('/')
                .all(|p| !p.is_empty() && !p.starts_with('.') && !p.ends_with(".lock"))
    }

    /// Both names use the same restricted grammar before they ever reach git.
    pub fn valid(&self) -> bool {
        Self::valid_name(&self.branch) && self.base.as_deref().is_none_or(Self::valid_name)
    }
}

/// The checkout made for this session, not git metadata inferred from its cwd.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedWorktree {
    pub path: String,
    pub branch: String,
    pub main_root: String,
}

/// Where a viewer's terminal stopped: honoured if `stream` matches and the ring still
/// holds `out`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Resume {
    pub stream: u64,
    pub out: u64,
}

/// The hub's facts about one session. The hub never sends `state`; the web adds it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    /// `^[A-Za-z0-9_-]{1,64}$`, the board node id.
    pub sid: String,
    pub kind: Kind,
    pub host: String,
    /// Also the incarnation id: every field named `epoch` carries this value.
    pub created_at: u64,
    /// Last Summary change (not last output byte).
    pub updated_at: u64,
    pub alive: bool,
    pub viewers: u32,
    pub cwd: String,
    pub fault: Option<Fault>,
    /// Present iff `kind` is `pty`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pty: Option<PtyFacts>,
    /// Present iff `kind` is `acp`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub acp: Option<AcpFacts>,
}

/// Session kind; pty and acp share one sid namespace.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Pty,
    Acp,
    #[serde(other)]
    Unknown,
}

/// Why a session refuses actions until the fault clears.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Fault {
    pub code: FaultCode,
    pub message: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FaultCode {
    LoadFailed,
    JournalWrite,
    #[serde(other)]
    Unknown,
}

/// PTY-specific facts.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PtyFacts {
    pub argv: Vec<String>,
    /// Absent when not alive.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    /// Absent when not alive.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fg: Option<Fg>,
    /// Absent while alive.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit: Option<Exit>,
}

/// The PTY's foreground process group.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Fg {
    pub comm: String,
    pub pgid: u32,
    /// The group is the child's own (`pgid == pid`), so nothing else is in front.
    pub leader: bool,
}

/// How a process ended. `code` and `signal` are null when unknown.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Exit {
    pub code: Option<i32>,
    pub signal: Option<i32>,
    pub reason: ExitReason,
    pub at: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExitReason {
    Exited,
    Killed,
    HubRestart,
    SpawnFailed,
    #[serde(other)]
    Unknown,
}

/// ACP-specific facts.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpFacts {
    pub agent: String,
    /// Null until `session/new`, `session/resume` or `session/load` succeeded.
    pub agent_session_id: Option<String>,
    pub revivable: bool,
    pub activity: Activity,
    /// Unresolved agent requests.
    pub pending: Vec<Pending>,
    pub last: Option<Last>,
    pub head_seq: u64,
    pub seen_seq: u64,
    pub title: Option<String>,
    /// The first line of its first prompt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brief: Option<String>,
    pub mode_id: Option<String>,
    pub config_options: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed_worktree: Option<ManagedWorktree>,
    /// Whether the cwd is a worker checkout, even after its removal. Older hubs
    /// omit this field; clients cannot assume those ACP paths belong to the owner.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_clone: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<String>,
    /// Current permission rules; an empty policy is represented by absence.
    #[serde(
        default,
        deserialize_with = "crate::policy::deserialize_optional_policy",
        skip_serializing_if = "crate::policy::optional_policy_is_empty"
    )]
    pub policy: Option<Policy>,
}

/// What is outstanding to the agent.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Activity {
    None,
    Setup,
    Turn,
    #[serde(other)]
    Unknown,
}

/// An agent request waiting for a viewer's answer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Pending {
    /// Journal seq of the announcing event.
    pub req: u64,
    pub kind: PendingKind,
    /// `toolCall.title`, or the elicitation message cut to 200 characters.
    pub title: String,
    pub ts: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PendingKind {
    Permission,
    Elicitation,
    #[serde(other)]
    Unknown,
}

/// How the last turn or setup ended.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Last {
    pub seq: u64,
    pub ts: u64,
    /// An ACP `stopReason` verbatim, or `"error"`.
    pub outcome: String,
    /// Set when `outcome` is `"error"`.
    pub error: Option<LastError>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LastError {
    pub code: String,
    pub message: String,
}

/// `ok` reply fields of `list` and `watch`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionsReply {
    pub sessions: Vec<Summary>,
}

/// `ok` reply fields of `pty.open`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PtyOpenReply {
    /// A process was spawned for this request.
    pub new: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    pub cwd: String,
    /// Present when attached to a dead session.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit: Option<Exit>,
    pub epoch: u64,
    pub stream: u64,
    pub out: u64,
    /// `replay` is the ring after the requested `out`, not a snapshot.
    pub resumed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replay: Option<String>,
}

/// The latest materialised ACP values of a session, so a card is usable even when the
/// replay was truncated. Every field is null until known; all but `protocolVersion`
/// are verbatim ACP values.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSessionInfo {
    /// From the `initialize` result.
    pub protocol_version: Option<u64>,
    /// From the `initialize` result.
    pub agent_info: Option<Value>,
    /// From the `initialize` result.
    pub agent_capabilities: Option<Value>,
    /// `agentCapabilities.promptCapabilities` of the `initialize` result.
    pub prompt_capabilities: Option<Value>,
    /// From the `initialize` result.
    pub auth_methods: Option<Value>,
    /// The session's modes, with the current mode id.
    pub modes: Option<Value>,
    /// The full current session configuration options, verbatim.
    pub config_options: Option<Value>,
    /// The last `available_commands_update`.
    pub available_commands: Option<Value>,
    /// The last `plan` update.
    pub plan: Option<Value>,
    /// The last `usage_update`.
    pub usage: Option<Value>,
}

/// `ok` reply fields of `acp.open`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpOpenReply {
    /// The session was created by this request.
    pub new: bool,
    pub summary: Summary,
    pub session: AcpSessionInfo,
    /// The head seq the replay runs up to.
    pub head: u64,
    /// The first seq the replay covers.
    pub from: u64,
    /// The replay starts from seq 1 and the client must drop what it holds.
    pub reset: bool,
    /// Failed startup options, in the order they were attempted.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub config_errors: Vec<ConfigError>,
}

/// `ok` reply fields of `pty.capture`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CaptureReply {
    pub text: String,
}
