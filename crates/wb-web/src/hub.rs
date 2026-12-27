//! The hub client (design §3.2): one connection per card socket, plus the control
//! connection that tracks hub status and the session map, and carries `pty.capture`.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use axum::extract::ws::Message;
use futures_util::{Sink, SinkExt, StreamExt};
use serde_json::{Map, Value};
use tokio::io::AsyncWriteExt;
use tokio::net::UnixStream;
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio::time::{sleep, timeout};
use tokio_util::bytes::Buf;
use tokio_util::codec::{FramedRead, LinesCodec};
use wb_proto::hub::{
    Agent, CaptureReply, ErrorCode, Host, HubMessage, HubRequest, PROTO, SessionsReply, Summary,
};
use wb_proto::limits::{HELLO_TIMEOUT, MAX_LINE};
use wb_proto::line;
use wb_proto::state::derive;

use crate::http::{End, close};
use crate::number::Numbers;
use crate::util::{jitter, next_backoff};
use crate::{AppState, FeedMsg};

const CLIENT: &str = concat!("wb-web/", env!("CARGO_PKG_VERSION"));
const WEB_VERSION: &str = env!("CARGO_PKG_VERSION");
/// The build id of the hub sources this web was built from, so a deploy that changes
/// only the web never marks the hub stale (design N-4). Absent in plain cargo builds.
const WEB_BUILD: Option<&str> = option_env!("WB_HUB_BUILD");
const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const BACKOFF_MIN: Duration = Duration::from_millis(250);
const BACKOFF_MAX: Duration = Duration::from_secs(5);
/// A control connection must stay up this long before the backoff starts over.
const STABLE: Duration = Duration::from_secs(5);
/// How long the hub has to answer a request.
pub const REPLY_TIMEOUT: Duration = Duration::from_secs(10);
/// Captures waiting for the control task.
const CALLS: usize = 64;

/// Configured opens wait for setup and each agent config deadline, with reply margin.
pub fn acp_open_timeout(config_count: usize) -> Duration {
    if config_count == 0 {
        REPLY_TIMEOUT
    } else {
        Duration::from_secs(40) * (config_count as u32 + 1)
    }
}

/// What the web knows about the hub, from the control connection.
#[derive(Clone, Debug, PartialEq)]
pub enum HubStatus {
    Down,
    Up(HubInfo),
    /// The hub speaks protocol `proto`, not ours.
    Incompatible {
        proto: u32,
    },
}

impl HubStatus {
    pub fn name(&self) -> &'static str {
        match self {
            HubStatus::Down => "down",
            HubStatus::Up(_) => "up",
            HubStatus::Incompatible { .. } => "incompatible",
        }
    }
}

/// The hub's hello, plus whether a hub restart would pick up hub changes.
#[derive(Clone, Debug, PartialEq)]
pub struct HubInfo {
    pub version: String,
    pub build: Option<String>,
    pub proto: u32,
    pub started_at: u64,
    /// The hub's own host.
    pub host: String,
    pub agents: Vec<Agent>,
    /// The other hosts the hub starts agents on (§3.8.5); empty from an older hub.
    pub hosts: Vec<Host>,
    /// Whether the hub applies ordered startup configuration.
    pub acp_config: bool,
    /// Whether the hub can create and remove managed ACP worktrees.
    pub acp_worktree: bool,
    /// Whether this connection's hub supports ACP session task references.
    pub acp_task: bool,
    /// Whether the hub can start a session from a point of another.
    pub acp_fork: bool,
    /// Whether the hub enforces caller-supplied session action preconditions.
    pub session_action_epoch: bool,
    /// This peer enforces epochs on ACP revive and authenticate too.
    pub acp_incarnation_actions: bool,
    /// Whether this connection's hub supports keyed prompts and receipt lookup.
    pub prompt_receipts: bool,
    /// The shells a spawn may name; DELTA-1 §B.
    pub shells: Vec<String>,
    /// Empty from a hub that predates shell choice.
    pub default_shell: String,
    pub stale: bool,
}

impl HubInfo {
    /// Why this hub starts no fork, whatever the session.
    pub fn unforkable(&self) -> Option<&'static str> {
        (!(self.acp_fork && self.acp_config && self.prompt_receipts)).then_some(
            "this hub cannot fork a session: it is too old, or runs its agents as another user",
        )
    }
}

/// §3.2.3 rule 5: when both sides have a build, the builds decide; otherwise the
/// versions do.
fn stale(
    hub_version: &str,
    hub_build: Option<&str>,
    web_version: &str,
    web_build: Option<&str>,
) -> bool {
    match (hub_build, web_build) {
        (Some(hub), Some(web)) => hub != web,
        _ => hub_version != web_version,
    }
}

pub enum ConnectError {
    Unavailable(String),
    Incompatible(u32),
}

/// One hub connection after the handshake.
/// The end of a relay whose hub connection closed.
pub const HUB_LOST: End = End::Close(close::HUB_LOST, "hub connection lost");

/// A hub connection of its own for one browser socket, and the hub's hello; or the close
/// reason (with `HUB_UNAVAILABLE`) while the hub is down, incompatible or refuses it.
pub async fn connect_relay(app: &AppState) -> Result<(HubConn, HubInfo), &'static str> {
    let refused = match &app.hub.state().status {
        HubStatus::Up(_) => None,
        HubStatus::Down => Some("hub unavailable"),
        HubStatus::Incompatible { .. } => Some("hub incompatible"),
    };
    if let Some(reason) = refused {
        return Err(reason);
    }
    HubConn::connect(&app.cfg.hub_socket)
        .await
        .map_err(|_| "hub unavailable")
}

pub struct HubConn {
    rx: FramedRead<OwnedReadHalf, LinesCodec>,
    tx: OwnedWriteHalf,
    /// Non-data lookahead belongs to the relay even if the browser flush fails.
    pending: Option<HubMessage>,
}

impl HubConn {
    pub(super) fn from_stream(stream: UnixStream) -> Self {
        let (rx, tx) = stream.into_split();
        Self {
            rx: FramedRead::new(rx, LinesCodec::new_with_max_length(MAX_LINE)),
            tx,
            pending: None,
        }
    }

    /// Connects and does the handshake (§3.2.3). Returns what the hub's hello says.
    pub async fn connect(path: &Path) -> Result<(Self, HubInfo), ConnectError> {
        let unavailable = |why: String| ConnectError::Unavailable(why);
        let stream = timeout(CONNECT_TIMEOUT, UnixStream::connect(path))
            .await
            .map_err(|_| unavailable("connect timed out".into()))?
            .map_err(|e| unavailable(e.to_string()))?;
        let mut conn = Self::from_stream(stream);
        let hello = timeout(HELLO_TIMEOUT, conn.recv())
            .await
            .map_err(|_| unavailable("no hello".into()))?;
        let Some(HubMessage::Hello {
            proto,
            version,
            build,
            host,
            started_at,
            agents,
            shells,
            default_shell,
            hosts,
            acp_config,
            acp_worktree,
            acp_task,
            acp_fork,
            session_action_epoch,
            acp_incarnation_actions,
            prompt_receipts,
            ..
        }) = hello
        else {
            return Err(unavailable("the first line was not a hello".into()));
        };
        if proto != PROTO {
            return Err(ConnectError::Incompatible(proto));
        }
        let hello = HubRequest::Hello {
            proto: PROTO,
            client: CLIENT.into(),
        };
        conn.send(&hello)
            .await
            .map_err(|e| unavailable(e.to_string()))?;
        let info = HubInfo {
            stale: stale(&version, build.as_deref(), WEB_VERSION, WEB_BUILD),
            version,
            build,
            proto,
            started_at,
            host,
            agents,
            hosts,
            acp_config,
            acp_worktree,
            acp_task,
            acp_fork,
            session_action_epoch,
            acp_incarnation_actions,
            prompt_receipts,
            shells,
            default_shell,
        };
        Ok((conn, info))
    }

    pub async fn send(&mut self, req: &HubRequest) -> std::io::Result<()> {
        self.send_line(&line::encode(req)).await
    }

    /// Sends a line already encoded with [`line::encode`].
    pub async fn send_line(&mut self, line: &[u8]) -> std::io::Result<()> {
        self.tx.write_all(line).await
    }

    /// Sends `req`, whose rid is `rid`, and waits for its reply: the `ok` fields, or
    /// why there are none. Other messages that arrive first are dropped; the caller
    /// bounds the wait.
    pub async fn request(
        &mut self,
        req: &HubRequest,
        rid: u64,
    ) -> Result<Map<String, Value>, CallError> {
        self.send(req).await.map_err(|_| CallError::Unavailable)?;
        loop {
            match self.recv().await {
                Some(HubMessage::Ok { rid: r, result }) if r == rid => return Ok(result),
                Some(HubMessage::Err {
                    rid: Some(r),
                    code,
                    message,
                    ..
                }) if r == rid => return Err(CallError::Refused(code, message)),
                Some(_) => {}
                None => return Err(CallError::Unavailable),
            }
        }
    }

    /// Every session the hub knows now.
    pub async fn list(&mut self) -> Result<Vec<Summary>, CallError> {
        let list = HubRequest::List {
            rid: 1,
            stream: true,
        };
        self.snapshot(&list).await
    }

    /// The whole answer to `req`, a `list` or `watch` with the rid 1. Older hubs ignore
    /// `stream` and send just the final reply. Each page of a large one has its own timeout.
    async fn snapshot(&mut self, req: &HubRequest) -> Result<Vec<Summary>, CallError> {
        self.send(req).await.map_err(|_| CallError::Unavailable)?;
        let mut all = Vec::new();
        loop {
            let msg = timeout(REPLY_TIMEOUT, self.recv_mode(true)).await;
            match msg.map_err(|_| CallError::Timeout)? {
                Some(HubMessage::SessionsPage { rid: 1, sessions }) => all.extend(sessions),
                Some(HubMessage::Ok { rid: 1, result }) => {
                    let last: SessionsReply = serde_json::from_value(Value::Object(result))
                        .map_err(|_| CallError::Unavailable)?;
                    all.extend(last.sessions);
                    return Ok(all);
                }
                Some(HubMessage::Err {
                    rid: Some(1),
                    code,
                    message,
                    ..
                }) => return Err(CallError::Refused(code, message)),
                _ => return Err(CallError::Unavailable),
            }
        }
    }

    /// The next message, or `None` once the connection has ended. Lines that do not
    /// decode are skipped. Cancel safe.
    pub async fn recv(&mut self) -> Option<HubMessage> {
        self.recv_mode(false).await
    }

    async fn recv_mode(&mut self, snapshot: bool) -> Option<HubMessage> {
        // Lookahead only parks a decoded line and never consumes a malformed one.
        if let Some(msg) = self.take_parked() {
            return Some(msg);
        }
        loop {
            match self.rx.next().await? {
                Ok(line) => match serde_json::from_str(&line) {
                    Ok(msg) => return Some(msg),
                    Err(e) if snapshot => {
                        tracing::warn!(error = %e, "undecodable watch snapshot");
                        return None;
                    }
                    Err(e) => tracing::warn!(error = %e, "undecodable hub line skipped"),
                },
                Err(e) => {
                    tracing::warn!(error = %e, "hub connection failed");
                    return None;
                }
            }
        }
    }

    /// Take the decoded lookahead without waiting for another hub message.
    pub(super) fn take_parked(&mut self) -> Option<HubMessage> {
        self.pending.take()
    }

    /// Keep unrelated lookahead queued for the next normal receive.
    pub(super) fn take_parked_if(
        &mut self,
        predicate: impl FnOnce(&HubMessage) -> bool,
    ) -> Option<HubMessage> {
        self.pending.take_if(|msg| predicate(msg))
    }

    pub fn has_buffered_line(&self) -> bool {
        self.rx.read_buffer().contains(&b'\n')
    }

    /// Take at most one complete buffered line. A malformed or oversize line
    /// stays in the codec for normal receive after the preceding frames flush.
    fn buffered_frame(
        &mut self,
        room: usize,
        frame: &impl Fn(&HubMessage) -> Option<Value>,
    ) -> Option<String> {
        let buf = self.rx.read_buffer();
        let end = buf[..room.min(buf.len())]
            .iter()
            .position(|&b| b == b'\n')?;
        let msg = serde_json::from_str(std::str::from_utf8(&buf[..end]).ok()?).ok()?;
        let text = match frame(&msg) {
            Some(data) => {
                let text = data.to_string();
                // The relay strips the hub envelope. Still enforce the wire cap
                // if re-encoding a noncanonical hub line increases its size.
                if text.len() > room {
                    return None;
                }
                Some(text)
            }
            None => {
                self.pending = Some(msg);
                None
            }
        };
        self.rx.read_buffer_mut().advance(end + 1);
        text
    }

    /// Flush consecutive data frames already in the decoder; never read the socket.
    pub async fn send_ready(
        &mut self,
        ws: &mut (impl Sink<Message> + Unpin),
        out: Value,
        frame: impl Fn(&HubMessage) -> Option<Value>,
    ) -> Result<(), End> {
        const HEADER: usize = 10; // largest unmasked WebSocket header
        let mut remaining: usize = 64 * 1024;
        let mut text = out.to_string();
        drop(out);
        let mut count = 1;
        loop {
            remaining = remaining.saturating_sub(text.len() + HEADER);
            ws.feed(Message::Text(text.into()))
                .await
                .map_err(|_| End::Gone)?;
            if count == 64 {
                break;
            }
            let Some(next) = self.buffered_frame(remaining.saturating_sub(HEADER), &frame) else {
                break;
            };
            text = next;
            count += 1;
        }
        ws.flush().await.map_err(|_| End::Gone)?;
        // Buffered frames and a ready sink can drain without yielding to other relays.
        if count > 1 {
            tokio::task::yield_now().await;
        }
        Ok(())
    }
}

/// Why a request over the control connection failed.
#[derive(Debug, PartialEq)]
pub enum CallError {
    /// No control connection, or it ended before the reply.
    Unavailable,
    /// No reply within `REPLY_TIMEOUT`.
    Timeout,
    /// The hub answered `err`.
    Refused(ErrorCode, String),
}

type Reply = oneshot::Sender<Result<String, CallError>>;

/// A `pty.capture` for the control task to send.
struct Capture {
    sid: String,
    lines: u32,
    reply: Reply,
}

/// Hub feed messages are published under this lock with their state changes.
pub(crate) struct HubState {
    pub status: HubStatus,
    /// Every session the hub knows, by sid; empty while the hub is not up.
    pub sessions: BTreeMap<String, Arc<Summary>>,
}

/// The control connection's results, shared with the handlers.
pub struct HubHandle {
    state: Arc<Mutex<HubState>>,
    calls: mpsc::Sender<Capture>,
}

impl HubHandle {
    pub(crate) fn state(&self) -> MutexGuard<'_, HubState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn status(&self) -> HubStatus {
        self.state().status.clone()
    }

    /// A copy of the session handles.
    pub fn sessions(&self) -> Vec<Arc<Summary>> {
        self.state().sessions.values().cloned().collect()
    }

    pub fn snapshot(&self) -> (HubStatus, Vec<Arc<Summary>>) {
        let state = self.state();
        (
            state.status.clone(),
            state.sessions.values().cloned().collect(),
        )
    }

    /// The plain text of the last `lines` lines of PTY `sid`, over the control
    /// connection.
    pub async fn capture(&self, sid: String, lines: u32) -> Result<String, CallError> {
        let (reply, answer) = oneshot::channel();
        let call = async {
            let capture = Capture { sid, lines, reply };
            if self.calls.send(capture).await.is_err() {
                return Err(CallError::Unavailable);
            }
            answer.await.unwrap_or(Err(CallError::Unavailable))
        };
        timeout(REPLY_TIMEOUT, call)
            .await
            .unwrap_or(Err(CallError::Timeout))
    }
}

/// A Summary as the browser sees it: the hub's facts plus the `state` the web derives
/// (§3.2.6).
pub fn with_state(summary: &Summary) -> Value {
    let mut value = serde_json::to_value(summary).unwrap_or_default();
    value["state"] = serde_json::to_value(derive(summary)).unwrap_or_default();
    value
}

/// Starts the control connection task (§3.2.10). Every status change, session change
/// and forget is also sent on `feed`.
pub fn spawn_control(
    path: PathBuf,
    feed: broadcast::Sender<FeedMsg>,
    numbers: Arc<Numbers>,
) -> HubHandle {
    let state = Arc::new(Mutex::new(HubState {
        status: HubStatus::Down,
        sessions: BTreeMap::new(),
    }));
    let (calls, calls_rx) = mpsc::channel(CALLS);
    let control = Control {
        state: state.clone(),
        feed,
        numbers,
    };
    tokio::spawn(control.run(path, calls_rx));
    HubHandle { state, calls }
}

struct Control {
    state: Arc<Mutex<HubState>>,
    feed: broadcast::Sender<FeedMsg>,
    numbers: Arc<Numbers>,
}

impl Control {
    async fn run(self, path: PathBuf, mut calls: mpsc::Receiver<Capture>) {
        let mut backoff = BACKOFF_MIN;
        loop {
            let wait = match HubConn::connect(&path).await {
                Ok((conn, info)) => {
                    let since = Instant::now();
                    self.watch(conn, info, &mut calls).await;
                    self.set(HubStatus::Down, BTreeMap::new());
                    if since.elapsed() >= STABLE {
                        backoff = BACKOFF_MIN;
                    }
                    jitter(next_backoff(&mut backoff, BACKOFF_MAX))
                }
                Err(ConnectError::Incompatible(proto)) => {
                    self.set(HubStatus::Incompatible { proto }, BTreeMap::new());
                    BACKOFF_MAX
                }
                Err(ConnectError::Unavailable(why)) => {
                    tracing::debug!(why, "hub not reachable");
                    self.set(HubStatus::Down, BTreeMap::new());
                    jitter(next_backoff(&mut backoff, BACKOFF_MAX))
                }
            };
            sleep(wait).await;
        }
    }

    /// Sends `watch`, publishes `up` once the hub answered, then keeps the session map
    /// current and serves captures until the connection ends. Captures still waiting
    /// for their reply then fail as unavailable.
    async fn watch(&self, mut conn: HubConn, info: HubInfo, calls: &mut mpsc::Receiver<Capture>) {
        let request = HubRequest::Watch {
            rid: 1,
            stream: true,
        };
        // Do not publish a partial map.
        let sessions = match conn.snapshot(&request).await {
            Ok(sessions) => sessions,
            Err(error) => {
                tracing::warn!(?error, "the hub did not complete watch");
                return;
            }
        };
        let sessions = sessions.into_iter().map(|s| (s.sid.clone(), Arc::new(s)));
        self.set(HubStatus::Up(info), sessions.collect());
        let mut rid = 1;
        let mut pending: HashMap<u64, Reply> = HashMap::new();
        loop {
            tokio::select! {
                msg = conn.recv() => match msg {
                    None => return,
                    Some(msg) => self.hub_msg(msg, &mut pending),
                },
                Some(call) = calls.recv() => {
                    // The caller gave up already.
                    if call.reply.is_closed() {
                        continue;
                    }
                    rid += 1;
                    let req = HubRequest::PtyCapture { rid, sid: call.sid, lines: Some(call.lines) };
                    if conn.send(&req).await.is_err() {
                        return;
                    }
                    pending.retain(|_, reply| !reply.is_closed());
                    pending.insert(rid, call.reply);
                }
            }
        }
    }

    fn hub_msg(&self, msg: HubMessage, pending: &mut HashMap<u64, Reply>) {
        match msg {
            HubMessage::Session { session } => {
                let session = Arc::<Summary>::from(session);
                self.numbers.hub(&session);
                self.publish(session);
            }
            HubMessage::Gone { sid, epoch } => {
                let mut state = self.state();
                if state
                    .sessions
                    .get(&sid)
                    .is_some_and(|s| s.created_at == epoch)
                {
                    state.sessions.remove(&sid);
                }
                let _ = self.feed.send(FeedMsg::Gone { sid, epoch });
            }
            HubMessage::Ok { rid, result } => {
                if let Some(reply) = pending.remove(&rid) {
                    let text = serde_json::from_value::<CaptureReply>(Value::Object(result))
                        .map(|c| c.text)
                        .map_err(|_| {
                            CallError::Refused(ErrorCode::Internal, "bad capture reply".into())
                        });
                    let _ = reply.send(text);
                }
            }
            HubMessage::Err {
                rid: Some(rid),
                code,
                message,
                ..
            } => {
                if let Some(reply) = pending.remove(&rid) {
                    let _ = reply.send(Err(CallError::Refused(code, message)));
                }
            }
            _ => {}
        }
    }

    fn state(&self) -> MutexGuard<'_, HubState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn publish(&self, session: Arc<Summary>) {
        let mut state = self.state();
        let old = state
            .sessions
            .insert(session.sid.clone(), Arc::clone(&session));
        let _ = self.feed.send(FeedMsg::Session(Arc::clone(&session)));
        drop(state);
        drop(old);
        self.number_late(&session);
    }

    /// The first numbering may have begun and read the sessions before this one was
    /// among them.
    fn number_late(&self, session: &Arc<Summary>) {
        if self.numbers.hub(session) {
            let state = self.state();
            if let Some(now) = state.sessions.get(&session.sid) {
                let _ = self.feed.send(FeedMsg::Session(Arc::clone(now)));
            }
        }
    }

    fn set(&self, new: HubStatus, sessions: BTreeMap<String, Arc<Summary>>) {
        let mut by_age: Vec<_> = sessions.values().cloned().collect();
        by_age.sort_by_key(|s| s.created_at);
        for s in &by_age {
            self.numbers.hub(s);
        }
        let mut state = self.state();
        let old = std::mem::replace(&mut state.sessions, sessions);
        let changed = state.status != new;
        let name = new.name();
        if changed {
            state.status = new.clone();
            let _ = self.feed.send(FeedMsg::Hub(new));
        }
        drop(state);
        if changed {
            tracing::info!(status = name, "hub status");
        }
        drop(old);
        for s in &by_age {
            self.number_late(s);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The session comes while the first numbering begins, too late for its list.
    #[test]
    fn a_session_that_misses_the_first_numbering_is_numbered_and_told_again() {
        let dir = tempfile::tempdir().unwrap();
        let numbers = Arc::new(Numbers::load(dir.path()));
        let (feed, mut told) = broadcast::channel(8);
        let state = HubState {
            status: HubStatus::Down,
            sessions: BTreeMap::new(),
        };
        let control = Control {
            state: Arc::new(Mutex::new(state)),
            feed,
            numbers: numbers.clone(),
        };
        let session = crate::number::tests::hub("late", 5);
        assert!(!numbers.hub(&session));
        numbers.all(&[], &[]);
        control.publish(session.clone());
        assert_eq!(numbers.of_hub(&session).unwrap().to_string(), "1");
        for _ in 0..2 {
            assert!(matches!(told.try_recv(), Ok(FeedMsg::Session(s)) if s.sid == "late"));
        }
        control.publish(session);
        assert!(told.try_recv().is_ok() && told.try_recv().is_err());
    }

    #[test]
    fn builds_decide_staleness_when_both_sides_have_one() {
        // (hub version, hub build, web version, web build, stale)
        let table = [
            ("0.1.0", Some("a"), "0.1.0", Some("b"), true),
            ("0.1.0", Some("a"), "0.2.0", Some("a"), false),
            ("0.1.0", Some("a"), "0.1.0", Some("a"), false),
            ("0.1.0", Some("a"), "0.1.0", None, false),
            ("0.1.0", Some("a"), "0.2.0", None, true),
            ("0.1.0", None, "0.1.0", Some("b"), false),
            ("0.1.0", None, "0.2.0", Some("b"), true),
            ("0.1.0", None, "0.1.0", None, false),
            ("0.1.0", None, "0.2.0", None, true),
        ];
        for (hv, hb, wv, wb, want) in table {
            assert_eq!(stale(hv, hb, wv, wb), want, "{hv} {hb:?} {wv} {wb:?}");
        }
    }
}

#[cfg(test)]
pub(crate) mod ready_tests;
