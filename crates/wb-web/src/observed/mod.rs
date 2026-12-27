//! The registry of observed sessions (design §3.8.3): records of agent sessions built
//! from the hook events that hosts send, kept in memory and in `observed.json`.

pub mod closing;
mod look;
mod normalize;
mod place;
mod status;
mod wake;
mod word;
mod work;

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::io;
use std::ops::Bound::{Included, Unbounded};
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use anyhow::{Context, Result};
use serde::{Deserialize, Deserializer, Serialize, de};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::broadcast;
use wb_proto::hub::normalize_task;
use wb_proto::state::State;

use crate::number::{Number, Numbers};
use crate::queue::{self, Job};
use crate::util::{atomic_write, now_ms};
use look::Seen;
pub(crate) use look::{OwnFile, started};
use normalize::{Event, Reported, Starts, normalize};
pub(crate) use normalize::{excerpt, valid_session_id};
use place::Places;
pub(crate) use place::{WorksIn, place};
use status::closed;
pub(crate) use status::{Is, SKEW, Status};
use word::Word;
pub(crate) use word::{For, Is as TaskIs, Said, Says, Task};
pub(crate) use work::Work;

pub const OBS_SESSIONS_MAX: usize = 256;
pub const OBS_TEXT_MAX: usize = 2 << 10;
pub const OBS_TAIL: usize = 20;
pub const OBS_BACKGROUND: usize = 20;
/// Of how many background tasks a record knows the age: more than it shows, as one not
/// shown now may be at the next stop.
const OBS_BACKGROUND_SEEN: usize = 256;
/// How many calls that start a worker a session is remembered to run at once.
const OBS_STARTING: usize = 32;
/// How many open permissions of a session are remembered.
const OBS_ASKS: usize = 16;
pub const OBS_SWEEP: Duration = Duration::from_secs(10);
pub const OBS_SAVE_EVERY: Duration = Duration::from_secs(5);
pub const OBS_SILENT_END: Duration = Duration::from_secs(12 * 3600);
pub const OBS_ENDED_KEEP: Duration = Duration::from_secs(6 * 3600);
pub const OBS_PUSH_EVERY: Duration = Duration::from_millis(500);

/// Longest title, in bytes.
const TITLE_MAX: usize = 120;
const FILE: &str = "observed.json";
const FILE_VERSION: u32 = 1;

/// What one event is, once normalised.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObsKind {
    Start,
    Prompt,
    ToolStart,
    ToolEnd,
    ToolFail,
    Permission,
    PermissionDone,
    Question,
    TurnEnd,
    SubagentStart,
    SubagentEnd,
    Note,
    End,
}

impl ObsKind {
    /// The kind a neutral event names, exactly.
    fn parse(s: &str) -> Option<ObsKind> {
        serde_json::from_value(Value::String(s.to_owned())).ok()
    }
}

/// Why a record ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EndReason {
    SessionEnd,
    ProcessGone,
    Silent,
    Replaced,
    ParentEnded,
}

/// The tool a record is running, its input as an excerpt.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Tool {
    pub name: String,
    pub input: Option<String>,
}

/// What a pending request asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PendingKind {
    Permission,
    Question,
}

/// A request that waits for the owner.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Pending {
    pub kind: PendingKind,
    pub tool: Option<String>,
    pub input: Option<String>,
    pub message: Option<String>,
    pub at: u64,
}

/// One piece of background work a session waits on.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct BackgroundTask {
    /// The harness's word for it: `shell`, `subagent`, `monitor`, `workflow`, …
    #[serde(rename = "type")]
    pub kind: String,
    pub description: Option<String>,
    /// The first stop that reported it; it started some time before.
    pub since: u64,
}

/// The work a session left running in the background, as its last stop reported it.
/// Nothing says when a task ends, so it is a claim about `at`, not about now.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Background {
    pub at: u64,
    /// All of it is other agents' work: subagents and workflows.
    pub agents_only: bool,
    pub total: usize,
    /// The first [`OBS_BACKGROUND`] of them.
    pub tasks: Vec<BackgroundTask>,
}

/// How many of each a record has seen.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    pub events: u64,
    pub prompts: u64,
    pub tools: u64,
    pub tool_failures: u64,
    pub subagents: u64,
}

/// One event in a record's tail.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TailLine {
    pub at: u64,
    pub kind: ObsKind,
    pub text: String,
}

/// How the owner can open the agent's existing terminal.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum Attach {
    Claude { id: String },
    Tmux { socket: String, pane: u32 },
}

impl Attach {
    pub fn valid(&self) -> bool {
        match self {
            Self::Claude { id } => {
                id.len() == 8
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            }
            Self::Tmux { socket, pane } => {
                (2..=201).contains(&socket.len())
                    && socket.starts_with('/')
                    && !socket.contains("..")
                    && socket.bytes().all(|b| {
                        b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-')
                    })
                    && *pane <= 999_999
            }
        }
    }

    /// Revalidate at the command boundary, including records loaded from disk.
    pub fn address(&self, host: &str) -> Option<String> {
        if !(1..=64).contains(&host.len())
            || host.contains("..")
            || !host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
            || !self.valid()
        {
            return None;
        }
        Some(match self {
            Self::Claude { id } => format!("{host}:claude:{id}"),
            Self::Tmux { socket, pane } => format!("{host}:tmux:{pane}:{socket}"),
        })
    }
}

/// The entry of another session that a session started from.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkedFrom {
    /// The record of that session, which may be gone.
    pub observed: String,
    /// The entry's `key` in its tree, and what its row says.
    pub node: String,
    pub summary: String,
}

/// One observed session, as the API shows it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedSession {
    pub id: String,
    /// Its place among all agents, and that as one says it ([`crate::number`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spoken: Option<String>,
    pub key: String,
    pub host: String,
    pub harness: String,
    pub session_id: String,
    pub parent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from: Option<ForkedFrom>,
    pub agent_type: Option<String>,
    pub wb_session: Option<String>,
    #[serde(default)]
    pub attach: Option<Attach>,
    pub pid: Option<u32>,
    pub transcript_path: Option<String>,
    pub cwd: Option<String>,
    pub project_root: Option<String>,
    pub project: String,
    #[serde(default, deserialize_with = "de_metadata")]
    pub repo_root: Option<String>,
    #[serde(default, deserialize_with = "de_metadata")]
    pub repo: Option<String>,
    #[serde(default, deserialize_with = "de_metadata")]
    pub worktree: Option<String>,
    #[serde(default, deserialize_with = "de_metadata")]
    pub branch: Option<String>,
    /// Where a worker works, by the folders its calls name; known on this host only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub works_in: Option<WorksIn>,
    pub model: Option<String>,
    pub permission_mode: Option<String>,
    #[serde(
        default,
        deserialize_with = "de_task",
        skip_serializing_if = "Option::is_none"
    )]
    pub task: Option<String>,
    pub title: String,
    #[serde(deserialize_with = "de_state")]
    pub state: State,
    pub started_at: u64,
    pub last_at: u64,
    pub ended_at: Option<u64>,
    pub end_reason: Option<EndReason>,
    pub tool: Option<Tool>,
    /// What the turn that runs did last, or is doing: the headline of its newest call.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doing: Option<String>,
    pub pending: Option<Pending>,
    /// Set only between turns, and only while some is known of.
    #[serde(default)]
    pub background: Option<Background>,
    pub last_prompt: Option<String>,
    pub last_message: Option<String>,
    pub counts: Counts,
    pub tail: Vec<TailLine>,
    /// What a list says of it: worked out anew at each event and each look at the host.
    #[serde(default)]
    pub status: Option<Status>,
    /// The project it leads, by its hook at the end of a turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leads: Option<String>,
    /// It led a project and ended without a closing record, and its owner has not seen it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub lost: bool,
}

impl ObservedSession {
    /// A record that knows nothing yet but whose it is.
    pub(crate) fn blank(
        host: &str,
        harness: &str,
        session_id: &str,
        agent: Option<&str>,
        at: u64,
    ) -> Self {
        let top = format!("{host}/{harness}/{session_id}");
        // Neither id holds a `/`, so no two records share a key.
        let key = agent.map_or_else(|| top.clone(), |a| format!("{top}/{a}"));
        Self {
            id: id_of(&key),
            number: None,
            spoken: None,
            key,
            host: host.to_owned(),
            harness: harness.to_owned(),
            session_id: session_id.to_owned(),
            parent: agent.map(|_| id_of(&top)),
            forked_from: None,
            agent_type: None,
            wb_session: None,
            attach: None,
            pid: None,
            transcript_path: None,
            cwd: None,
            project_root: None,
            repo_root: None,
            repo: None,
            worktree: None,
            branch: None,
            works_in: None,
            project: String::new(),
            model: None,
            permission_mode: None,
            task: None,
            title: String::new(),
            state: State::Idle,
            started_at: at,
            last_at: at,
            ended_at: None,
            end_reason: None,
            tool: None,
            doing: None,
            pending: None,
            background: None,
            last_prompt: None,
            last_message: None,
            counts: Counts::default(),
            tail: Vec::new(),
            status: None,
            leads: None,
            lost: false,
        }
    }

    /// A reported parent does not make a session a harness subagent.
    pub fn is_top_level(&self) -> bool {
        self.key.split('/').nth(3).is_none()
    }

    pub(crate) fn turn_is_over(&self) -> bool {
        matches!(self.state, State::Done | State::Idle | State::Background)
    }

    fn set_number(&mut self, number: Option<Number>) {
        self.number = number.as_ref().map(Number::to_string);
        self.spoken = number.as_ref().map(Number::spoken);
    }
}

/// Persisted metadata is untrusted too; invalid optional fields do not lose a record.
fn de_metadata<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    let value = Value::deserialize(d)?;
    Ok(value
        .as_str()
        .filter(|s| s.len() <= OBS_TEXT_MAX)
        .map(str::to_owned))
}

/// Ignore a malformed field; only a valid empty string can clear the stored reference.
fn read_task(value: Value) -> Option<Option<String>> {
    let Value::String(task) = value else {
        return None;
    };
    if task.len() > OBS_TEXT_MAX {
        return None;
    }
    Some(match normalize_task(&task).ok()? {
        Some(text) if text.len() == task.len() => Some(task),
        trimmed => trimmed.map(str::to_owned),
    })
}

fn de_task<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Ok(read_task(Value::deserialize(d)?).flatten())
}

/// `State` by its §3.4.6 name; wb-proto only serialises it.
fn de_state<'de, D: Deserializer<'de>>(d: D) -> Result<State, D::Error> {
    Ok(match String::deserialize(d)?.as_str() {
        "idle" => State::Idle,
        "running" => State::Running,
        "waiting_permission" => State::WaitingPermission,
        "waiting_input" => State::WaitingInput,
        "background" => State::Background,
        "done" => State::Done,
        "error" => State::Error,
        "exited" => State::Exited,
        "detached" => State::Detached,
        other => return Err(de::Error::custom(format!("unknown state {other}"))),
    })
}

/// What changed since the last `drain`.
#[derive(Clone)]
pub enum Change {
    Upsert(Box<ObservedSession>),
    Gone { id: String, key: String },
}

/// Changes a slow subscriber may fall behind by before it lags.
const CHANGES_CAPACITY: usize = 1024;

/// The registry and the broadcast of its changes; present when web.json has `api`.
#[derive(Clone)]
pub struct Observed {
    pub registry: Registry,
    pub changes: broadcast::Sender<Change>,
}

impl Observed {
    /// Loads the registry from `state_dir`, which is created if need be.
    pub fn load(state_dir: &Path, host: &str, numbers: Arc<Numbers>) -> Result<Observed> {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(state_dir)
            .with_context(|| format!("cannot create {}", state_dir.display()))?;
        Ok(Observed {
            registry: Registry::load(state_dir, host, Path::new("/proc"), now_ms(), numbers),
            changes: broadcast::channel(CHANGES_CAPACITY).0,
        })
    }
}

/// Where a record is in its turn.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Turn {
    #[default]
    None,
    Running,
    Ended,
}

/// A permission that is asked for, and the calls it can be of: none when it is not known.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Ask {
    pending: Pending,
    calls: Vec<String>,
}

/// What the fold keeps beyond the API record; saved with it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Facts {
    pid_start: Option<u64>,
    turn: Turn,
    /// The title came from a prompt, or from whoever started this subagent.
    titled: bool,
    /// The name is the one its harness or its owner gave it: nothing weaker replaces it.
    #[serde(default)]
    named: bool,
    /// It began a call, which may never have been reported as over.
    #[serde(default)]
    called: bool,
    /// The type is the harness's own. A reporter may send what a worker is for in the
    /// type's place, so once the type is known no event replaces it.
    #[serde(default)]
    typed: bool,
    /// The parent is the one that started this worker, not only the session it is in.
    #[serde(default)]
    placed: bool,
    /// Its calls that start a worker, until that worker reports: those of this turn, and
    /// those whose result has named the worker.
    #[serde(default)]
    calls: Vec<Call>,
    /// When each background task of the last stop was first reported, by its id: a task
    /// keeps its age over the turns taken while it runs.
    #[serde(default)]
    background_seen: BTreeMap<String, u64>,
    /// The ids of the tasks that `background` lists, in its order.
    #[serde(default)]
    background_ids: Vec<String>,
    /// Why the last turn failed.
    #[serde(default)]
    failed: Option<String>,
    /// What `status` is about.
    #[serde(default)]
    about: String,
    #[serde(default)]
    word: Word,
    /// When Workbench told it something of late.
    #[serde(default)]
    woken: Vec<u64>,
    /// When `status` was first seen to be about this, which `since` can be long before.
    #[serde(default)]
    stands: u64,
    /// The coordinator was told of this stall.
    #[serde(default)]
    reported: bool,
    /// As in [`status::Found`].
    #[serde(skip)]
    wrong: String,
    #[serde(skip)]
    there: Option<String>,
    #[serde(default)]
    places: Places,
    /// Oldest first. The newest is the one that is shown.
    #[serde(default)]
    asks: Vec<Ask>,
    #[serde(skip)]
    work: Work,
}

impl Facts {
    /// Takes away the permissions that an event shows to be answered, which can name a call
    /// and its tool. In doubt one stays, until the turn is over.
    fn settle(&mut self, kind: ObsKind, call: Option<&String>, tool: Option<&Tool>) {
        match kind {
            // These can be of a call that runs beside the one that asks.
            ObsKind::Note | ObsKind::Permission | ObsKind::Question | ObsKind::ToolStart => {}
            ObsKind::PermissionDone if call.is_none() && tool.is_none() => {
                if self.asks.len() == 1 {
                    self.asks.clear();
                }
            }
            ObsKind::ToolEnd | ObsKind::ToolFail | ObsKind::PermissionDone => self.over(call, tool),
            _ => self.asks.clear(),
        }
    }

    /// A call is over, so nothing is asked for it any more.
    fn over(&mut self, call: Option<&String>, tool: Option<&Tool>) {
        let of = |a: &Ask| call.is_some_and(|c| a.calls.contains(c));
        if self.asks.iter().any(of) {
            self.asks.retain_mut(|a| {
                let asked = of(a);
                a.calls.retain(|c| Some(c) != call);
                !asked || !a.calls.is_empty()
            });
            return;
        }
        let same = |a: &Ask| {
            let (Some(asked), Some(t)) = (&a.pending.tool, tool) else {
                return false;
            };
            a.calls.is_empty() && *asked == t.name && a.pending.input == t.input
        };
        if let Some(i) = self.asks.iter().position(same) {
            self.asks.remove(i);
        }
    }

    /// The turn of `s` is over; `held` when a hook had held it back.
    fn turn_over(
        &mut self,
        s: &mut ObservedSession,
        text: Option<String>,
        failed: Option<String>,
        (background, held): (Vec<Reported>, bool),
        at: u64,
    ) {
        self.turn = Turn::Ended;
        self.work.turn(at);
        self.word.end(held, at);
        s.tool = None;
        if text.is_some() {
            s.last_message = text;
        }
        self.failed = failed;
        self.background_ids = (background.iter())
            .take(OBS_BACKGROUND)
            .map(|t| t.id.clone())
            .collect();
        let seen = std::mem::take(&mut self.background_seen);
        for t in background.iter().take(OBS_BACKGROUND_SEEN) {
            let since = seen.get(&t.id).copied().unwrap_or(at);
            self.background_seen.insert(t.id.clone(), since);
        }
        s.background = (!background.is_empty()).then(|| Background {
            at,
            agents_only: (background.iter())
                .all(|t| matches!(t.kind.as_str(), "subagent" | "workflow")),
            total: background.len(),
            tasks: (background.into_iter())
                .take(OBS_BACKGROUND)
                .map(|t| BackgroundTask {
                    since: self.background_seen[&t.id],
                    kind: t.kind,
                    description: t.description,
                })
                .collect(),
        });
    }
}

/// A call that starts a worker.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Call {
    description: String,
    agent_type: Option<String>,
    /// The worker, once the call's result has named it.
    agent: Option<String>,
}

/// A record and its facts, saved as one flat object.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Entry {
    #[serde(flatten)]
    s: ObservedSession,
    #[serde(flatten)]
    facts: Facts,
}

impl Entry {
    fn is_live(&self) -> bool {
        self.s.ended_at.is_none()
    }

    /// Recomputes `project`, the fallback title and `state`; background work is dropped
    /// once the turn that left it is no longer the last thing that happened.
    fn refresh(&mut self) {
        let s = &mut self.s;
        if self.facts.turn != Turn::Ended {
            self.facts.failed = None;
            s.background = None;
        }
        if self.facts.turn != Turn::Running {
            s.doing = None;
            // What a result has named can still report.
            self.facts.calls.retain(|c| c.agent.is_some());
        }
        s.project = s
            .project_root
            .as_deref()
            .or(s.cwd.as_deref())
            .map_or_else(|| "(no cwd)".to_owned(), basename);
        if !self.facts.titled {
            s.title = excerpt(
                &s.agent_type
                    .clone()
                    .unwrap_or_else(|| format!("{} · {}", s.harness, s.project)),
                TITLE_MAX,
            );
        }
        self.s.state = derive(&self.s, self.facts.turn);
    }

    /// Takes a title over a weaker one: its own `name`, or else words that stand for it.
    fn entitle(&mut self, title: &str, name: bool) -> bool {
        let title = excerpt(title, TITLE_MAX);
        if title.is_empty() || !name && self.facts.named {
            return false;
        }
        let changed = self.s.title != title;
        self.s.title = title;
        self.facts.titled = true;
        self.facts.named |= name;
        changed
    }

    fn set_type(&mut self, kind: Option<String>) -> bool {
        let Some(kind) = kind.filter(|k| !k.is_empty()) else {
            return false;
        };
        self.facts.typed = true;
        let changed = self.s.agent_type.as_ref() != Some(&kind);
        self.s.agent_type = Some(kind);
        changed
    }
}

fn basename(path: &str) -> String {
    Path::new(path)
        .file_name()
        .map_or_else(|| path.to_owned(), |n| n.to_string_lossy().into_owned())
}

/// §3.8.3 State, first match wins.
fn derive(s: &ObservedSession, turn: Turn) -> State {
    match (&s.ended_at, &s.pending, turn) {
        (Some(_), _, _) => State::Exited,
        (_, Some(p), _) if p.kind == PendingKind::Permission => State::WaitingPermission,
        (_, Some(_), _) => State::WaitingInput,
        (_, _, Turn::Running) => State::Running,
        (_, _, Turn::Ended) if s.background.is_some() => State::Background,
        (_, _, Turn::Ended) => State::Done,
        _ => State::Idle,
    }
}

/// `"o_"` and the first 16 hex digits of sha256(`key`).
pub(crate) fn id_of(key: &str) -> String {
    let digest = Sha256::digest(key.as_bytes());
    let hex: String = digest[..8].iter().map(|b| format!("{b:02x}")).collect();
    format!("o_{hex}")
}

/// Whether a session that stops is to be asked how things stand, and whether it said
/// something before that could still hold.
#[derive(Debug, Default, PartialEq, Serialize)]
pub struct Stops {
    pub asks: bool,
    pub again: bool,
    /// Its closing record is saved and nothing of it runs: it is over.
    pub ends: bool,
}

/// The key of the record an event of `host` is about, and what it says.
fn read(host: &str, event: Value, now_ms: u64) -> Result<(String, Envelope, Event), String> {
    let Value::Object(mut body) = event else {
        return Err("bad event".into());
    };
    let env = Envelope::read(&mut body, now_ms);
    let harness = match body.get("harness").and_then(Value::as_str) {
        Some(h) if valid_harness(h) => h,
        _ => return Err("bad harness".into()),
    };
    let Some(Value::Object(payload)) = body.get("payload") else {
        return Err("bad event".into());
    };
    let ev = normalize(harness, payload)?;
    let key = match &ev.agent_id {
        Some(agent) => format!("{host}/{harness}/{}/{agent}", ev.session_id),
        None => format!("{host}/{harness}/{}", ev.session_id),
    };
    Ok((key, env, ev))
}

/// The optional envelope metadata of an event.
struct Envelope {
    at: u64,
    parent: Option<Value>,
    wb_session: Option<String>,
    /// Outer `None` leaves the task alone; `Some(None)` clears it.
    task: Option<Option<String>>,
    attach: Option<Attach>,
    pid: Option<u32>,
    pid_start: Option<u64>,
    project_root: Option<String>,
    git_metadata_present: bool,
    repo_root: Option<String>,
    repo: Option<String>,
    worktree: Option<String>,
    branch: Option<String>,
}

impl Envelope {
    fn read(body: &mut Map<String, Value>, now_ms: u64) -> Self {
        let task = body.remove("task").and_then(read_task);
        let parent = body.remove("parent");
        let str_of = |k: &str| body.get(k).and_then(Value::as_str);
        Self {
            // Never later than this clock: a sender cannot date its records ahead of
            // the others'.
            at: body
                .get("at")
                .and_then(Value::as_u64)
                .map_or(now_ms, |at| at.min(now_ms)),
            parent,
            wb_session: str_of("wbSession")
                .filter(|s| crate::util::sanitize_sid(s) == *s && !s.is_empty())
                .map(str::to_owned),
            task,
            attach: body
                .get("attach")
                .and_then(|v| Attach::deserialize(v).ok())
                .filter(Attach::valid),
            pid: body
                .get("pid")
                .and_then(Value::as_u64)
                .filter(|p| (1..=i32::MAX as u64).contains(p))
                .map(|p| p as u32),
            pid_start: body.get("pidStart").and_then(Value::as_u64),
            project_root: str_of("projectRoot").map(|s| excerpt(s, OBS_TEXT_MAX)),
            git_metadata_present: ["repoRoot", "repo", "worktree", "branch"]
                .iter()
                .any(|key| body.contains_key(*key)),
            // Reject oversized metadata rather than turn it into a different name.
            repo_root: str_of("repoRoot")
                .filter(|s| s.len() <= OBS_TEXT_MAX)
                .map(str::to_owned),
            repo: str_of("repo")
                .filter(|s| s.len() <= OBS_TEXT_MAX)
                .map(str::to_owned),
            worktree: str_of("worktree")
                .filter(|s| s.len() <= OBS_TEXT_MAX)
                .map(str::to_owned),
            branch: str_of("branch")
                .filter(|s| s.len() <= OBS_TEXT_MAX)
                .map(str::to_owned),
        }
    }
}

/// Whether `harness` matches `^[a-z0-9-]{1,32}$`.
fn valid_harness(s: &str) -> bool {
    (1..=32).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// The ids of all sessions that have a live one below them, at any depth.
pub(crate) fn above_live<'a>(
    all: impl Iterator<Item = &'a ObservedSession> + Clone,
) -> HashSet<&'a str> {
    let by_id: HashMap<&str, &ObservedSession> = all.clone().map(|s| (s.id.as_str(), s)).collect();
    let mut above = HashSet::new();
    for s in all.filter(|s| s.ended_at.is_none()) {
        let mut at = s;
        while let Some(up) = at.parent.as_deref()
            && above.insert(up)
            && let Some(next) = by_id.get(up)
        {
            at = next;
        }
    }
    above
}

/// The keys of the session a report names as `parent` and of its helper, if it names one.
/// The reporting token may only name a parent on its own host.
fn read_parent(host: &str, value: &Value) -> Option<(String, Option<String>)> {
    let parent = value.as_object()?;
    if parent.get("host").is_some_and(|v| v.as_str() != Some(host)) {
        return None;
    }
    let harness = parent
        .get("harness")?
        .as_str()
        .filter(|h| valid_harness(h))?;
    let sid = parent
        .get("session_id")?
        .as_str()
        .filter(|s| valid_session_id(s))?;
    let top = format!("{host}/{harness}/{sid}");
    let helper = (parent.get("agent_id").and_then(Value::as_str))
        .filter(|a| valid_session_id(a))
        .map(|a| format!("{top}/{a}"));
    Some((top, helper))
}

#[derive(Default)]
struct Inner {
    /// By key, so a parent sorts right before its subagents.
    records: BTreeMap<String, Entry>,
    /// Keys changed since the last drain.
    changed: BTreeSet<String>,
    /// Keys dropped since the last drain, with their ids.
    gone: BTreeMap<String, String>,
    /// Keys a drain or a listing has given out: only these are reported when dropped,
    /// so records that come and go between two drains cost a stream nothing.
    told: BTreeSet<String>,
    unsaved: bool,
    numbers: Arc<Numbers>,
    seen: Seen,
}

impl Inner {
    fn touch(&mut self, key: &str) {
        // A record that comes back before its drop was reported is still one a stream
        // may hold.
        if self.gone.remove(key).is_some() {
            self.told.insert(key.to_owned());
        }
        self.changed.insert(key.to_owned());
        self.unsaved = true;
    }

    fn drop_record(&mut self, key: &str) {
        if let Some(e) = self.records.remove(key) {
            self.changed.remove(key);
            if self.told.remove(key) {
                self.gone.insert(key.to_owned(), e.s.id);
            }
            self.unsaved = true;
        }
    }

    /// The record of `host` to drop first: its oldest ended one, one that a live one is
    /// below only after the others, else its live one quiet longest.
    fn victim(&self, host: &str) -> Option<String> {
        let above = above_live(self.records.values().map(|e| &e.s));
        let of_host = || self.records.iter().filter(|(_, e)| e.s.host == host);
        let ended = of_host()
            .filter_map(|(k, e)| {
                e.s.ended_at
                    .map(|t| (above.contains(e.s.id.as_str()), t, k))
            })
            .min();
        ended
            .map(|(_, _, k)| k)
            .or_else(|| of_host().map(|(k, e)| (e.s.last_at, k)).min().map(|m| m.1))
            .cloned()
    }

    /// Drops records of `host` until it has at most `max`. A host makes room among
    /// its own records only, so one that sends a flood loses nothing but its own.
    fn shrink(&mut self, host: &str, max: usize) {
        let mut held = self.records.values().filter(|e| e.s.host == host).count();
        while held > max
            && let Some(k) = self.victim(host)
        {
            self.drop_record(&k);
            held -= 1;
        }
    }

    fn find_id(&self, id: &str) -> Option<&Entry> {
        self.records.values().find(|e| e.s.id == id)
    }

    fn accepts_parent<'a>(&'a self, id: &str, mut parent: &'a str) -> bool {
        // Missing parents are allowed. Bound the walk even if the saved file had a cycle.
        for _ in 0..=self.records.len() {
            if parent == id {
                return false;
            }
            let Some(next) = self.find_id(parent).and_then(|e| e.s.parent.as_deref()) else {
                return true;
            };
            parent = next;
        }
        false
    }

    /// Ends the live record `key`, and with a top-level one its live subagents. A thread
    /// that Codex kept no file of and that used no tool is dropped with that: its app
    /// starts such ones for itself, for a title or the like.
    fn end(&mut self, key: &str, reason: EndReason, at: u64) {
        let Some(e) = self.records.get_mut(key).filter(|e| e.is_live()) else {
            return;
        };
        e.s.ended_at = Some(at);
        e.s.end_reason = Some(reason);
        e.s.pending = None;
        e.s.tool = None;
        e.facts.turn = Turn::None;
        e.facts.work.open.clear();
        e.facts.asks.clear();
        e.refresh();
        let top = e.s.is_top_level();
        let worked = e.facts.called || e.s.counts.tools + e.s.counts.subagents > 0;
        let passing = top && e.s.harness == "codex" && e.s.transcript_path.is_none() && !worked;
        self.touch(key);
        if passing {
            self.drop_record(key);
        } else if top {
            let prefix = format!("{key}/");
            let children: Vec<String> = self
                .records
                .range::<str, _>((Included(prefix.as_str()), Unbounded))
                .take_while(|(k, _)| k.starts_with(&prefix))
                .filter(|(_, c)| c.is_live())
                .map(|(k, _)| k.clone())
                .collect();
            for k in children {
                self.end(&k, EndReason::ParentEnded, at);
            }
        }
    }

    /// A session was stopped from outside.
    fn lose(&mut self, key: &str) {
        if let Some(e) = self.records.get_mut(key) {
            let finished = e.facts.word.now().is_some_and(|w| w.note.is_some());
            e.s.lost = e.s.leads.is_some() && !finished;
        }
    }

    fn apply(&mut self, host: &str, harness: &str, env: Envelope, mut ev: Event) {
        let top_key = format!("{host}/{harness}/{}", ev.session_id);
        let parent_key = ev.agent_id.is_some().then(|| top_key.clone());
        let mut blank = ObservedSession::blank(
            host,
            harness,
            &ev.session_id,
            ev.agent_id.as_deref(),
            env.at,
        );
        let key = blank.key.clone();
        let at = env.at;
        let new = !self.records.contains_key(&key);
        if new {
            // Claude Code sends a stop without a type, and nothing else, for what it does
            // by itself, such as shortening a conversation: that is no worker.
            let typed = ev.agent_type.as_ref().is_some_and(|t| !t.is_empty());
            if ev.kind == ObsKind::SubagentEnd && !typed {
                return;
            }
            self.shrink(host, OBS_SESSIONS_MAX - 1);
            // One that comes back can by now be above its own session.
            let fits = |p: &String| self.accepts_parent(&blank.id, p);
            blank.parent = blank.parent.take().filter(fits);
            let facts = Facts::default();
            self.records.insert(key.clone(), Entry { s: blank, facts });
        }
        if let Some(value) = &env.parent {
            self.take_parent(host, &top_key, &key, value);
        }
        if let Some(agent) = ev.agent_id.as_deref().filter(|_| new) {
            self.meet(&top_key, &key, agent, ev.agent_type.as_deref());
        }
        let Some(e) = self.records.get_mut(&key) else {
            return;
        };
        if ev.prompt_notice && e.s.pending.is_some() {
            ev.kind = ObsKind::Note;
        }
        let s = &mut e.s;
        // A report can come late.
        s.last_at = s.last_at.max(at);
        s.counts.events += 1;
        e.facts.work.heard(at);
        let take = |slot: &mut Option<String>, v: Option<String>| {
            if v.is_some() {
                *slot = v;
            }
        };
        take(&mut s.cwd, ev.cwd);
        take(&mut s.transcript_path, ev.transcript_path);
        take(&mut s.model, ev.model);
        take(&mut s.permission_mode, ev.permission_mode);
        if !e.facts.typed {
            take(&mut s.agent_type, ev.agent_type);
        }
        // A worker without a parent would pass for the agent that the hub runs.
        if key == top_key || s.parent.is_some() {
            take(&mut s.wb_session, env.wb_session);
        }
        if let Some(task) = env.task {
            s.task = task;
        }
        take(&mut s.project_root, env.project_root);
        // Reporters send a complete set; older events without any keys retain it.
        if env.git_metadata_present {
            s.repo_root = env.repo_root;
            s.repo = env.repo;
            s.worktree = env.worktree;
            s.branch = env.branch;
        }
        if env.attach.is_some() {
            s.attach = env.attach;
        }
        if env.pid.is_some() {
            // The work ran under the process that is gone.
            if (s.pid, e.facts.pid_start) != (env.pid, env.pid_start) {
                s.background = None;
                e.facts.work.open.clear();
            }
            s.pid = env.pid;
            e.facts.pid_start = env.pid_start;
        }
        if ev.kind != ObsKind::End && s.ended_at.is_some() {
            s.ended_at = None;
            s.end_reason = None;
            s.lost = false;
        }
        if !matches!(ev.kind, ObsKind::Note | ObsKind::Permission) {
            e.facts.settle(ev.kind, ev.call.as_ref(), ev.tool.as_ref());
            s.pending = e.facts.asks.last().map(|a| a.pending.clone());
        }
        // Its owner closes it, or it goes on under another number, with another word.
        let cut = ev.kind == ObsKind::End && ev.tail == "other";
        let mut end = false;
        match ev.kind {
            ObsKind::Start | ObsKind::Note => {}
            // A call that was refused does not run, and nothing else says that it is over.
            ObsKind::PermissionDone if ev.call.is_some() => {
                e.facts.work.end(ev.call.as_deref(), at);
            }
            ObsKind::PermissionDone => {}
            ObsKind::Prompt => {
                e.facts.turn = Turn::Running;
                e.facts.work.turn(at);
                e.facts.word.begin(at);
                s.counts.prompts += 1;
                if !e.facts.titled
                    && let Some(line) = ev
                        .text
                        .as_deref()
                        .and_then(|t| t.lines().map(str::trim).find(|l| !l.is_empty()))
                {
                    s.title = excerpt(line, TITLE_MAX);
                    e.facts.titled = true;
                }
                s.last_prompt = ev.text;
                s.doing = None;
            }
            ObsKind::ToolStart => {
                e.facts.called = true;
                if let Some(t) = &ev.tool {
                    let (tool, label) = (t.name.clone(), ev.doing.clone());
                    e.facts.work.start(ev.call, tool, label, at);
                }
                s.tool = ev.tool;
                s.doing = ev.doing;
                if e.facts.turn != Turn::Running {
                    e.facts.word.resume(at);
                }
                e.facts.turn = Turn::Running;
            }
            ObsKind::ToolEnd | ObsKind::ToolFail => {
                s.tool = None;
                e.facts.work.end(ev.call.as_deref(), at);
                s.counts.tools += 1;
                if ev.kind == ObsKind::ToolFail {
                    s.counts.tool_failures += 1;
                }
                if ev.hands_back {
                    take(&mut s.last_message, ev.text);
                    end = true;
                }
            }
            ObsKind::Permission | ObsKind::Question => {
                let permission = ev.kind == ObsKind::Permission;
                let calls = match ev.call {
                    Some(call) => vec![call],
                    None => {
                        let tool = ev.tool.as_ref().map(|t| t.name.as_str());
                        e.facts.work.asking(tool, ev.doing.as_deref())
                    }
                };
                let pending = Pending {
                    kind: if permission {
                        PendingKind::Permission
                    } else {
                        PendingKind::Question
                    },
                    tool: ev.tool.as_ref().map(|t| t.name.clone()),
                    input: ev.tool.and_then(|t| t.input),
                    message: ev.text,
                    at,
                };
                if permission {
                    if e.facts.asks.len() == OBS_ASKS {
                        e.facts.asks.remove(0);
                    }
                    e.facts.asks.push(Ask {
                        pending: pending.clone(),
                        calls,
                    });
                }
                // A question is kept nowhere else, so a permission waits behind it.
                let question = |p: &Pending| p.kind == PendingKind::Question;
                if !permission || !s.pending.as_ref().is_some_and(question) {
                    s.pending = Some(pending);
                }
            }
            ObsKind::TurnEnd => {
                let left = (ev.background, ev.held);
                e.facts.turn_over(s, ev.text, ev.failed, left, at);
            }
            ObsKind::SubagentStart => e.facts.turn = Turn::Running,
            ObsKind::SubagentEnd => {
                take(&mut s.last_message, ev.text);
                end = true;
            }
            ObsKind::End => end = true,
        }
        s.tail.push(TailLine {
            at,
            kind: ev.kind,
            text: ev.tail,
        });
        if s.tail.len() > OBS_TAIL {
            let extra = s.tail.len() - OBS_TAIL;
            s.tail.drain(..extra);
        }
        e.refresh();
        if e.s.number.is_none() {
            self.number(&key);
        }
        if let Some(starts) = ev.starts {
            let over = starts.agent.clone().filter(|_| starts.completed);
            self.call(&top_key, &key, ev.kind, starts);
            if let Some(agent) = over {
                self.end(&format!("{top_key}/{agent}"), EndReason::SessionEnd, at);
            }
        }
        if let Some(agent) = ev.stops {
            self.end(&format!("{top_key}/{agent}"), EndReason::SessionEnd, at);
        }
        let Some(e) = self.records.get_mut(&key) else {
            return;
        };
        // Codex holds several threads side by side in one process, and says itself when one
        // of them is over.
        let alone = harness != "codex";
        let replaces = (alone && ev.kind == ObsKind::Start && e.s.is_top_level())
            .then(|| e.s.pid.zip(e.facts.pid_start))
            .flatten();
        self.touch(&key);
        if end {
            self.end(&key, EndReason::SessionEnd, at);
        }
        if cut {
            self.lose(&key);
        }
        if let Some((pid, start)) = replaces {
            let old: Vec<String> = self
                .records
                .iter()
                .filter(|(k, o)| {
                    **k != key
                        && o.is_live()
                        && o.s.is_top_level()
                        && o.s.host == host
                        && o.s.harness == harness
                        && o.s.pid == Some(pid)
                        && o.facts.pid_start == Some(start)
                })
                .map(|(k, _)| k.clone())
                .collect();
            for k in old {
                self.end(&k, EndReason::Replaced, at);
            }
        }
        if let Some(pk) = parent_key
            && let Some(p) = self.records.get_mut(&pk)
        {
            p.s.last_at = p.s.last_at.max(at);
            if ev.kind == ObsKind::SubagentStart {
                p.s.counts.subagents += 1;
            }
            self.touch(&pk);
        }
    }

    /// Gives the record `key` and the helpers above it that have none their numbers, from
    /// the top down, as a number starts with that of the parent.
    fn number(&mut self, key: &str) {
        let mut line = vec![key.to_owned()];
        while let Some(up) = (line.last().and_then(|k| self.records.get(k)))
            .and_then(|e| self.find_id(e.s.parent.as_deref()?))
            .filter(|e| !e.s.is_top_level() && e.s.number.is_none() && !line.contains(&e.s.key))
        {
            line.push(up.s.key.clone());
        }
        for key in line.iter().rev() {
            if let Some(e) = self.records.get_mut(key) {
                e.s.set_number(self.numbers.observed(&e.s));
                self.touch(key);
            }
        }
    }

    /// Takes the `parent` that a report names. For a main session the first valid one
    /// stays; a worker can only be told which agent of its own session started it.
    fn take_parent(&mut self, host: &str, top: &str, key: &str, value: &Value) {
        let Some((session, helper)) = read_parent(host, value) else {
            return;
        };
        let known = helper.filter(|h| self.records.contains_key(h));
        if key != top {
            // One that names a helper not known here says no more than the session does.
            let agent = value.get("agent_id").is_some_and(|a| !a.is_null());
            if session == top && (known.is_some() || !agent) {
                self.place(key, &known.unwrap_or(session), true);
            }
            return;
        }
        let parent = id_of(known.as_deref().unwrap_or(&session));
        let free = (self.records.get(key))
            .is_some_and(|e| e.s.parent.is_none() && self.accepts_parent(&e.s.id, &parent));
        if free && let Some(e) = self.records.get_mut(key) {
            e.s.parent = Some(parent);
        }
    }

    /// Puts the worker `key` below the agent `parent` that started it: once, if that is
    /// `sure`.
    fn place(&mut self, key: &str, parent: &str, sure: bool) {
        let parent = id_of(parent);
        let Some(e) = self.records.get(key).filter(|e| !e.facts.placed) else {
            return;
        };
        if !self.accepts_parent(&e.s.id, &parent) {
            return;
        }
        if let Some(e) = self.records.get_mut(key) {
            e.facts.placed = sure;
            e.s.parent = Some(parent);
            self.touch(key);
        }
    }

    /// Finds the call that started the new worker `agent`, among those of all agents of
    /// its session, and takes its name and its parent from there. A result that names the
    /// worker is certain; before that it is the only call it can come from. Whose files are
    /// on this host needs none of this ([`crate::tree::Reader::name`]).
    fn meet(&mut self, top: &str, key: &str, agent: &str, told: Option<&str>) {
        let below = format!("{top}/");
        let agents = self.records.get_key_value(top).into_iter().chain(
            self.records
                .range::<str, _>((Included(below.as_str()), Unbounded))
                .take_while(|(k, _)| k.starts_with(&below)),
        );
        let calls: Vec<(&String, usize, &Call)> = agents
            .flat_map(|(k, e)| {
                e.facts
                    .calls
                    .iter()
                    .enumerate()
                    .map(move |(i, c)| (k, i, c))
            })
            .collect();
        let pick = |fits: &dyn Fn(&Call) -> bool| -> Vec<_> {
            calls.iter().filter(|(_, _, c)| fits(c)).collect()
        };
        let exact = pick(&|c| c.agent.as_deref() == Some(agent));
        // What it is for may stand in the type's place.
        let by_name = pick(&|c| c.agent.is_none() && Some(c.description.as_str()) == told);
        let by_type = pick(&|c| {
            c.agent.is_none() && (c.agent_type.is_none() || c.agent_type.as_deref() == told)
        });
        let sure = !exact.is_empty();
        let (fitting, named) = match (sure, by_name.is_empty()) {
            (true, _) => (exact, true),
            (_, false) => (by_name, true),
            _ => {
                let one = by_type.len() == 1;
                (by_type, one)
            }
        };
        let Some((caller, i, _)) = fitting.first().map(|(k, i, c)| ((*k).clone(), *i, c)) else {
            return;
        };
        let one_caller = fitting.iter().all(|(k, ..)| **k == caller);
        if one_caller {
            self.place(key, &caller, sure);
        }
        if named && let Some(from) = self.records.get_mut(&caller) {
            let call = from.facts.calls.remove(i);
            self.introduce(key, call, sure);
        }
    }

    /// Gives a worker the name and type in the call that started it.
    fn introduce(&mut self, key: &str, call: Call, sure: bool) {
        if let Some(e) = self.records.get_mut(key)
            && (e.set_type(call.agent_type) | e.entitle(&call.description, sure))
        {
            e.refresh();
            self.touch(key);
        }
    }

    /// Keeps what the agent `caller` calls a worker for, and tells the worker once the
    /// result names it. The result can come before the worker's first report.
    fn call(&mut self, top: &str, caller: &str, kind: ObsKind, starts: Starts) {
        let Some(from) = self.records.get_mut(caller) else {
            return;
        };
        let calls = &mut from.facts.calls;
        let mut call = Call {
            description: starts.description,
            agent_type: starts.agent_type,
            agent: None,
        };
        if kind == ObsKind::ToolEnd {
            let open =
                (calls.iter()).position(|c| c.agent.is_none() && c.description == call.description);
            if let Some(i) = open {
                calls.remove(i);
            }
            let Some(agent) = starts.agent else { return };
            let worker = format!("{top}/{agent}");
            if self.records.contains_key(&worker) {
                self.place(&worker, caller, true);
                return self.introduce(&worker, call, true);
            }
            call.agent = Some(agent);
        }
        if let Some(from) = self.records.get_mut(caller) {
            let calls = &mut from.facts.calls;
            if calls.len() == OBS_STARTING {
                calls.remove(0);
            }
            calls.push(call);
        }
    }

    /// Works out how each record stands.
    fn judge(&mut self, host: &str, now: u64) {
        let found = status::all(self.records.values(), &self.seen, host, now);
        let mut found: HashMap<String, status::Found> =
            (found.into_iter().map(|(id, f)| (id.to_owned(), f))).collect();
        for (key, e) in &mut self.records {
            let Some(f) = found.remove(&e.s.id) else {
                continue;
            };
            (e.facts.wrong, e.facts.there) = (f.wrong, f.there);
            let before = e.s.status.as_ref();
            let same = before.is_some_and(|b| b.state == f.state) && e.facts.about == f.about;
            let since = f.since.unwrap_or(match before {
                Some(b) if same => b.since,
                Some(_) => now,
                None => e.s.last_at,
            });
            let status = Status {
                state: f.state,
                since,
                reason: f.reason,
                ids: f.ids,
                place: f.place,
                left: f.left,
            };
            if !same {
                (e.facts.stands, e.facts.reported) = (now, false);
            }
            if before != Some(&status) {
                self.changed.insert(key.clone());
                self.unsaved |= !same;
                e.s.status = Some(status);
                e.facts.about = f.about;
            }
        }
    }

    /// Ends the workers whose harness noted that they are over. One that was given more
    /// work since has events that are newer than the note.
    fn finish(&mut self) {
        /// The last events can come a moment after the note.
        const LATE: u64 = 5_000;
        let over: Vec<(String, u64)> = (self.records.iter())
            .filter(|(_, e)| e.is_live() && !e.s.is_top_level())
            .filter_map(|(k, e)| {
                let at = self.seen.files.get(&e.s.id)?.finished?;
                (e.s.last_at <= at + LATE).then(|| (k.clone(), at))
            })
            .collect();
        for (key, at) in over {
            self.end(&key, EndReason::SessionEnd, at);
        }
    }

    /// Ends the turns that their owner stopped: Claude Code and Codex report nothing of
    /// that, and only note it in their own files.
    fn stop(&mut self) {
        let stopped: Vec<(String, u64)> = (self.records.iter())
            .filter(|(_, e)| e.is_live() && e.s.is_top_level() && e.facts.turn == Turn::Running)
            .filter_map(|(k, e)| {
                let at = self.seen.files.get(&e.s.id)?.stopped?;
                (e.s.last_at <= at).then(|| (k.clone(), at))
            })
            .collect();
        for (key, at) in stopped {
            if let Some(e) = self.records.get_mut(&key) {
                e.facts
                    .turn_over(&mut e.s, None, None, (Vec::new(), false), at);
                e.facts.asks.clear();
                e.s.pending = None;
                e.s.last_at = at;
                e.s.tail.push(TailLine {
                    at,
                    kind: ObsKind::TurnEnd,
                    text: "Interrupted".into(),
                });
                let extra = e.s.tail.len().saturating_sub(OBS_TAIL);
                e.s.tail.drain(..extra);
                e.refresh();
            }
            self.touch(&key);
        }
    }

    fn sweep(&mut self, host: &str, proc_root: &Path, now_ms: u64) {
        let silent = OBS_SILENT_END.as_millis() as u64;
        let ending: Vec<(String, EndReason)> = self
            .records
            .iter()
            .filter(|(_, e)| e.is_live())
            .filter_map(|(k, e)| {
                let gone = e.s.host == host
                    && e.s
                        .pid
                        .is_some_and(|pid| process_gone(proc_root, pid, e.facts.pid_start));
                if gone {
                    Some((k.clone(), EndReason::ProcessGone))
                } else if e.s.host == host && e.s.pid.is_some() && e.s.is_top_level() {
                    // Its process lives: one that waits for its owner is quiet for long.
                    None
                } else if now_ms.saturating_sub(e.s.last_at) >= silent {
                    Some((k.clone(), EndReason::Silent))
                } else {
                    None
                }
            })
            .collect();
        for (k, reason) in ending {
            self.end(&k, reason, now_ms);
            if reason == EndReason::ProcessGone {
                self.lose(&k);
            }
        }
        let keep = OBS_ENDED_KEEP.as_millis() as u64;
        let above = above_live(self.records.values().map(|e| &e.s));
        let expired: Vec<String> = self
            .records
            .iter()
            .filter(|(_, e)| {
                e.s.ended_at
                    .is_some_and(|t| now_ms.saturating_sub(t) >= keep)
                    && !above.contains(e.s.id.as_str())
                    && !e.s.lost
            })
            .map(|(k, _)| k.clone())
            .collect();
        for k in expired {
            self.drop_record(&k);
        }
    }
}

/// Whether `<proc_root>/<pid>/stat` is gone, or names another start time than `start`.
/// A file that cannot be read for another reason, or parsed, says nothing.
fn process_gone(proc_root: &Path, pid: u32, start: Option<u64>) -> bool {
    match fs::read(proc_root.join(pid.to_string()).join("stat")) {
        Ok(stat) => {
            let now = start_time(&String::from_utf8_lossy(&stat));
            start.is_some_and(|start| now.is_some_and(|t| t != start))
        }
        Err(e) => {
            e.kind() == io::ErrorKind::NotFound
                || e.raw_os_error() == Some(rustix::io::Errno::SRCH.raw_os_error())
        }
    }
}

/// Field 22 of a `/proc/<pid>/stat` line; the command name may hold anything but is
/// closed by the last `)`.
fn start_time(stat: &str) -> Option<u64> {
    let rest = &stat[stat.rfind(')')? + 1..];
    rest.split_whitespace().nth(19)?.parse().ok()
}

#[derive(Deserialize)]
struct FileIn {
    v: u32,
    sessions: Vec<Entry>,
}

#[derive(Serialize)]
struct FileOut<'a> {
    v: u32,
    sessions: Vec<&'a Entry>,
}

struct Shared {
    inner: Mutex<Inner>,
    /// Held across a save, so saves reach the disk in order.
    io: Mutex<()>,
    path: PathBuf,
    host: String,
    proc_root: PathBuf,
}

/// The registry; clones share it.
#[derive(Clone)]
pub struct Registry(Arc<Shared>);

impl Registry {
    /// Loads `<state_dir>/observed.json`, quarantining one that does not parse or has another `v`
    /// (rename to `observed.json.bad-<ms>`, warn, start empty), then runs a sweep at `now_ms`.
    /// `host` is the registry's own host (pid liveness applies only to records of this host);
    /// `proc_root` is `/proc` in production and a fake directory in tests.
    pub fn load(
        state_dir: &Path,
        host: &str,
        proc_root: &Path,
        now_ms: u64,
        numbers: Arc<Numbers>,
    ) -> Registry {
        let path = state_dir.join(FILE);
        let mut inner = Inner {
            numbers,
            ..Inner::default()
        };
        match fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<FileIn>(&bytes) {
                Ok(file) if file.v == FILE_VERSION => {
                    for mut e in file.sessions {
                        e.s.id = id_of(&e.s.key);
                        e.s.set_number(inner.numbers.of(&e.s.id));
                        e.refresh();
                        inner.records.insert(e.s.key.clone(), e);
                    }
                }
                _ => {
                    let bad = state_dir.join(format!("{FILE}.bad-{now_ms}"));
                    match fs::rename(&path, &bad) {
                        Ok(()) => tracing::warn!(
                            "observed: {} is unusable, moved to {}",
                            path.display(),
                            bad.display()
                        ),
                        Err(e) => tracing::warn!(
                            "observed: {} is unusable and could not be moved: {e}",
                            path.display()
                        ),
                    }
                }
            },
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => tracing::warn!("observed: cannot read {}: {e}", path.display()),
        }
        let hosts: BTreeSet<String> = inner.records.values().map(|e| e.s.host.clone()).collect();
        for host in hosts {
            inner.shrink(&host, OBS_SESSIONS_MAX);
        }
        inner.changed.clear();
        inner.gone.clear();
        let reg = Registry(Arc::new(Shared {
            inner: Mutex::new(inner),
            io: Mutex::new(()),
            path,
            host: host.to_owned(),
            proc_root: proc_root.to_owned(),
        }));
        // How each stands is worked out at the first look.
        reg.lock().sweep(host, proc_root, now_ms);
        reg
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.0.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Folds one event (the whole POST body, already parsed JSON) filed under `host`, and
    /// says whose it was. `Err(message)` means 400 with that message and the registry
    /// unchanged.
    pub fn ingest(&self, host: &str, event: Value, now_ms: u64) -> Result<String, String> {
        let (key, env, ev) = read(host, event, now_ms)?;
        let harness = key.split('/').nth(1).unwrap_or_default();
        let mut inner = self.lock();
        inner.apply(host, harness, env, ev);
        inner.judge(&self.0.host, now_ms);
        Ok(id_of(&key))
    }

    /// Files the start of a session that Workbench forked from `from`, so that it is known
    /// where that came from; its own hooks report the rest. Returns its id.
    pub fn forked(
        &self,
        source: &ObservedSession,
        session_id: &str,
        wb_session: &str,
        cwd: &str,
        from: ForkedFrom,
        now_ms: u64,
    ) -> Result<String, String> {
        let key = format!("{}/{}/{session_id}", source.host, source.harness);
        if let Some(e) = self.lock().records.get(&key)
            && e.s.forked_from.is_some()
        {
            return Ok(e.s.id.clone());
        }
        let event = json!({
            "harness": source.harness,
            "wbSession": wb_session,
            "payload": {"session_id": session_id, "cwd": cwd,
                        "hook_event_name": "SessionStart", "source": "fork"},
        });
        let id = self.ingest(&source.host, event, now_ms)?;
        let mut inner = self.lock();
        if let Some(e) = inner.records.get_mut(&key) {
            e.s.forked_from = Some(from);
        }
        inner.touch(&key);
        Ok(id)
    }

    /// Ends the record that [`Self::forked`] made, if it did, of a fork that was stopped
    /// before its prompt: its agent may have no hook that says so.
    pub fn fork_ended(&self, source: &ObservedSession, session_id: &str, now_ms: u64) {
        let key = format!("{}/{}/{session_id}", source.host, source.harness);
        let made = |e: &Entry| e.s.forked_from.is_some();
        if self.lock().records.get(&key).is_some_and(made) {
            let end = json!({"harness": source.harness, "payload": {
                "session_id": session_id, "hook_event_name": "SessionEnd", "reason": "other"}});
            let _ = self.ingest(&source.host, end, now_ms);
        }
    }

    /// Files what the session of `key` says of itself at `at`, or with no `word` that what
    /// it said last still holds. `waits` is what it waits for, when it can be told of it.
    pub fn say(
        &self,
        key: &str,
        word: Option<(Says, String)>,
        waits: Option<For>,
        at: (u64, u64),
    ) -> Result<Status, String> {
        self.file(key, word, waits, None, at)
    }

    fn file(
        &self,
        key: &str,
        word: Option<(Says, String)>,
        waits: Option<For>,
        note: Option<String>,
        (at, now): (u64, u64),
    ) -> Result<Status, String> {
        let mut inner = self.lock();
        let own = inner.records.get(key).filter(|e| e.is_live());
        let own = own.ok_or("Workbench does not know this session")?;
        let last = own.facts.word.last.clone();
        if last.as_ref().is_some_and(|l| l.at > at) {
            return Err("it has said something else since".into());
        }
        // The same report once more is no new one.
        let told = last.as_ref().is_some_and(|l| l.told && l.at == at);
        let mut said = match word {
            Some((says, text)) => Said {
                says,
                text,
                agent: None,
                task: None,
                told,
                note,
                since: at,
                at,
            },
            None => Said {
                at,
                told,
                note,
                ..last
                    .clone()
                    .ok_or("nothing was said yet that could still hold")?
            },
        };
        match waits {
            Some(For::Agent(number)) => {
                let name = number.to_string();
                let mut all = inner.records.values();
                let other =
                    all.find(|e| e.s.number.as_ref() == Some(&name) && (e.is_live() || closed(e)));
                let other = other.ok_or(format!("no live agent has the number {name}"))?;
                if other.s.id == own.s.id {
                    return Err(format!("{name} is this session itself"));
                }
                said.agent = Some(other.s.id.clone());
            }
            Some(For::Task(id)) => {
                let is = TaskIs::Open;
                said.task = Some(Task { id, is });
            }
            None => {}
        }
        let other = said.agent.as_deref().and_then(|id| inner.find_id(id));
        if let Some(e) = other
            && (closed(e) || e.s.status.as_ref().map(|s| s.state) == Some(Is::Done))
        {
            let name = e.s.number.as_deref().unwrap_or("the other agent");
            return Err(format!("{name} has said that it is done: look, and go on"));
        }
        if said.task.as_ref().is_some_and(|t| t.is == TaskIs::Done) {
            return Err("the task is done: look, and go on".into());
        }
        let about = |s: &Said| {
            (
                s.says,
                s.agent.clone(),
                s.task.as_ref().map(|t| t.id.clone()),
            )
        };
        if let Some(last) = last
            && last.text == said.text
            && about(&last) == about(&said)
        {
            said.since = last.since;
        }
        if let Some(e) = inner.records.get_mut(key) {
            e.facts.word.last = Some(said);
        }
        inner.unsaved = true;
        inner.judge(&self.0.host, now);
        let status = inner.records.get(key).and_then(|e| e.s.status.clone());
        status.ok_or_else(|| "nothing is known of this session".into())
    }

    /// How the session that sends the stop `event` would stand by it, whether it is to be
    /// asked. Changes nothing.
    pub fn stops(&self, host: &str, event: Value, now: u64) -> Result<Stops, String> {
        let leads = event["project"].as_str().filter(|p| closing::project(p));
        let leads = leads.map(str::to_owned);
        let (key, env, ev) = read(host, event, now)?;
        let stop = ev.kind == ObsKind::TurnEnd;
        if !(stop || ev.kind == ObsKind::Prompt) || ev.agent_id.is_some() {
            return Err("not the stop of a session".into());
        }
        let mut inner = self.lock();
        let own = inner.records.get_mut(&key).filter(|e| e.is_live());
        let own = own.ok_or("Workbench does not know this session")?;
        let led = own.s.leads == leads;
        own.s.leads = leads;
        let mut own = own.clone();
        if !led {
            inner.touch(&key);
        }
        if !stop {
            return Ok(Stops::default());
        }
        own.s.pending = None;
        let left = (ev.background, ev.held);
        (own.facts).turn_over(&mut own.s, ev.text, ev.failed, left, env.at);
        let others = inner.records.iter().filter(|(k, _)| **k != key);
        let all = others.map(|(_, e)| e).chain([&own]);
        let mut found = status::all(all, &inner.seen, &self.0.host, now);
        let state = found.remove(own.s.id.as_str()).map(|f| f.state);
        let word = own.facts.word.now();
        let finished = word.is_some_and(|w| w.note.is_some());
        // What it asked its owner in an earlier turn can still be open, whatever runs now.
        let last = own.facts.word.last.as_ref();
        let open = last.is_some_and(|w| w.says == Says::NeedsOwner) && !own.facts.word.silent();
        Ok(Stops {
            asks: match word {
                Some(_) => finished && state != Some(Is::Done),
                None => open || state == Some(Is::TurnEnded),
            },
            again: own.facts.word.last.is_some(),
            ends: finished && state == Some(Is::Done),
        })
    }

    /// A session, and what of it still runs or waits for its place, in words; `asks` is
    /// the process of its command that asks.
    pub fn unfinished(
        &self,
        key: &str,
        asks: Option<u32>,
    ) -> Result<(ObservedSession, Vec<String>), String> {
        let inner = self.lock();
        let own = inner.records.get(key).filter(|e| e.is_live());
        let own = own.ok_or("Workbench does not know this session")?;
        let commands = own.s.pid.and_then(|pid| inner.seen.commands.get(&pid));
        let others = commands
            .into_iter()
            .flatten()
            .filter(|c| Some(c.pid) != asks);
        let tasks = others.filter_map(|c| c.task.as_ref());
        let mut runs: Vec<String> = tasks.map(|id| format!("the command {id}")).collect();
        let jobs = inner.seen.jobs.iter();
        let jobs = jobs.filter(|j| j.session == own.s.session_id);
        runs.extend(jobs.map(|j| format!("a heavy command in the {} lane", j.lane)));
        let below = format!("{key}/");
        let helpers = inner.records.iter().filter(|(k, e)| {
            let state = e.s.status.as_ref().map(|s| s.state);
            k.starts_with(&below) && e.is_live() && state.is_some_and(|s| !s.rests())
        });
        runs.extend(helpers.map(|(_, e)| {
            let number = e.s.number.as_deref().unwrap_or_default();
            format!("the helper {number} {}", e.s.title)
        }));
        Ok((own.s.clone(), runs))
    }

    /// A session has saved its closing record as `note`, and `text` is its result: it
    /// ends with this turn.
    pub fn finish(
        &self,
        key: &str,
        asks: Option<u32>,
        (note, text): (String, String),
        at: (u64, u64),
    ) -> Result<Status, String> {
        let runs = self.unfinished(key, asks)?.1;
        if !runs.is_empty() {
            return Err(format!("still running: {}", runs.join(", ")));
        }
        self.file(key, Some((Says::Done, text)), None, Some(note), at)
    }

    /// Titles a record: by its own `name`, or else by words that stand for it until it
    /// has one. A worker's `kind` is its type as its harness has it.
    pub fn entitle(&self, id: &str, title: &str, name: bool, kind: Option<String>) {
        let mut inner = self.lock();
        let Some(key) = inner.find_id(id).map(|e| e.s.key.clone()) else {
            return;
        };
        if let Some(e) = inner.records.get_mut(&key) {
            let changed = e.set_type(kind) | e.entitle(title, name);
            // Its own files are the last word, also when they give no type.
            e.facts.typed |= name;
            if changed {
                inner.touch(&key);
            }
        }
    }

    /// Counts a call of the worker `id` in the repository `at`.
    pub fn works(&self, id: &str, at: WorksIn) {
        let mut inner = self.lock();
        let Some(key) = inner.find_id(id).map(|e| e.s.key.clone()) else {
            return;
        };
        if let Some(e) = inner.records.get_mut(&key) {
            let now = e.facts.places.count(at, e.s.works_in.as_ref());
            if now != e.s.works_in {
                e.s.works_in = now;
                inner.touch(&key);
            }
        }
    }

    /// Whether the worker has the name, the type and the parent its harness gave it.
    pub fn known(&self, id: &str) -> bool {
        let inner = self.lock();
        (inner.find_id(id)).is_some_and(|e| e.facts.named && e.facts.typed && e.facts.placed)
    }

    /// Whether it is known which agent started the worker `agent` of a session.
    pub fn placed(&self, key: &str) -> bool {
        (self.lock().records.get(key)).is_some_and(|e| e.facts.placed)
    }

    /// Puts the worker `id` below `parent`, a helper of the same session, or below the
    /// session itself.
    pub fn place(&self, id: &str, parent: Option<&str>) {
        let mut inner = self.lock();
        let Some(key) = inner.find_id(id).map(|e| e.s.key.clone()) else {
            return;
        };
        let Some((top, _)) = key.rsplit_once('/').filter(|(top, _)| top.contains('/')) else {
            return;
        };
        let parent = parent.map_or_else(|| top.to_owned(), |p| format!("{top}/{p}"));
        if inner.records.contains_key(&parent) {
            inner.place(&key, &parent, true);
        }
    }

    /// The title, if it has one, of the agent in the hub session `sid` of `host`: the
    /// latest record that is no subagent, which inherits the session it runs in.
    pub fn title_in(&self, host: &str, sid: &str) -> Option<String> {
        let inner = self.lock();
        let own = (inner.records.values())
            .filter(|e| e.s.host == host && e.s.wb_session.as_deref() == Some(sid))
            .filter(|e| e.s.parent.is_none())
            .max_by_key(|e| e.s.last_at)?;
        own.facts.titled.then(|| own.s.title.clone())
    }

    /// Live records first, then by `lastAt`, newest first.
    pub fn list(&self) -> Vec<ObservedSession> {
        let mut inner = self.lock();
        let keys: Vec<String> = inner.records.keys().cloned().collect();
        inner.told.extend(keys);
        let mut all: Vec<ObservedSession> = inner.records.values().map(|e| e.s.clone()).collect();
        drop(inner);
        all.sort_by(|a, b| {
            (a.ended_at.is_some(), b.last_at)
                .cmp(&(b.ended_at.is_some(), a.last_at))
                // Same-session subagents share their top-level record's activity time
                // when they report. Group those ties by session, with the top first.
                .then_with(|| {
                    (&a.host, &a.harness, &a.session_id, &a.key).cmp(&(
                        &b.host,
                        &b.harness,
                        &b.session_id,
                        &b.key,
                    ))
                })
        });
        all
    }

    pub fn get(&self, id: &str) -> Option<ObservedSession> {
        self.lock().find_id(id).map(|e| e.s.clone())
    }

    /// The owner has seen that a session ended without a record.
    pub fn seen(&self, id: &str) {
        let mut inner = self.lock();
        let key = inner.find_id(id).map(|e| e.s.key.clone());
        if let Some(e) = key.as_ref().and_then(|k| inner.records.get_mut(k)) {
            e.s.lost = false;
            inner.touch(&key.unwrap_or_default());
        }
    }

    /// What each session is known to do now, by its id.
    pub fn work(&self) -> HashMap<String, Work> {
        let inner = self.lock();
        let live = inner.records.values().filter(|e| e.is_live());
        live.map(|e| (e.s.id.clone(), e.facts.work.clone()))
            .collect()
    }

    /// Gives the records that have none their number.
    pub fn number(&self) {
        let mut inner = self.lock();
        let without = inner.records.iter().filter(|(_, e)| e.s.number.is_none());
        let keys: Vec<String> = without.map(|(k, _)| k.clone()).collect();
        for key in keys {
            inner.number(&key);
        }
    }

    /// The id of the record with `number`.
    pub fn numbered(&self, number: &Number) -> Option<String> {
        let (inner, number) = (self.lock(), Some(number.to_string()));
        let found = inner.records.values().find(|e| e.s.number == number);
        found.map(|e| e.s.id.clone())
    }

    /// The ending rules of §3.8.3.
    pub fn sweep(&self, now_ms: u64) {
        let mut inner = self.lock();
        inner.sweep(&self.0.host, &self.0.proc_root, now_ms);
        inner.judge(&self.0.host, now_ms);
    }

    /// Looks at what this host shows of its sessions: their processes, the queue in
    /// `jobs`, and what `own` reads in their files. Reads files, so off the runtime's
    /// threads.
    pub(crate) fn look(
        &self,
        jobs: Option<&Path>,
        own: impl Fn(&ObservedSession) -> OwnFile,
        now: u64,
    ) {
        let (here, slept): (Vec<ObservedSession>, _) = {
            let inner = self.lock();
            let live = inner.records.values().filter(|e| e.is_live());
            let here = live.filter(|e| e.s.host == self.0.host);
            let here = here.map(|e| e.s.clone()).collect();
            (here, look::slept(&inner.seen.commands))
        };
        let pids = here.iter().filter_map(|s| s.pid).collect();
        let seen = Seen {
            at: now,
            commands: look::commands(&self.0.proc_root, &pids, &slept, now),
            jobs: jobs.map_or_else(Vec::new, |dir| queue::jobs(dir, &self.0.proc_root, now)),
            files: here.iter().map(|s| (s.id.clone(), own(s))).collect(),
        };
        let mut inner = self.lock();
        inner.seen = seen;
        inner.finish();
        inner.stop();
        inner.judge(&self.0.host, now);
    }

    /// Whether this host was not looked at since the session left work behind.
    pub fn unseen(&self, id: &str) -> bool {
        let inner = self.lock();
        let left = inner.find_id(id).filter(|e| e.s.host == self.0.host);
        let left = left.and_then(|e| e.s.background.as_ref());
        left.is_some_and(|b| b.at > inner.seen.at)
    }

    /// When this host was last looked at.
    pub fn seen_at(&self) -> u64 {
        self.lock().seen.at
    }

    /// The queue of heavy commands, as the status of each session goes by it.
    pub fn jobs(&self) -> Vec<Job> {
        self.lock().seen.jobs.clone()
    }

    /// The records changed, and those dropped, since the last call (each record at most once, latest state).
    pub fn drain(&self) -> Vec<Change> {
        let mut inner = self.lock();
        let gone = std::mem::take(&mut inner.gone);
        let changed = std::mem::take(&mut inner.changed);
        let mut out: Vec<Change> = gone
            .into_iter()
            .map(|(key, id)| Change::Gone { id, key })
            .collect();
        for key in changed {
            if let Some(e) = inner.records.get(&key) {
                out.push(Change::Upsert(Box::new(e.s.clone())));
                inner.told.insert(key);
            }
        }
        out
    }

    /// Writes `<state_dir>/observed.json` (0600, atomic) if anything changed since the
    /// last save.
    pub fn save(&self) -> io::Result<()> {
        let _io = self.0.io.lock().unwrap_or_else(|e| e.into_inner());
        let data = {
            let mut inner = self.lock();
            if !inner.unsaved {
                return Ok(());
            }
            let file = FileOut {
                v: FILE_VERSION,
                sessions: inner.records.values().collect(),
            };
            let data = serde_json::to_vec(&file).map_err(io::Error::other)?;
            inner.unsaved = false;
            data
        };
        atomic_write(&self.0.path, &data)
            .map(|_| ())
            .inspect_err(|_| {
                self.lock().unsaved = true;
            })
    }
}

#[cfg(test)]
mod tests;
