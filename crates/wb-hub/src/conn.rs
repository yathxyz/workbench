//! One `hub.sock` connection: the peer check, the handshake, the request reader and the
//! writer task that drains the connection's [`OutQ`].

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use rustix::process::geteuid;
use serde::Serialize;
use serde_json::{Map, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tracing::{debug, warn};
use wb_proto::hub::{
    Agent, ErrorCode, Host, HubMessage, HubRequest, Kind, PROMPT_EPOCH_MAX, PROTO, Resume,
    SpawnAcp, SpawnPty,
};
use wb_proto::limits::{CAPTURE_MAX, HELLO_TIMEOUT, MAX_LINE, PTY_INPUT_FRAME, REQS_IN_FLIGHT};
use wb_proto::line::encode;

use crate::Ctx;
use crate::acp::{self, Act};
use crate::env::check_client_env;
use crate::outq::{OutQ, WriteItem};
use crate::pty::{self, Cmd, Open};
use crate::registry::SessionCmd;
use crate::snapshot::{ARGV_BYTES_MAX, ARGV_MAX};

/// How long a connection whose client stopped sending may take to deliver the replies
/// it still owes; a `kill{forget:true}` waits for the exit, up to about 3 s for a PTY
/// and about 8 s for an agent.
const LINGER: Duration = Duration::from_secs(10);
/// `pty.capture` lines when the request names none.
const CAPTURE_DEFAULT: u32 = 200;

pub type ConnId = u64;

type Lines = BufReader<OwnedReadHalf>;

/// A connection that receives events.
#[derive(Clone)]
pub struct Viewer {
    pub id: ConnId,
    pub outq: Arc<OutQ>,
}

/// Where the one reply to a request goes. It holds one of the connection's in-flight
/// permits until it is sent or dropped. Dropped unsent, which happens when a session
/// actor panics with the request in hand, it answers `err{code:"internal"}`.
pub struct Reply {
    rid: u64,
    outq: Arc<OutQ>,
    sent: bool,
    _permit: Option<OwnedSemaphorePermit>,
}

impl Reply {
    #[cfg(test)]
    pub(crate) fn for_test(rid: u64, outq: Arc<OutQ>) -> Self {
        Self {
            rid,
            outq,
            sent: false,
            _permit: None,
        }
    }

    pub fn ok(mut self, result: &impl Serialize) {
        self.send(&HubMessage::ok(self.rid, result));
    }

    /// The empty `ok` reply, `{}`.
    pub fn done(mut self) {
        self.send(&HubMessage::Ok {
            rid: self.rid,
            result: Map::new(),
        });
    }

    pub fn err(mut self, code: ErrorCode, message: impl Into<String>) {
        self.send(&error(Some(self.rid), None, code, message.into()));
    }

    fn send(&mut self, msg: &HubMessage) {
        self.sent = true;
        self.outq.push_reply(line(msg));
    }
}

impl Drop for Reply {
    fn drop(&mut self) {
        if !self.sent {
            let msg = "session reloaded".into();
            self.send(&error(Some(self.rid), None, ErrorCode::Internal, msg));
        }
    }
}

/// One encoded message line, ready to share between connections.
pub fn line(msg: &impl Serialize) -> Arc<[u8]> {
    encode(msg).into()
}

fn error(rid: Option<u64>, sid: Option<String>, code: ErrorCode, message: String) -> HubMessage {
    HubMessage::Err {
        rid,
        sid,
        code,
        message,
    }
}

/// `^[A-Za-z0-9_-]{1,64}$`. Sids become file names, so this also guards paths.
pub fn valid_sid(sid: &str) -> bool {
    (1..=64).contains(&sid.len())
        && sid
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Serves one accepted connection until either side closes it.
pub async fn serve(ctx: Arc<Ctx>, stream: UnixStream, id: ConnId) {
    match stream.peer_cred() {
        Ok(cred) if cred.uid() == geteuid().as_raw() || cred.uid() == 0 => {}
        Ok(cred) => {
            warn!(uid = cred.uid(), pid = ?cred.pid(), "refused a connection from another user");
            return;
        }
        Err(e) => {
            warn!("reading peer credentials: {e}");
            return;
        }
    }
    let (rd, mut wr) = stream.into_split();
    if wr.write_all(&encode(&hello(&ctx))).await.is_err() {
        return;
    }
    let mut lines = BufReader::new(rd);
    let first = match tokio::time::timeout(HELLO_TIMEOUT, read_line(&mut lines)).await {
        Ok(Ok(Some(first))) => first,
        _ => return,
    };
    if let Err((code, message)) = handshake(&first) {
        let _ = wr
            .write_all(&encode(&error(None, None, code, message)))
            .await;
        return;
    }

    let outq = Arc::new(OutQ::default());
    tokio::spawn(write_loop(wr, outq.clone()));
    let mut conn = Conn {
        ctx,
        id,
        outq,
        permits: Arc::new(Semaphore::new(REQS_IN_FLIGHT)),
        opened: HashSet::new(),
    };
    while let Some(line) = conn.next_line(&mut lines).await {
        conn.dispatch(&line).await;
    }
    conn.close().await;
}

fn hello(ctx: &Ctx) -> HubMessage {
    HubMessage::Hello {
        proto: PROTO,
        server: "wb-hub".into(),
        version: env!("CARGO_PKG_VERSION").into(),
        build: option_env!("WB_HUB_BUILD").map(Into::into),
        host: ctx.cfg.host.clone(),
        pid: std::process::id(),
        started_at: ctx.started_at,
        agents: ctx
            .cfg
            .agents
            .iter()
            .map(|(name, a)| Agent {
                name: name.clone(),
                label: a.label.clone(),
            })
            .collect(),
        shells: ctx.cfg.available_shells(),
        default_shell: ctx.cfg.default_shell.clone(),
        acp_config: true,
        acp_worktree: ctx.cfg.git.is_some(),
        acp_task: true,
        // The directory comes from a transcript, which an agent of another user could write.
        acp_fork: ctx.cfg.agent_worker.is_none(),
        session_action_epoch: true,
        acp_incarnation_actions: true,
        prompt_receipts: true,
        hosts: ctx
            .cfg
            .hosts
            .iter()
            .map(|(name, h)| Host {
                name: name.clone(),
                agents: h
                    .agents
                    .iter()
                    .map(|(name, a)| Agent {
                        name: name.clone(),
                        label: a.label.clone(),
                    })
                    .collect(),
            })
            .collect(),
    }
}

/// Checks the client's hello; the error is sent before closing.
fn handshake(first: &str) -> Result<(), (ErrorCode, String)> {
    match serde_json::from_str::<HubRequest>(first) {
        Ok(HubRequest::Hello { proto: PROTO, .. }) => Ok(()),
        Ok(HubRequest::Hello { proto, .. }) => Err((
            ErrorCode::Proto,
            format!("this hub speaks proto {PROTO}, not {proto}"),
        )),
        _ => Err((ErrorCode::BadRequest, "expected hello".into())),
    }
}

/// One request line without its `\n`; `None` at end of input. A line over `MAX_LINE`
/// bytes, end of input inside a line and invalid UTF-8 are errors.
async fn read_line(r: &mut Lines) -> std::io::Result<Option<String>> {
    let mut line = Vec::new();
    (&mut *r)
        .take(MAX_LINE as u64 + 1)
        .read_until(b'\n', &mut line)
        .await?;
    match line.pop() {
        None => Ok(None),
        Some(b'\n') => String::from_utf8(line)
            .map(Some)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e)),
        Some(_) if line.len() >= MAX_LINE => Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "line longer than MAX_LINE",
        )),
        Some(_) => Err(std::io::ErrorKind::UnexpectedEof.into()),
    }
}

async fn write_loop(mut wr: OwnedWriteHalf, q: Arc<OutQ>) {
    while let Ok(Some(item)) = q.pop_write(|iov| wr.try_write_vectored(iov)).await {
        match item {
            WriteItem::Lines(w) => {
                if w.offset < w.line.len() {
                    tokio::select! {
                        r = wr.write_all(&w.line[w.offset..]) => if r.is_err() { break },
                        () = q.closed() => break,
                    }
                }
                for _ in 0..w.completed {
                    tokio::task::consume_budget().await;
                }
            }
            // Each page uses its own budgeted write_all; a failed watch writes
            // its final error before returning false and closing this queue.
            WriteItem::Snapshot(snapshot) => tokio::select! {
                r = snapshot.write(&mut wr) => if !matches!(r, Ok(true)) { break },
                () = q.closed() => break,
            },
        }
    }
    q.close();
}

struct Conn {
    ctx: Arc<Ctx>,
    id: ConnId,
    outq: Arc<OutQ>,
    permits: Arc<Semaphore>,
    /// Every sid this connection opened, to detach from when it closes.
    opened: HashSet<String>,
}

impl Conn {
    /// The next request line. `None` ends the connection: end of input, a line over
    /// `MAX_LINE` or not UTF-8, or a closed `OutQ`. No line is read while the `OutQ`
    /// is at its cap.
    async fn next_line(&self, lines: &mut Lines) -> Option<String> {
        self.outq.room().await.ok()?;
        tokio::select! {
            next = read_line(lines) => next.unwrap_or_else(|e| {
                debug!(conn = self.id, "closing: {e}");
                None
            }),
            () = self.outq.closed() => None,
        }
    }

    async fn dispatch(&mut self, text: &str) {
        let v: Value = match serde_json::from_str(text) {
            Ok(v) => v,
            Err(e) => {
                return self.error(None, None, ErrorCode::BadRequest, format!("not JSON: {e}"));
            }
        };
        let rid = v.get("rid").and_then(Value::as_u64);
        // Diagnostic echoes must not grow the reply beyond the framing limit.
        let t = v.get("t").and_then(Value::as_str).unwrap_or_default();
        let t = t[..t.floor_char_boundary(128)].to_owned();
        let req = match serde_json::from_value::<HubRequest>(v) {
            Ok(req) => req,
            Err(e) => {
                let why = e.to_string();
                let why = &why[..why.floor_char_boundary(256)];
                return self.error(
                    rid,
                    None,
                    ErrorCode::BadRequest,
                    format!("bad {t:?}: {why}"),
                );
            }
        };
        if rid == Some(0) {
            return self.error(
                rid,
                None,
                ErrorCode::BadRequest,
                "rid must be nonzero".into(),
            );
        }
        match req {
            HubRequest::Hello { .. } => {
                let msg = "hello was already exchanged".into();
                self.error(None, None, ErrorCode::BadRequest, msg);
            }
            HubRequest::List { rid, stream } => self.ctx.registry.list(&self.outq, rid, stream),
            HubRequest::Watch { rid, stream } => {
                self.ctx.registry.watch(self.viewer(), rid, stream)
            }
            HubRequest::SessionKill {
                rid,
                sid,
                epoch,
                forget,
            } => {
                if !valid_sid(&sid) {
                    return self.error(
                        Some(rid),
                        None,
                        ErrorCode::BadRequest,
                        "invalid sid".into(),
                    );
                }
                let reply = self.reply(rid).await;
                self.ctx.registry.kill(&sid, epoch, forget, reply).await;
            }
            HubRequest::PtyOpen {
                rid,
                sid,
                cols,
                rows,
                spawn,
                resume,
                expected_epoch,
            } => {
                self.open(rid, sid, (cols, rows), spawn, resume, expected_epoch)
                    .await
            }
            HubRequest::PtyDetach { rid, sid } => {
                let conn = self.id;
                self.to_session(rid, sid, None, |reply, _| Cmd::Detach {
                    conn,
                    reply: Some(reply),
                })
                .await;
            }
            HubRequest::PtyInput { sid, d, epoch } => self.input(sid, d, epoch).await,
            HubRequest::PtyResize {
                sid,
                cols,
                rows,
                epoch,
            } => {
                if !valid_sid(&sid) {
                    return self.error(None, None, ErrorCode::BadRequest, "invalid sid".into());
                }
                self.pty_action(
                    &sid,
                    Cmd::Resize {
                        cols,
                        rows,
                        authority: epoch.map(|epoch| (epoch, self.id)),
                    },
                )
                .await;
            }
            HubRequest::PtyKill {
                rid,
                sid,
                forget,
                epoch,
            } => {
                self.to_session(rid, sid, epoch, |reply, epoch| Cmd::Kill {
                    epoch,
                    forget,
                    reply,
                })
                .await;
            }
            HubRequest::PtyCapture { rid, sid, lines } => {
                let lines = lines.unwrap_or(CAPTURE_DEFAULT).min(CAPTURE_MAX as u32) as usize;
                self.to_session(rid, sid, None, |reply, _| Cmd::Capture { lines, reply })
                    .await;
            }
            HubRequest::AcpOpen {
                rid,
                sid,
                since,
                epoch,
                spawn,
            } => self.acp_open(rid, sid, since, epoch, spawn).await,
            HubRequest::AcpDetach { rid, sid } => {
                let conn = self.id;
                self.to_session(rid, sid, None, |reply, _| acp::Cmd::Detach {
                    conn,
                    reply: Some(reply),
                })
                .await;
            }
            HubRequest::AcpPrompt {
                rid,
                sid,
                prompt,
                epoch,
            } => self.act(rid, sid, epoch, Act::Prompt(prompt)).await,
            HubRequest::AcpSubmitPrompt {
                rid,
                sid,
                epoch,
                submission_id,
                content,
            } => {
                if epoch > PROMPT_EPOCH_MAX || !valid_sid(&submission_id) {
                    return self.error(
                        Some(rid),
                        None,
                        ErrorCode::BadRequest,
                        "invalid prompt key".into(),
                    );
                }
                self.act(
                    rid,
                    sid,
                    Some(epoch),
                    Act::SubmitPrompt {
                        submission_id,
                        content,
                    },
                )
                .await;
            }
            HubRequest::AcpPromptReceipt {
                rid,
                sid,
                epoch,
                submission_id,
            } => {
                if epoch > PROMPT_EPOCH_MAX || !valid_sid(&sid) || !valid_sid(&submission_id) {
                    return self.error(
                        Some(rid),
                        None,
                        ErrorCode::BadRequest,
                        "invalid prompt key".into(),
                    );
                }
                acp::prompt_receipt(&self.ctx, sid, epoch, submission_id, self.reply(rid).await)
                    .await;
            }
            HubRequest::AcpCancel { rid, sid, epoch } => {
                self.act(rid, sid, epoch, Act::Cancel).await
            }
            HubRequest::AcpPermission {
                rid,
                sid,
                req,
                epoch,
                outcome,
            } => {
                let act = Act::Permission {
                    req,
                    epoch,
                    outcome,
                };
                self.act(rid, sid, None, act).await;
            }
            HubRequest::AcpElicitation {
                rid,
                sid,
                req,
                epoch,
                response,
            } => {
                let act = Act::Elicitation {
                    req,
                    epoch,
                    response,
                };
                self.act(rid, sid, None, act).await;
            }
            HubRequest::AcpSetMode {
                rid,
                sid,
                mode_id,
                epoch,
            } => self.act(rid, sid, epoch, Act::SetMode(mode_id)).await,
            HubRequest::AcpSetConfigOption {
                rid,
                sid,
                epoch,
                check_epoch_first,
                config_id,
                value,
            } => {
                self.act(
                    rid,
                    sid,
                    check_epoch_first.then_some(epoch),
                    Act::SetConfigOption {
                        epoch,
                        config_id,
                        value,
                    },
                )
                .await;
            }
            HubRequest::AcpSetTask { rid, sid, task } => {
                self.act(rid, sid, None, Act::SetTask(task)).await;
            }
            HubRequest::AcpSetPolicy {
                rid,
                sid,
                epoch,
                policy,
            } => {
                self.act(rid, sid, None, Act::SetPolicy { epoch, policy })
                    .await;
            }
            HubRequest::AcpSeen { rid, sid, seq } => self.act(rid, sid, None, Act::Seen(seq)).await,
            HubRequest::AcpRevive { rid, sid, epoch } => {
                self.act(rid, sid, epoch, Act::Revive).await
            }
            HubRequest::AcpAuthenticate {
                rid,
                sid,
                method_id,
                epoch,
            } => {
                self.act(rid, sid, epoch, Act::Authenticate(method_id))
                    .await
            }
            HubRequest::AcpKill {
                rid,
                sid,
                forget,
                idle,
                epoch,
            } => {
                self.act(rid, sid, epoch, Act::Kill { forget, idle }).await;
            }
            HubRequest::AcpRemoveWorktree { rid, sid } => {
                self.act(rid, sid, None, Act::RemoveWorktree).await;
            }
            HubRequest::Unknown => {
                self.error(
                    rid,
                    None,
                    ErrorCode::UnknownType,
                    format!("unknown request {t:?}"),
                );
            }
        }
    }

    async fn open(
        &mut self,
        rid: u64,
        sid: String,
        (cols, rows): (u32, u32),
        spawn: Option<SpawnPty>,
        resume: Option<Resume>,
        expected_epoch: Option<u64>,
    ) {
        if !valid_sid(&sid) {
            return self.error(Some(rid), None, ErrorCode::BadRequest, "invalid sid".into());
        }
        if expected_epoch.is_some() && spawn.is_some() {
            return self.error(
                Some(rid),
                None,
                ErrorCode::BadRequest,
                "expectedEpoch cannot be combined with spawn".into(),
            );
        }
        if let Some(Err(msg)) = spawn.as_ref().map(check_spawn) {
            return self.error(Some(rid), None, ErrorCode::BadRequest, msg);
        }
        if let Some(Err(msg)) = self.kind_check::<Cmd>(&sid) {
            return self.error(Some(rid), None, ErrorCode::KindMismatch, msg);
        }
        let open = Open {
            viewer: self.viewer(),
            cols,
            rows,
            spawn: spawn.map(Box::new),
            resume,
            expected_epoch,
            reply: self.reply(rid).await,
        };
        self.opened.insert(sid.clone());
        pty::open(self.ctx.clone(), sid, open).await;
    }

    async fn acp_open(
        &mut self,
        rid: u64,
        sid: String,
        since: u64,
        epoch: Option<u64>,
        spawn: Option<SpawnAcp>,
    ) {
        if !valid_sid(&sid) {
            return self.error(Some(rid), None, ErrorCode::BadRequest, "invalid sid".into());
        }
        if let Some(Err(msg)) = self.kind_check::<acp::Cmd>(&sid) {
            return self.error(Some(rid), None, ErrorCode::KindMismatch, msg);
        }
        let open = acp::Open {
            viewer: self.viewer(),
            since,
            epoch,
            spawn: spawn.map(Box::new),
            reply: self.reply(rid).await,
        };
        self.opened.insert(sid.clone());
        acp::open(self.ctx.clone(), sid, open).await;
    }

    async fn act(&self, rid: u64, sid: String, epoch: Option<u64>, act: Act) {
        self.to_session(rid, sid, epoch, |reply, epoch| acp::Cmd::Act {
            epoch,
            act,
            reply,
        })
        .await;
    }

    /// `Some(Err)` if `sid` is a session of the other kind than `C`.
    fn kind_check<C: SessionCmd>(&self, sid: &str) -> Option<Result<(), String>> {
        let kind = self.ctx.registry.kind(sid)?;
        Some(if kind == C::KIND {
            Ok(())
        } else {
            let kind = if kind == Kind::Pty { "pty" } else { "acp" };
            Err(format!("{sid} is a {kind} session"))
        })
    }

    async fn to_session<C: SessionCmd>(
        &self,
        rid: u64,
        sid: String,
        epoch: Option<u64>,
        cmd: impl FnOnce(Reply, Option<u64>) -> C,
    ) {
        if !valid_sid(&sid) {
            return self.error(Some(rid), None, ErrorCode::BadRequest, "invalid sid".into());
        }
        if epoch.is_some() {
            let cmd = cmd(self.reply(rid).await, epoch);
            return self.ctx.registry.deliver(&sid, cmd).await;
        }
        // Legacy kind mismatches do not wait for a reply permit. After waiting,
        // a missing typed sender (including a changed kind) is always not_found.
        if let Some(Err(msg)) = self.kind_check::<C>(&sid) {
            return self.error(Some(rid), None, ErrorCode::KindMismatch, msg);
        }
        let reply = self.reply(rid).await;
        match self.ctx.registry.sender::<C>(&sid) {
            Some(tx) => {
                if let Err(unsent) = tx.send(cmd(reply, None)).await {
                    unsent
                        .0
                        .refuse(ErrorCode::NotFound, format!("no session {sid}"));
                }
            }
            None => reply.err(ErrorCode::NotFound, format!("no session {sid}")),
        }
    }

    async fn input(&self, sid: String, d: String, epoch: Option<u64>) {
        if !valid_sid(&sid) {
            return self.error(None, None, ErrorCode::BadRequest, "invalid sid".into());
        }
        if d.len() > PTY_INPUT_FRAME {
            let msg = format!("pty.input is limited to {PTY_INPUT_FRAME} bytes");
            return self.error(None, Some(sid), ErrorCode::BadRequest, msg);
        }
        self.pty_action(
            &sid,
            Cmd::Input {
                d,
                from: self.outq.clone(),
                authority: epoch.map(|epoch| (epoch, self.id)),
            },
        )
        .await;
    }

    async fn pty_action(&self, sid: &str, cmd: Cmd) {
        if cmd.expected_epoch().is_some() {
            self.ctx.registry.deliver(sid, cmd).await;
        } else if let Some(tx) = self.ctx.registry.sender::<Cmd>(sid) {
            let _ = tx.send(cmd).await;
        }
    }

    fn viewer(&self) -> Viewer {
        Viewer {
            id: self.id,
            outq: self.outq.clone(),
        }
    }

    /// A reply route for `rid`; waits while `REQS_IN_FLIGHT` replies are outstanding.
    async fn reply(&self, rid: u64) -> Reply {
        Reply {
            rid,
            outq: self.outq.clone(),
            sent: false,
            _permit: self.permits.clone().acquire_owned().await.ok(),
        }
    }

    /// An `err` reply when `rid` is known, else an asynchronous `err` event.
    fn error(&self, rid: Option<u64>, sid: Option<String>, code: ErrorCode, message: String) {
        let msg = line(&error(rid, sid, code, message));
        if rid.is_some() {
            self.outq.push_reply(msg);
        } else {
            let _ = self.outq.push_event(msg);
        }
    }

    /// Ends the connection after its input ended. The client may have shut down only its
    /// sending side, so the replies it is still owed go out first, within [`LINGER`].
    async fn close(self) {
        self.ctx.registry.unwatch(self.id);
        let conn = self.id;
        for sid in &self.opened {
            if let Some(tx) = self.ctx.registry.sender::<Cmd>(sid) {
                let _ = tx.send(Cmd::Detach { conn, reply: None }).await;
            } else if let Some(tx) = self.ctx.registry.sender::<acp::Cmd>(sid) {
                let _ = tx.send(acp::Cmd::Detach { conn, reply: None }).await;
            }
        }
        let owed = async {
            // A reply holds its permit until it is queued.
            let _ = self.permits.acquire_many(REQS_IN_FLIGHT as u32).await;
            self.outq.finish();
            self.outq.closed().await;
        };
        let _ = tokio::time::timeout(LINGER, async {
            tokio::select! {
                () = owed => {}
                () = self.outq.closed() => {}
            }
        })
        .await;
        self.outq.close();
    }
}

/// The limits of `SpawnPty` (DESIGN §3.2.7); an error is a `bad_request` message.
fn check_spawn(s: &SpawnPty) -> Result<(), String> {
    if !(1..=ARGV_MAX).contains(&s.argv.len()) {
        return Err(format!("argv must have 1 to {ARGV_MAX} items"));
    }
    if s.argv.iter().map(String::len).sum::<usize>() > ARGV_BYTES_MAX {
        return Err(format!("argv exceeds {ARGV_BYTES_MAX} bytes"));
    }
    if s.argv[0].is_empty() || s.argv.iter().any(|a| a.contains('\0')) {
        return Err("argv[0] is empty or an argument contains NUL".into());
    }
    if let Some(cwd) = &s.cwd
        && (!cwd.starts_with('/') || cwd.contains('\0'))
    {
        return Err("cwd must be an absolute path".into());
    }
    if let Some(from) = &s.cwd_from
        && !valid_sid(from)
    {
        return Err("cwdFrom is not a valid sid".into());
    }
    if let Some(env) = &s.env {
        check_client_env(env)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spawn(argv: &[&str]) -> SpawnPty {
        SpawnPty {
            argv: argv.iter().map(|a| (*a).into()).collect(),
            shell: None,
            cwd: None,
            cwd_from: None,
            env: None,
        }
    }

    #[tokio::test(start_paused = true)]
    async fn hub_action_epoch_unguarded_kind_check_precedes_reply_permit() {
        use serde_json::json;
        use tokio::time::timeout;

        async fn next_reply(q: &OutQ) -> Value {
            let line = timeout(Duration::ZERO, q.pop()).await.unwrap().unwrap();
            serde_json::from_slice(&line).unwrap()
        }

        let dir = tempfile::tempdir().unwrap();
        let ctx = Arc::new(Ctx::for_test(dir.path()));
        let mut conn = Conn {
            ctx: ctx.clone(),
            id: 1,
            outq: Arc::default(),
            permits: Arc::new(Semaphore::new(REQS_IN_FLIGHT)),
            opened: HashSet::new(),
        };
        let epoch = 1;
        let mut rx = ctx.registry.restore::<Cmd>("job", epoch);
        let mut held = Vec::new();
        for rid in 1..=REQS_IN_FLIGHT {
            let request = json!({"t": "pty.capture", "rid": rid, "sid": "job"});
            conn.dispatch(&request.to_string()).await;
            let Cmd::Capture { reply, .. } = rx.try_recv().unwrap() else {
                panic!("expected a capture");
            };
            held.push(reply);
        }
        assert_eq!(conn.permits.available_permits(), 0);

        // A wrong-kind legacy action must answer even while every reply is held.
        let wrong = r#"{"t":"acp.cancel","rid":101,"sid":"job"}"#;
        timeout(Duration::ZERO, conn.dispatch(wrong))
            .await
            .expect("unguarded kind mismatch waited for a reply permit");
        assert_eq!(
            next_reply(&conn.outq).await,
            json!({"t":"err","rid":101,"code":"kind_mismatch","message":"job is a pty session"})
        );

        // A matching action does wait. If the kind changes in that window, the
        // subsequent typed sender lookup misses; it doesn't run the kind check again.
        let q = conn.outq.clone();
        let matching = r#"{"t":"pty.kill","rid":102,"sid":"job","forget":false}"#;
        let mut waiting = std::pin::pin!(conn.dispatch(matching));
        assert!(timeout(Duration::ZERO, &mut waiting).await.is_err());
        ctx.registry.forget("job", epoch, &[]);
        let _replacement = ctx.registry.restore::<acp::Cmd>("job", epoch + 1);
        held.pop().unwrap().done();
        assert_eq!(next_reply(&q).await["t"], "ok");
        timeout(Duration::ZERO, waiting).await.unwrap();
        assert_eq!(
            next_reply(&q).await,
            json!({"t":"err","rid":102,"code":"not_found","message":"no session job"})
        );
    }

    #[tokio::test(start_paused = true)]
    async fn dropping_the_reader_ends_the_writer_and_its_queue() {
        let (sender, reader) = UnixStream::pair().unwrap();
        sender.writable().await.unwrap();
        let reader = reader.into_std().unwrap();
        // Model another test's child inheriting the socket until exec.
        let inherited = reader.try_clone().unwrap();
        let (_, wr) = sender.into_split();
        let q = Arc::new(OutQ::default());
        q.push_reply(Arc::from(&b"first\n"[..]));
        q.push_reply(Arc::from(&b"second\n"[..]));
        // Close the socket in both directions, even while the duplicate exists.
        reader.shutdown(std::net::Shutdown::Both).unwrap();
        drop(reader);
        tokio::time::timeout(Duration::from_secs(2), write_loop(wr, q.clone()))
            .await
            .expect("writer hung after peer closed");
        assert!(q.room().await.is_err());
        drop(inherited);
    }

    #[tokio::test]
    async fn a_ready_replay_yields_before_draining_every_line() {
        let (sender, mut reader) = UnixStream::pair().unwrap();
        sender.writable().await.unwrap();
        let (_, wr) = sender.into_split();
        let q = Arc::new(OutQ::default());
        let line = Arc::<[u8]>::from(&b"x\n"[..]);
        for _ in 0..512 {
            q.push_reply(line.clone());
        }
        q.finish();

        let mut writer = std::pin::pin!(write_loop(wr, q));
        tokio::select! {
            biased;
            () = &mut writer => panic!("ready replay monopolized the worker"),
            () = std::future::ready(()) => {}
        }
        let mut buf = [0; 1024];
        let sent = reader.read(&mut buf).await.unwrap();
        assert!((1..buf.len()).contains(&sent));
        writer.await;
        reader.read_exact(&mut buf[sent..]).await.unwrap();
        assert!(buf.as_chunks::<2>().0.iter().all(|line| line == b"x\n"));
    }

    #[tokio::test]
    async fn a_snapshot_stays_between_queued_lines() {
        use crate::snapshot::{Snapshot, SnapshotMode};

        let (sender, mut reader) = UnixStream::pair().unwrap();
        let (_, wr) = sender.into_split();
        let q = Arc::new(OutQ::default());
        for line in [b"first\n".as_slice(), b"second\n"] {
            q.push_reply(Arc::from(line));
        }
        q.push_snapshot(Snapshot {
            rid: 1,
            mode: SnapshotMode::Stream { watch: true },
            sessions: Vec::new(),
        });
        for line in [b"third\n".as_slice(), b"fourth\n"] {
            q.push_event(Arc::from(line)).unwrap();
        }
        q.finish();

        let mut wire = String::new();
        tokio::time::timeout(Duration::from_secs(2), async {
            tokio::join!(write_loop(wr, q), reader.read_to_string(&mut wire)).1
        })
        .await
        .expect("writer did not finish")
        .unwrap();
        let mut lines = wire.lines();
        assert_eq!(lines.next(), Some("first"));
        assert_eq!(lines.next(), Some("second"));
        let reply: Value = serde_json::from_str(lines.next().unwrap()).unwrap();
        assert_eq!(reply, serde_json::json!({"t":"ok","rid":1,"sessions":[]}));
        assert!(lines.eq(["third", "fourth"]));
    }

    #[test]
    fn sids() {
        for ok in ["a", "n_k3m9x2", "A-b_9", &"x".repeat(64)] {
            assert!(valid_sid(ok), "{ok}");
        }
        for bad in ["", "../x", "a/b", "a.b", "a b", "é", &"x".repeat(65)] {
            assert!(!valid_sid(bad), "{bad}");
        }
    }

    #[test]
    fn spawn_limits() {
        assert!(check_spawn(&spawn(&["/bin/bash"])).is_ok());
        assert!(check_spawn(&spawn(&[])).is_err());
        assert!(check_spawn(&spawn(&[""])).is_err());
        assert!(check_spawn(&spawn(&["bash", "a\0b"])).is_err());
        let many: Vec<&str> = vec!["x"; 257];
        assert!(check_spawn(&spawn(&many)).is_err());
        let big = "x".repeat(ARGV_BYTES_MAX);
        assert!(check_spawn(&spawn(&[&big])).is_ok());
        assert!(check_spawn(&spawn(&[&big, "y"])).is_err());
        let mut s = spawn(&["bash"]);
        s.cwd = Some("relative".into());
        assert!(check_spawn(&s).is_err());
        s.cwd = Some("/tmp".into());
        s.cwd_from = Some("../up".into());
        assert!(check_spawn(&s).is_err());
        s.cwd_from = Some("n_1".into());
        s.env = Some([("BAD-KEY".to_string(), "v".to_string())].into());
        assert!(check_spawn(&s).is_err());
    }

    #[test]
    fn handshake_rules() {
        assert!(handshake(r#"{"t":"hello","proto":1,"client":"t"}"#).is_ok());
        let code = |line| handshake(line).unwrap_err().0;
        assert_eq!(
            code(r#"{"t":"hello","proto":2,"client":"t"}"#),
            ErrorCode::Proto
        );
        assert_eq!(code(r#"{"t":"list","rid":1}"#), ErrorCode::BadRequest);
        assert_eq!(code("not json"), ErrorCode::BadRequest);
    }
}
