//! Every session by sid, with its latest Summary, and the `watch` subscribers.
//!
//! One `std::sync::Mutex` guards it, and nothing awaits while holding it. Pushing to a
//! connection's `OutQ` never blocks, so events to watchers go out under the lock, which
//! makes `watch` gap-free: the snapshot reply and the registration happen in one
//! critical section.

use std::collections::BTreeMap;
use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard, mpsc};
use wb_proto::hub::{ErrorCode, HubMessage, Kind, Summary};

use crate::conn::{ConnId, Reply, Viewer, line};
use crate::outq::OutQ;
use crate::snapshot::{self, Snapshot, SnapshotMode};
use crate::{acp, lock, now_ms, pty, store};

/// Commands a session actor buffers before senders wait.
const CMD_QUEUE: usize = 8;

const EPOCH_FILE: &str = "last-created";

struct Epochs {
    dir: PathBuf,
    last: u64,
    // A duplicate of run's flocked descriptor (the same open file description).
    // Even if run unwinds, a detached persist keeps the lock through its rename.
    instance_lock: Option<File>,
}

impl Epochs {
    async fn reserve(
        epochs: OwnedMutexGuard<Self>,
        now: u64,
    ) -> io::Result<(u64, OwnedMutexGuard<Self>)> {
        let epoch = now.max(
            epochs
                .last
                .checked_add(1)
                .ok_or_else(|| io::Error::other("session epochs exhausted"))?,
        );
        Ok((epoch, Self::persist(epochs, epoch).await?))
    }

    /// Move the lock into the write: even cancelling the creator cannot detach a
    /// write from the mutex that fences other reservations and hub shutdown.
    async fn persist(
        mut epochs: OwnedMutexGuard<Self>,
        epoch: u64,
    ) -> io::Result<OwnedMutexGuard<Self>> {
        tokio::task::spawn_blocking(move || {
            store::write_atomic(&epochs.dir, EPOCH_FILE, epoch.to_string().as_bytes())?;
            epochs.last = epoch;
            Ok(epochs)
        })
        .await?
    }
}

pub struct Registry {
    inner: Mutex<Inner>,
    // Only creators serialize with disk I/O; existing sessions and watches do not.
    epochs: Arc<AsyncMutex<Epochs>>,
}

#[derive(Default)]
struct Inner {
    sessions: BTreeMap<String, Entry>,
    watchers: Vec<Viewer>,
    /// Set by [`Registry::stop`]: no session is created any more.
    stopping: bool,
}

impl Inner {
    fn existing<C: SessionCmd>(&self, sid: &str, create: bool) -> Option<Route<C>> {
        if let Some(e) = self.sessions.get(sid) {
            Some(C::unwrap(&e.tx).map_or(Route::NotFound, Route::Send))
        } else if !create {
            Some(Route::NotFound)
        } else if self.stopping {
            Some(Route::Stopping)
        } else {
            None
        }
    }

    fn insert<C: SessionCmd>(&mut self, sid: &str, created_at: u64) -> mpsc::Receiver<C> {
        let (tx, rx) = mpsc::channel(CMD_QUEUE);
        self.sessions.insert(
            sid.to_owned(),
            Entry {
                created_at,
                tx: C::wrap(tx),
                summary: None,
            },
        );
        rx
    }

    fn summaries(&self) -> impl Clone + Iterator<Item = &Arc<Summary>> {
        self.sessions.values().filter_map(|e| e.summary.as_ref())
    }

    /// Look up an incarnation even before its first Summary is published.
    fn action_sender(&self, sid: &str, epoch: Option<u64>) -> Result<&Tx, (ErrorCode, String)> {
        let entry = self
            .sessions
            .get(sid)
            .ok_or_else(|| (ErrorCode::NotFound, format!("no session {sid}")))?;
        if epoch.is_some_and(|epoch| epoch != entry.created_at) {
            return Err((ErrorCode::Stale, "the session was created again".into()));
        }
        Ok(&entry.tx)
    }

    fn snapshot(&self, rid: u64, mode: SnapshotMode) -> Snapshot {
        let mut sessions = Vec::with_capacity(self.sessions.len());
        sessions.extend(self.summaries().cloned());
        Snapshot {
            rid,
            mode,
            sessions,
        }
    }
}

struct Entry {
    created_at: u64,
    tx: Tx,
    /// `None` until the actor's first publish: the session is still being created and
    /// is invisible to `list` and `watch`.
    summary: Option<Arc<Summary>>,
}

impl Entry {
    fn pid(&self) -> Option<u32> {
        self.summary.as_ref()?.pty.as_ref()?.pid
    }
}

/// The command sender of a session's actor; pty and acp share one sid namespace.
#[derive(Clone)]
pub enum Tx {
    Pty(mpsc::Sender<pty::Cmd>),
    Acp(mpsc::Sender<acp::Cmd>),
}

impl Tx {
    fn kind(&self) -> Kind {
        match self {
            Tx::Pty(_) => Kind::Pty,
            Tx::Acp(_) => Kind::Acp,
        }
    }
}

/// The command type of one session kind.
pub trait SessionCmd: Sized {
    const KIND: Kind;
    fn wrap(tx: mpsc::Sender<Self>) -> Tx;
    /// The sender in `tx` if it is of this kind.
    fn unwrap(tx: &Tx) -> Option<mpsc::Sender<Self>>;
    /// The caller's routing guard, retained on the command in case it is redelivered.
    fn expected_epoch(&self) -> Option<u64>;
    /// Answers a command that the session can no longer carry out.
    fn refuse(self, code: ErrorCode, message: impl Into<String>);
}

impl SessionCmd for pty::Cmd {
    const KIND: Kind = Kind::Pty;
    fn wrap(tx: mpsc::Sender<Self>) -> Tx {
        Tx::Pty(tx)
    }
    fn unwrap(tx: &Tx) -> Option<mpsc::Sender<Self>> {
        match tx {
            Tx::Pty(tx) => Some(tx.clone()),
            Tx::Acp(_) => None,
        }
    }
    fn expected_epoch(&self) -> Option<u64> {
        match self {
            pty::Cmd::Open(open) => open.expected_epoch,
            pty::Cmd::Input { authority, .. } | pty::Cmd::Resize { authority, .. } => {
                authority.map(|(epoch, _)| epoch)
            }
            pty::Cmd::Kill { epoch, .. } => *epoch,
            _ => None,
        }
    }
    fn refuse(self, code: ErrorCode, message: impl Into<String>) {
        pty::Cmd::refuse(self, code, message);
    }
}

impl SessionCmd for acp::Cmd {
    const KIND: Kind = Kind::Acp;
    fn wrap(tx: mpsc::Sender<Self>) -> Tx {
        Tx::Acp(tx)
    }
    fn unwrap(tx: &Tx) -> Option<mpsc::Sender<Self>> {
        match tx {
            Tx::Acp(tx) => Some(tx.clone()),
            Tx::Pty(_) => None,
        }
    }
    fn expected_epoch(&self) -> Option<u64> {
        match self {
            acp::Cmd::Act { epoch, .. } => *epoch,
            _ => None,
        }
    }
    fn refuse(self, code: ErrorCode, message: impl Into<String>) {
        acp::Cmd::refuse(self, code, message);
    }
}

/// Where a `*.open` goes. A sid held by the other kind is `NotFound`; requests are
/// checked against [`Registry::kind`] first, so that only happens in a race.
pub enum Route<C> {
    /// To this existing session.
    Send(mpsc::Sender<C>),
    /// A new session was registered; the caller starts its actor on `rx`.
    Created {
        created_at: u64,
        rx: mpsc::Receiver<C>,
    },
    NotFound,
    /// The hub is stopping and creates no session.
    Stopping,
}

impl Registry {
    pub fn open(dir: &Path, instance_lock: &File) -> io::Result<Self> {
        let last = match std::fs::read_to_string(dir.join(EPOCH_FILE)) {
            Ok(text) => {
                let last = text
                    .parse()
                    .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
                // A previous seed may have renamed the mark but failed its directory sync.
                store::sync_dir(dir)?;
                last
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => 0,
            Err(e) => return Err(e),
        };
        Ok(Self {
            inner: Mutex::default(),
            epochs: Arc::new(AsyncMutex::new(Epochs {
                dir: dir.to_owned(),
                last,
                instance_lock: Some(instance_lock.try_clone()?),
            })),
        })
    }

    pub fn published_count(&self) -> usize {
        lock(&self.inner).summaries().count()
    }

    pub fn list(&self, outq: &OutQ, rid: u64, stream: bool) {
        let mode = if stream {
            SnapshotMode::Stream { watch: false }
        } else {
            SnapshotMode::LegacyList
        };
        let inner = lock(&self.inner);
        outq.push_snapshot(inner.snapshot(rid, mode));
    }

    /// Replies to `watch` with every Summary and subscribes `viewer` to later changes.
    pub fn watch(&self, viewer: Viewer, rid: u64, stream: bool) {
        let mode = if stream {
            SnapshotMode::Stream { watch: true }
        } else {
            SnapshotMode::LegacyWatch
        };
        let mut inner = lock(&self.inner);
        viewer.outq.push_snapshot(inner.snapshot(rid, mode));
        inner.watchers.retain(|w| w.id != viewer.id);
        inner.watchers.push(viewer);
    }

    pub fn unwatch(&self, conn: ConnId) {
        lock(&self.inner).watchers.retain(|w| w.id != conn);
    }

    /// The kind of the session registered for `sid`.
    pub fn kind(&self, sid: &str) -> Option<Kind> {
        lock(&self.inner).sessions.get(sid).map(|e| e.tx.kind())
    }

    /// The sender of the session for `sid`, if it is of kind `C`.
    pub fn sender<C: SessionCmd>(&self, sid: &str) -> Option<mpsc::Sender<C>> {
        lock(&self.inner)
            .sessions
            .get(sid)
            .and_then(|e| C::unwrap(&e.tx))
    }

    /// Compare the epoch and pin the actor's sender under the same lock.
    pub(crate) fn action_sender<C: SessionCmd>(
        &self,
        sid: &str,
        epoch: Option<u64>,
    ) -> Result<mpsc::Sender<C>, (ErrorCode, String)> {
        let inner = lock(&self.inner);
        let tx = inner.action_sender(sid, epoch)?;
        C::unwrap(tx).ok_or_else(|| {
            let kind = if tx.kind() == Kind::Pty { "pty" } else { "acp" };
            (
                ErrorCode::KindMismatch,
                format!("{sid} is a {kind} session"),
            )
        })
    }

    pub async fn deliver<C: SessionCmd>(&self, sid: &str, cmd: C) {
        match self.action_sender::<C>(sid, cmd.expected_epoch()) {
            Ok(tx) => send_to(sid, tx, cmd).await,
            Err((code, msg)) => cmd.refuse(code, msg),
        }
    }

    /// A guarded DELETE names an incarnation, not a kind inferred by its caller.
    pub async fn kill(&self, sid: &str, epoch: u64, forget: bool, reply: Reply) {
        let tx = lock(&self.inner).action_sender(sid, Some(epoch)).cloned();
        let epoch = Some(epoch);
        match tx {
            Ok(Tx::Pty(tx)) => {
                send_to(
                    sid,
                    tx,
                    pty::Cmd::Kill {
                        epoch,
                        forget,
                        reply,
                    },
                )
                .await
            }
            Ok(Tx::Acp(tx)) => {
                send_to(
                    sid,
                    tx,
                    acp::Cmd::Act {
                        epoch,
                        act: acp::Act::Kill {
                            forget,
                            idle: false,
                        },
                        reply,
                    },
                )
                .await
            }
            Err((code, msg)) => reply.err(code, msg),
        }
    }

    /// A queued open may just have recreated `sid`. Never redeliver guarded actions
    /// based on `sid` alone. Legacy unguarded commands still follow it if possible.
    pub async fn redeliver<C: SessionCmd>(&self, sid: &str, cmd: C) {
        if cmd.expected_epoch().is_some() {
            return self.deliver(sid, cmd).await;
        }
        const FORGOTTEN: &str = "the session was forgotten";
        match self.sender(sid) {
            Some(tx) => {
                if let Err(unsent) = tx.send(cmd).await {
                    unsent.0.refuse(ErrorCode::NotFound, FORGOTTEN);
                }
            }
            None => cmd.refuse(ErrorCode::NotFound, FORGOTTEN),
        }
    }

    /// Finds the session for `sid`, registering a new one of kind `C` when there is none
    /// and `create` is set.
    pub async fn route<C: SessionCmd>(&self, sid: &str, create: bool) -> io::Result<Route<C>> {
        self.route_with_clock(sid, create, now_ms).await
    }

    async fn route_with_clock<C: SessionCmd>(
        &self,
        sid: &str,
        create: bool,
        clock: impl FnOnce() -> u64,
    ) -> io::Result<Route<C>> {
        if let Some(route) = lock(&self.inner).existing(sid, create) {
            return Ok(route);
        }
        let epochs = self.epochs.clone().lock_owned().await;
        if let Some(route) = lock(&self.inner).existing(sid, create) {
            return Ok(route);
        }
        let (created_at, _reservation) = Epochs::reserve(epochs, clock()).await?;
        let mut inner = lock(&self.inner);
        if inner.stopping {
            return Ok(Route::Stopping);
        }
        let rx = inner.insert(sid, created_at);
        Ok(Route::Created { created_at, rx })
    }

    /// Register a recovered session with its original epoch.
    pub fn restore<C: SessionCmd>(&self, sid: &str, created_at: u64) -> mpsc::Receiver<C> {
        lock(&self.inner).insert(sid, created_at)
    }

    /// Make the maximum valid on-disk epoch durable before quarantine or allocation.
    pub async fn seed_recovered(&self, high: u64) -> io::Result<()> {
        let epochs = self.epochs.clone().lock_owned().await;
        if high > epochs.last {
            drop(Epochs::persist(epochs, high).await?);
        }
        Ok(())
    }

    /// A quarantined session gets a new incarnation above the recovery seed.
    pub async fn register_faulted<C: SessionCmd>(
        &self,
        sid: &str,
    ) -> io::Result<(u64, mpsc::Receiver<C>)> {
        let epochs = self.epochs.clone().lock_owned().await;
        let (created_at, _reservation) = Epochs::reserve(epochs, now_ms()).await?;
        let rx = lock(&self.inner).insert(sid, created_at);
        Ok((created_at, rx))
    }

    /// A new command channel for a session whose actor panicked and is being reloaded;
    /// the Summary stays. `None` if the session is no longer registered.
    pub fn reopen<C: SessionCmd>(&self, sid: &str, created_at: u64) -> Option<mpsc::Receiver<C>> {
        let mut inner = lock(&self.inner);
        let entry = inner
            .sessions
            .get_mut(sid)
            .filter(|e| e.created_at == created_at && e.tx.kind() == C::KIND)?;
        let (tx, rx) = mpsc::channel(CMD_QUEUE);
        entry.tx = C::wrap(tx);
        Some(rx)
    }

    /// Stores a session's new Summary and sends it to the watchers.
    pub fn publish(&self, summary: Arc<Summary>) {
        let Inner {
            sessions, watchers, ..
        } = &mut *lock(&self.inner);
        let Some(entry) = sessions.get_mut(&summary.sid) else {
            return;
        };
        if entry.created_at != summary.created_at {
            return;
        }
        let session = entry.summary.insert(summary);
        if !watchers.is_empty() {
            let mut buf = Vec::new();
            if !snapshot::update(&mut buf, session) {
                tracing::warn!(sid = %session.sid, "watch update exceeds MAX_LINE");
                for viewer in watchers.drain(..) {
                    viewer.outq.close();
                }
                return;
            }
            let msg: Arc<[u8]> = buf.into();
            watchers.retain(|w| w.outq.push_event(msg.clone()).is_ok());
        }
    }

    /// Removes a session that is being forgotten and sends `gone` to the watchers and
    /// to `viewers`, once per connection.
    pub fn forget(&self, sid: &str, created_at: u64, viewers: &[Viewer]) {
        let mut inner = lock(&self.inner);
        if inner
            .sessions
            .get(sid)
            .is_none_or(|e| e.created_at != created_at)
        {
            return;
        }
        inner.sessions.remove(sid);
        let msg = line(&HubMessage::Gone {
            sid: sid.to_owned(),
            epoch: created_at,
        });
        inner
            .watchers
            .retain(|w| w.outq.push_event(msg.clone()).is_ok());
        for v in viewers {
            if !inner.watchers.iter().any(|w| w.id == v.id) {
                let _ = v.outq.push_event(msg.clone());
            }
        }
    }

    /// Removes a session whose first spawn failed. Nobody saw it, so nobody is told.
    /// False if the session was published, which leaves it registered.
    pub fn abandon(&self, sid: &str, created_at: u64) -> bool {
        let mut inner = lock(&self.inner);
        let fresh = inner
            .sessions
            .get(sid)
            .is_some_and(|e| e.created_at == created_at && e.summary.is_none());
        if fresh {
            inner.sessions.remove(sid);
        }
        fresh
    }

    /// The child pid of a live PTY session.
    pub fn live_pid(&self, sid: &str) -> Option<u32> {
        lock(&self.inner).sessions.get(sid).and_then(Entry::pid)
    }

    /// Stop new creators, then fence any write already past the second routing
    /// check. The next hub takes hub.lock when this process is gone.
    pub async fn stop(&self) -> Vec<Tx> {
        let senders = {
            let mut inner = lock(&self.inner);
            inner.stopping = true;
            inner.sessions.values().map(|e| e.tx.clone()).collect()
        };
        drop(self.epochs.lock().await.instance_lock.take());
        senders
    }
}

async fn send_to<C: SessionCmd>(sid: &str, tx: mpsc::Sender<C>, cmd: C) {
    if let Err(unsent) = tx.send(cmd).await {
        unsent
            .0
            .refuse(ErrorCode::NotFound, format!("no session {sid}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(dir: &Path) -> Registry {
        let file = File::options()
            .write(true)
            .create(true)
            .truncate(false)
            .open(dir.join("hub.lock"))
            .unwrap();
        await_successor_lock(&file);
        Registry::open(dir, &file).unwrap()
    }

    async fn create(hub: &Registry, now: u64) -> u64 {
        match hub.route_with_clock::<pty::Cmd>("job", true, || now).await {
            Ok(Route::Created { created_at, .. }) => created_at,
            _ => panic!("expected creation"),
        }
    }

    #[tokio::test]
    async fn forgotten_epoch_cannot_guard_replacement_after_restart() {
        let dir = tempfile::tempdir().unwrap();
        let restart = || open(dir.path());
        let hub = restart();
        let old = create(&hub, 100).await;
        hub.forget("job", old, &[]);
        drop(hub);

        let hub = restart();
        let created_at = create(&hub, 100).await;
        assert!(
            matches!(
                hub.action_sender::<pty::Cmd>("job", Some(old)),
                Err((ErrorCode::Stale, _))
            ),
            "epoch {old} guarded replacement {created_at}"
        );

        // Crash after route hands out the epoch, before the actor writes any record.
        drop(hub);
        assert!(create(&restart(), 90).await > created_at);
    }

    #[tokio::test]
    async fn forget_immediately_after_upgrade_preserves_restored_epoch() {
        let dir = tempfile::tempdir().unwrap();
        let hub = open(dir.path());
        let epoch = 200;
        let _rx = hub.restore::<acp::Cmd>("job", epoch);
        hub.seed_recovered(epoch).await.unwrap();
        hub.forget("job", epoch, &[]);
        drop(hub);
        assert!(create(&open(dir.path()), 40).await > epoch);
    }

    fn paused_writer_runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .max_blocking_threads(1)
            .build()
            .unwrap()
    }

    async fn pause_cancelled_writer(ctx: &crate::Ctx) -> tokio::sync::oneshot::Sender<()> {
        use tokio::sync::oneshot;

        // Occupy the only blocking worker. A polled reservation has passed both
        // routing checks but its write cannot start until we release the worker.
        let (unpause, paused) = oneshot::channel::<()>();
        let (entered, busy) = oneshot::channel();
        tokio::task::spawn_blocking(move || {
            entered.send(()).unwrap();
            let _ = paused.blocking_recv();
        });
        busy.await.unwrap();
        tokio::select! {
            biased;
            _ = ctx.registry.route_with_clock::<pty::Cmd>("job", true, || 100) => {
                panic!("paused write completed");
            },
            () = std::future::ready(()) => {}
        }
        // select! cancelled the route, not its detached blocking write.
        assert!(ctx.registry.epochs.try_lock().is_err());
        unpause
    }

    // Other tests fork concurrently: CLOEXEC instance fds in their children
    // need not be closed until exec. Require eventual, not instantaneous, handoff.
    fn await_successor_lock(successor: &File) {
        let fd = successor.try_clone().unwrap();
        let (send, recv) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = send.send(fd.lock());
        });
        recv.recv_timeout(std::time::Duration::from_secs(30))
            .expect("successor never acquired hub.lock")
            .unwrap();
    }

    #[test]
    fn shutdown_handoff_waits_for_cancelled_creators_writer() {
        use rustix::fs::{FlockOperation::NonBlockingLockExclusive, flock};

        paused_writer_runtime().block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let (ctx, owner) = crate::Ctx::for_test_run(dir.path());
            let successor = std::fs::File::open(dir.path().join("hub.lock")).unwrap();
            let unpause = pause_cancelled_writer(&ctx).await;
            let mut handoff = std::pin::pin!(async {
                crate::shutdown::run(&ctx).await;
                drop(owner);
            });
            let finished = tokio::select! {
                biased;
                () = &mut handoff => true,
                () = std::future::ready(()) => false,
            };
            assert_eq!(
                flock(&successor, NonBlockingLockExclusive),
                Err(rustix::io::Errno::WOULDBLOCK),
                "successor took hub.lock with old writer still paused"
            );
            assert!(!finished);
            assert!(lock(&ctx.registry.inner).stopping);

            unpause.send(()).unwrap();
            handoff.await;
            await_successor_lock(&successor);
            let next = Registry::open(dir.path(), &successor).unwrap();
            assert_eq!(create(&next, 90).await, 101);
        });
    }

    #[test]
    fn unwind_handoff_waits_for_cancelled_creators_writer() {
        use rustix::fs::{FlockOperation::NonBlockingLockExclusive, flock};

        let dir = tempfile::tempdir().unwrap();
        let (ctx, owner) = crate::Ctx::for_test_run(dir.path());
        let successor = std::fs::File::open(dir.path().join("hub.lock")).unwrap();
        paused_writer_runtime().block_on(async {
            let unpause = pause_cancelled_writer(&ctx).await;
            // No shutdown::run, no Registry::stop, and no surviving context.
            drop(ctx);
            drop(owner);
            assert_eq!(
                flock(&successor, NonBlockingLockExclusive),
                Err(rustix::io::Errno::WOULDBLOCK),
                "detached writer lost the instance lock on unwind"
            );
            unpause.send(()).unwrap();
            // Do not shut down the runtime with the writer merely queued. The
            // single blocking worker must finish it before this sentinel can run.
            tokio::task::spawn_blocking(|| ()).await.unwrap();
        });
        await_successor_lock(&successor);
        assert_eq!(
            std::fs::read_to_string(dir.path().join(EPOCH_FILE)).unwrap(),
            "100"
        );
    }

    #[tokio::test]
    async fn recovery_seeds_both_kinds_before_allocating_faulted_epochs() {
        use serde_json::json;
        use std::fs;

        // Without last-created, any valid metadata can hold the maximum, whether
        // or not we can restore its actor. Make each case independently highest.
        let high = u64::MAX - 4;
        for [pty_epoch, acp_epoch, corrupt_epoch, shadowed_epoch] in [
            [high, 1, 2, 3],
            [1, high, 2, 3],
            [1, 2, high, 3],
            [1, 2, 3, high],
        ] {
            let dir = tempfile::tempdir().unwrap();
            let ctx = Arc::new(crate::Ctx::for_test(dir.path()));
            fs::write(ctx.pty_dir.join("bad-pty.json"), b"!").unwrap();
            fs::write(
                ctx.pty_dir.join("good-pty.json"),
                json!({"sid":"good-pty", "createdAt":pty_epoch, "cwd":"/", "shell":"sh",
                       "argv":[], "env":{}, "cols":80, "rows":24})
                .to_string(),
            )
            .unwrap();
            for (sid, epoch) in [
                ("bad-acp", corrupt_epoch),
                ("good-acp", acp_epoch),
                ("bad-pty", shadowed_epoch),
            ] {
                fs::write(
                    ctx.acp_dir.join(format!("{sid}.json")),
                    json!({"sid":sid, "agent":"offline", "cwd":"/", "createdAt":epoch, "seenSeq":0})
                        .to_string(),
                )
                .unwrap();
            }
            fs::write(ctx.acp_dir.join("good-acp.jsonl"), b"").unwrap();
            fs::write(ctx.acp_dir.join("bad-acp.jsonl"), b"!\n").unwrap();

            crate::load_sessions(&ctx).await.unwrap();
            assert_eq!(ctx.registry.kind("bad-pty"), Some(Kind::Pty));
            assert!(ctx.acp_dir.join("bad-pty.json").exists()); // shadowed, not quarantined
            assert!(!ctx.pty_dir.join("bad-pty.json").exists());
            assert!(!ctx.acp_dir.join("bad-acp.jsonl").exists());
            let inner = lock(&ctx.registry.inner);
            let epoch = |sid: &str| inner.sessions[sid].created_at;
            assert_eq!(epoch("good-pty"), pty_epoch);
            assert_eq!(epoch("good-acp"), acp_epoch);
            let faults = [epoch("bad-pty"), epoch("bad-acp")];
            assert!(
                faults.iter().all(|&e| e > high),
                "faulted sessions {faults:?} must follow recovered maximum {high}"
            );
            assert_ne!(faults[0], faults[1]);
            assert_eq!(
                fs::read_to_string(dir.path().join(EPOCH_FILE)).unwrap(),
                faults.iter().max().unwrap().to_string()
            );
        }
    }

    #[tokio::test]
    async fn sessions_without_a_history_share_one_line_of_the_log() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = Arc::new(crate::Ctx::for_test(dir.path()));
        for sid in ["a", "b", "c"] {
            let meta = serde_json::json!({"sid":sid, "agent":"offline", "cwd":"/", "createdAt":1, "seenSeq":0});
            let path = ctx.acp_dir.join(format!("{sid}.json"));
            std::fs::write(path, meta.to_string()).unwrap();
        }
        // Not a missing file: this one has a line of its own.
        let broken = ctx.acp_dir.join("c.jsonl");
        std::os::unix::fs::symlink(&broken, &broken).unwrap();

        let log = tempfile::NamedTempFile::new().unwrap();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_max_level(tracing::Level::WARN)
            .with_writer(std::sync::Mutex::new(log.reopen().unwrap()))
            .finish();
        let guard = tracing::subscriber::set_default(subscriber);
        crate::load_sessions(&ctx).await.unwrap();
        drop(guard);

        assert_eq!(ctx.registry.published_count(), 3);
        let log = std::fs::read_to_string(log.path()).unwrap();
        assert_eq!(log.lines().count(), 2, "{log}");
        assert!(log.contains("sessions=2") && log.contains("sid=c"), "{log}");
    }

    #[tokio::test]
    async fn recovery_seed_failure_keeps_valid_metadata_before_quarantine() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = Arc::new(crate::Ctx::for_test(dir.path()));
        let meta = ctx.acp_dir.join("bad.json");
        std::fs::write(
            &meta,
            br#"{"sid":"bad","agent":"offline","cwd":"/","createdAt":100,"seenSeq":0}"#,
        )
        .unwrap();
        std::fs::write(ctx.acp_dir.join("bad.jsonl"), b"!\n").unwrap();
        std::fs::create_dir(dir.path().join("last-created.tmp")).unwrap();
        assert!(crate::load_sessions(&ctx).await.is_err());
        assert!(
            meta.exists(),
            "the only copy of the old epoch was quarantined before seeding"
        );
    }

    #[tokio::test]
    async fn restart_must_sync_visible_recovery_seed() {
        let state = tempfile::tempdir().unwrap();
        let dir = state.path();
        let instance_lock = File::create(dir.join("hub.lock")).unwrap();
        await_successor_lock(&instance_lock);
        let fault = dir.join(store::FAIL_DIR_SYNC);
        std::fs::write(&fault, b"").unwrap();

        // No mark yet: opening still works, but the seed fails after its rename.
        let high = 100;
        let hub = Registry::open(dir, &instance_lock).unwrap();
        assert!(hub.seed_recovered(high).await.is_err());
        drop(hub);
        assert_eq!(
            std::fs::read_to_string(dir.join(EPOCH_FILE)).unwrap(),
            high.to_string()
        );

        // The visible mark equals the recovered maximum. Its rename still
        // needs a successful directory sync before startup can trust it.
        assert!(
            Registry::open(dir, &instance_lock).is_err(),
            "restart trusted the visible seed without syncing its directory"
        );
        std::fs::remove_file(fault).unwrap();
        let hub = Registry::open(dir, &instance_lock).unwrap();
        hub.seed_recovered(high).await.unwrap();
        assert_eq!(create(&hub, 1).await, high + 1);
    }

    #[tokio::test]
    async fn failed_epoch_write_does_not_register_session() {
        let dir = tempfile::tempdir().unwrap();
        let hub = open(dir.path());
        std::fs::create_dir(dir.path().join(EPOCH_FILE)).unwrap();
        assert!(hub.route::<acp::Cmd>("job", true).await.is_err());
        assert!(hub.kind("job").is_none());
    }
}
