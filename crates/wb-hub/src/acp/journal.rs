//! The per-session ACP journal `acp/<sid>.jsonl`: an optional disk-only checkpoint,
//! then contiguous `JournalEvent` lines, appended fail-closed (DESIGN §3.4.4, H-9).
//! A question's seq is durable before it can reach a client as an answerable request id.
//!
//! Each line is written with one `pwrite(2)` at the tracked end of the last complete
//! line, never with `O_APPEND`. A failed append must roll back to this boundary.

use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Seek, Write};
use std::os::unix::fs::{FileExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use anyhow::{Context, Result, bail};
use rustix::io::Errno;
use serde::{Deserialize, Serialize};
use tokio::task::JoinHandle;
use tracing::{error, warn};
use wb_proto::hub::ExitReason;
use wb_proto::journal::{EventBody, JournalEvent};
use wb_proto::line;

use super::facts::Facts;

/// The message of the `turn_error`/`setup_error` that startup normalisation writes.
const HUB_RESTART: &str = "interrupted by a hub restart";

/// One byte offset per 128 committed lines, rebuilt by the validation pass at open.
const CHECKPOINT_STRIDE: u64 = 128;

/// Last indexed sequence at or before `since` (zero before the first checkpoint).
pub(super) fn checkpoint_seq(since: u64) -> u64 {
    since - since % CHECKPOINT_STRIDE
}

fn checkpoint(offsets: &mut Vec<u64>, seq: u64, end: u64) {
    if seq.is_multiple_of(CHECKPOINT_STRIDE) {
        offsets.push(end);
    }
}

#[derive(Serialize, Deserialize)]
enum Marker {
    #[serde(rename = "checkpoint")]
    Checkpoint,
}

/// State immediately after the last dropped event. Only unresolved requests have
/// bodies here; this is not a second archive of historical request IDs.
#[derive(Serialize, Deserialize)]
pub(super) struct Prefix {
    e: Marker,
    seq: u64,
    pub(super) facts: Facts,
    pub(super) pending: Vec<JournalEvent>,
    pub(super) policy_notice: bool,
}

impl Default for Prefix {
    fn default() -> Self {
        Self {
            e: Marker::Checkpoint,
            seq: 0,
            facts: Facts::default(),
            pending: Vec::new(),
            policy_notice: false,
        }
    }
}

impl Prefix {
    fn apply(&mut self, ev: JournalEvent) {
        self.seq = ev.seq;
        self.facts.apply_stored(&ev, &mut self.policy_notice);
        match ev.body {
            EventBody::Permission { .. } | EventBody::Elicitation { .. } => self.pending.push(ev),
            EventBody::PermissionResolved { req, .. }
            | EventBody::ElicitationResolved { req, .. } => {
                if let Ok(i) = self.pending.binary_search_by_key(&req, |q| q.seq) {
                    self.pending.remove(i);
                }
            }
            _ => {}
        }
    }

    fn validate(&mut self) -> Result<()> {
        if self.seq == 0
            || self.seq != self.facts.head_seq
            || self.pending.len() != self.facts.pending.len()
            || !self
                .pending
                .windows(2)
                .all(|pair| pair[0].seq < pair[1].seq)
            || !self.pending.iter().zip(&self.facts.pending).all(|(q, p)| {
                use wb_proto::hub::PendingKind;
                q.seq != 0
                    && q.seq <= self.seq
                    && q.seq == p.req
                    && q.ts == p.ts
                    && matches!(
                        (&q.body, p.kind),
                        (EventBody::Permission { .. }, PendingKind::Permission)
                            | (EventBody::Elicitation { .. }, PendingKind::Elicitation)
                    )
            })
        {
            bail!("inconsistent journal checkpoint");
        }
        if let Some(policy) = &self.facts.policy
            && policy.validate().is_err()
        {
            self.facts.policy = None;
            self.policy_notice = true;
        }
        Ok(())
    }

    /// Validate only a candidate that fits: embedding an otherwise legal event
    /// in `pending` can put its payload beyond the checkpoint decoder's depth.
    fn check_header(bytes: &[u8], room: u64) -> Result<()> {
        if bytes.len() as u64 > room {
            bail!("checkpoint and event exceed the journal byte budget");
        }
        let mut saved: Self = serde_json::from_slice(bytes).context(
            "checkpoint cannot be decoded; increase acpJournalBytes to retain the original events",
        )?;
        saved.validate()
    }
}

pub(super) enum Stored {
    Checkpoint(Box<Prefix>),
    Event(JournalEvent),
}

/// A bounded validation pass. No whole-file buffer or index of a multi-GB legacy
/// journal: only the current line, folded state and the retained suffix are needed.
struct Scan<'a> {
    reader: io::Take<BufReader<&'a File>>,
    line: Vec<u8>,
    max_line: u64,
    head: u64,
    at: u64,
}

impl<'a> Scan<'a> {
    fn new(file: &'a File, end: u64, budget: u64) -> io::Result<Self> {
        let mut reader = BufReader::new(file);
        reader.rewind()?;
        Ok(Self {
            reader: reader.take(end),
            line: Vec::new(),
            // Legacy event envelopes add framing to the bounded agent input.
            max_line: budget.max(2 * line::MAX_LINE as u64),
            head: 0,
            at: 0,
        })
    }

    /// A header produced with a higher write budget can exceed the normal line
    /// ceiling. Locate its LF without buffering the rest, then give serde just
    /// that record, not the following events (even if the header is malformed).
    fn large_checkpoint(&mut self) -> Result<Prefix> {
        let end = self.at + self.reader.limit();
        if self.line.last() != Some(&b'\n') {
            self.at += self.reader.skip_until(b'\n')? as u64;
        }
        self.line = Vec::new();
        self.reader.get_mut().rewind()?;
        self.reader.set_limit(end);
        let prefix = serde_json::from_reader((&mut self.reader).take(self.at - 1))
            .context("invalid journal checkpoint")?;
        let mut lf = [0];
        self.reader.read_exact(&mut lf)?;
        if lf[0] != b'\n' {
            bail!("incomplete journal checkpoint");
        }
        Ok(prefix)
    }

    fn next(&mut self) -> Result<Option<Stored>> {
        self.line.clear();
        let n = (&mut self.reader)
            .take(self.max_line.saturating_add(1))
            .read_until(b'\n', &mut self.line)? as u64;
        if n == 0 {
            return Ok(None);
        }
        let start = self.at;
        self.at += n;
        // Avoid decoding a possibly large checkpoint into JournalEvent's flattened
        // payload just to discover that it has no timestamp.
        #[derive(Deserialize)]
        struct FirstLine {
            ts: Option<u64>,
        }
        // Only the canonical disk header emitted by Prefix gets a larger
        // allowance. An ordinary (or corrupt) first event stays bounded.
        let prefix =
            if start == 0 && n > self.max_line && self.line.starts_with(br#"{"e":"checkpoint","#) {
                Some(self.large_checkpoint()?)
            } else if n > self.max_line || self.line.last() != Some(&b'\n') {
                return Err(io::Error::other(
                    "journal line exceeds recovery budget or is incomplete",
                )
                .into());
            } else if start == 0
                && serde_json::from_slice::<FirstLine>(&self.line)?
                    .ts
                    .is_none()
            {
                Some(serde_json::from_slice(&self.line).context("invalid journal checkpoint")?)
            } else {
                None
            };
        if let Some(mut prefix) = prefix {
            prefix.validate()?;
            self.head = prefix.seq;
            return Ok(Some(Stored::Checkpoint(Box::new(prefix))));
        }
        let ev: JournalEvent = serde_json::from_slice(&self.line)
            .with_context(|| format!("the line at byte {start} is not a journal event"))?;
        if Some(ev.seq) != self.head.checked_add(1) {
            bail!(
                "the line at byte {start} has seq {} after {}",
                ev.seq,
                self.head
            );
        }
        self.head = ev.seq;
        Ok(Some(Stored::Event(ev)))
    }
}

/// Find the complete prefix before validating it. Even a very long torn last
/// line takes constant memory; a corrupt *complete* line must never be discarded.
fn complete_end(file: &File, len: u64) -> io::Result<u64> {
    let mut at = len;
    let mut buf = [0; 8192];
    while at > 0 {
        let n = at.min(buf.len() as u64) as usize;
        at -= n as u64;
        file.read_exact_at(&mut buf[..n], at)?;
        if let Some(i) = buf[..n].iter().rposition(|b| *b == b'\n') {
            return Ok(at + i as u64 + 1);
        }
    }
    Ok(0)
}

fn parent(path: &Path) -> &Path {
    path.parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
}

#[cfg(test)]
type Pause = (
    tokio::sync::oneshot::Sender<()>,
    tokio::sync::oneshot::Receiver<()>,
);

enum SyncOp {
    Prefix,
    Question(#[cfg(test)] Option<Pause>),
    Shrink,
}

/// Shared by the session supervisor and every file handle for this incarnation.
/// Reloading an actor must not discard an error observed by a background sync.
#[derive(Default)]
pub(super) struct SyncGate {
    serial: Mutex<()>,
    failed: OnceLock<Errno>,
}

impl SyncGate {
    fn healthy(&self) -> io::Result<()> {
        self.failed.get().map_or(Ok(()), |e| Err((*e).into()))
    }

    fn latch_sync_error(&self, error: &io::Error) {
        let _ = self.failed.set(
            error
                .raw_os_error()
                .map(Errno::from_raw_os_error)
                .unwrap_or(Errno::IO),
        );
    }
}

struct SyncFile {
    file: File,
    gate: Arc<SyncGate>,
}

impl SyncFile {
    fn healthy(&self) -> io::Result<()> {
        self.gate.healthy()
    }

    fn latch_write_eio(&self, error: &io::Error) {
        if error.raw_os_error() == Some(Errno::IO.raw_os_error()) {
            let _ = self.gate.failed.set(Errno::IO);
        }
    }

    fn sync(&self, op: SyncOp, #[cfg(test)] inject_eio: bool) -> io::Result<()> {
        let _guard = crate::lock(&self.gate.serial);
        if !matches!(op, SyncOp::Shrink) {
            self.healthy()?;
        }
        let fdatasync = || rustix::io::retry_on_intr(|| rustix::fs::fdatasync(&self.file));
        #[cfg(test)]
        let fdatasync = || {
            if inject_eio {
                return Err(Errno::IO);
            }
            fdatasync()?;
            if let SyncOp::Question(Some((entered, release))) = op {
                entered.send(()).unwrap();
                release.blocking_recv().unwrap();
            }
            Ok(())
        };
        fdatasync()
            .inspect_err(|errno| {
                let _ = self.gate.failed.set(*errno);
            })
            .map_err(Into::into)
    }
}

/// The append handle of one session's journal.
pub struct Journal {
    disk: Option<Arc<SyncFile>>,
    path: PathBuf,
    gate: Arc<SyncGate>,
    identity: (u64, u64),
    dirty: bool,
    budget: u64,
    /// Seq represented by the prefix checkpoint (zero in an uncompacted file).
    floor: u64,
    /// Byte length of the journal up to its last complete line.
    end: u64,
    /// Seq of the last line written; 0 for an empty journal.
    head: u64,
    offsets: Vec<u64>,
    /// Neither a failed truncate nor a failed sync of the shrink completes rollback.
    truncate_before_write: bool,
    /// The append of this seq fails once after writing half its line (fault injection).
    #[cfg(any(test, debug_assertions))]
    pub(super) fail_at: Option<u64>,
    #[cfg(test)]
    pub(super) fail_sync: bool,
    #[cfg(test)]
    pub(super) fail_background_sync: bool,
    #[cfg(test)]
    pub(super) pause_question: Option<Pause>,
    #[cfg(test)]
    pub(super) fail_truncate: bool,
    #[cfg(test)]
    fail_shrink_sync: bool,
}

/// An append that did not commit. Its seq was not published.
#[derive(Debug)]
pub struct WriteFault {
    pub error: io::Error,
}

impl Journal {
    pub(super) fn healthy(&self) -> io::Result<()> {
        self.gate.healthy()?;
        if self.over_budget() {
            return Err(io::Error::other(
                "stored journal state exceeds acpJournalBytes; increase the limit or forget the session",
            ));
        }
        Ok(())
    }

    /// Opens a journal, trimming oversized older files before visiting the folded
    /// prefix and retained events. Complete corrupt lines fail validation; only an
    /// incomplete final line is truncated.
    pub(super) fn open(
        path: &Path,
        gate: Arc<SyncGate>,
        budget: u64,
        create: bool,
        mut visit: impl FnMut(Stored),
    ) -> Result<Journal> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(create)
            .truncate(false)
            .mode(0o600)
            .open(path)
            .with_context(|| format!("cannot open {}", path.display()))?;
        let metadata = file.metadata()?;
        let len = metadata.len();
        let end = complete_end(&file, len)?;
        if end != len {
            warn!(path = %path.display(), bytes = len - end, "truncating a torn journal tail");
        }
        let disk = Arc::new(SyncFile {
            file,
            gate: gate.clone(),
        });
        let mut journal = Journal {
            disk: Some(disk.clone()),
            path: path.into(),
            gate,
            identity: (metadata.dev(), metadata.ino()),
            dirty: false,
            budget,
            floor: 0,
            end,
            head: 0,
            offsets: Vec::new(),
            truncate_before_write: false,
            #[cfg(any(test, debug_assertions))]
            fail_at: fail_at_from_env(),
            #[cfg(test)]
            fail_sync: false,
            #[cfg(test)]
            fail_background_sync: false,
            #[cfg(test)]
            pause_question: None,
            #[cfg(test)]
            fail_truncate: false,
            #[cfg(test)]
            fail_shrink_sync: false,
        };
        let legacy = if end > budget {
            journal.compact(0)?
        } else {
            None
        };
        if let Some(prefix) = legacy {
            // No recoverable checkpoint fits. Preserve the original events
            // for replay/forget, but never append to an oversized file.
            warn!(path = %path.display(), budget, "cannot compact journal within budget; leaving original read-only");
            journal.head = prefix.seq;
            journal.floor = prefix.seq;
            visit(Stored::Checkpoint(prefix));
        } else {
            let current = journal.disk.as_ref().unwrap();
            let mut scan = Scan::new(&current.file, journal.end, budget)?;
            journal.offsets.clear();
            while let Some(record) = scan.next().with_context(|| path.display().to_string())? {
                match &record {
                    Stored::Checkpoint(prefix) => journal.floor = prefix.seq,
                    Stored::Event(ev) => checkpoint(&mut journal.offsets, ev.seq, scan.at),
                }
                visit(record);
            }
            journal.head = scan.head;
        }
        if end <= budget || journal.over_budget() {
            if end != len {
                disk.file
                    .set_len(end)
                    .inspect_err(|e| disk.latch_write_eio(e))?;
            }
            disk.sync(
                SyncOp::Prefix,
                #[cfg(test)]
                false,
            )
            .context("syncing recovered journal")?;
            File::open(parent(path))?
                .sync_all()
                .context("syncing journal directory")?;
        }
        Ok(journal)
    }

    pub(super) fn over_budget(&self) -> bool {
        self.end > self.budget
    }

    pub(super) fn can_park(&self) -> bool {
        self.disk.is_some() && !self.truncate_before_write
    }

    /// Release a dead session's writer without losing the index or allowing a
    /// failed writeback to disappear with the file description.
    pub(super) fn park(&mut self) -> io::Result<()> {
        if self.truncate_before_write {
            self.shrink()?;
        }
        if let Some(disk) = self.disk.take()
            && self.dirty
        {
            disk.sync(
                SyncOp::Prefix,
                #[cfg(test)]
                self.fail_background_sync,
            )?;
        }
        self.dirty = false;
        self.gate.healthy()
    }

    pub(super) fn resume(&mut self) -> io::Result<()> {
        if self.disk.is_none() {
            let file = OpenOptions::new().read(true).write(true).open(&self.path)?;
            let meta = file.metadata()?;
            if (meta.dev(), meta.ino()) != self.identity || meta.len() != self.end {
                return Err(io::Error::other("parked journal was replaced or resized"));
            }
            self.disk = Some(Arc::new(SyncFile {
                file,
                gate: self.gate.clone(),
            }));
        }
        Ok(())
    }

    pub(super) fn floor(&self) -> u64 {
        self.floor
    }

    /// Copy the recent contiguous suffix verbatim (including unknown event bodies)
    /// behind a snapshot of the discarded prefix. Aim for half the budget, leaving
    /// at least `reserve` bytes for the append that triggered compaction.
    /// Only during migration (`reserve == 0`), a valid but unrepresentable
    /// state is returned in memory and the old file is left intact.
    fn compact(&mut self, reserve: u64) -> Result<Option<Box<Prefix>>> {
        let available = self
            .budget
            .checked_sub(reserve)
            .context("event exceeds the journal byte budget")?;
        let old = self.disk.as_ref().unwrap().clone();
        let _guard = crate::lock(&old.gate.serial);
        old.healthy()?;
        old.file
            .sync_data()
            .inspect_err(|e| old.gate.latch_sync_error(e))?;
        let mut scan = Scan::new(&old.file, self.end, self.budget)?;
        let mut prefix = Prefix::default();
        let mut drop_before = self.end.saturating_sub((self.budget / 2).min(available));
        let mut offsets = Vec::new();
        let tmp = self.path.with_extension("jsonl.tmp");
        let result = (|| -> Result<Option<Box<Prefix>>> {
            let file = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&tmp)?;
            let mut writer = BufWriter::new(&file);
            let mut written = 0;
            let mut new_question_bytes: u64 = 0;
            let mut missing_bodies_through = 0;
            while let Some(record) = scan.next()? {
                let event = match record {
                    Stored::Checkpoint(saved) => {
                        prefix = *saved;
                        continue;
                    }
                    Stored::Event(ev) => ev,
                };
                let n = scan.line.len() as u64;
                let start = scan.at - n;
                // Try to retain the last line even if it alone exceeds half the budget.
                let bodies_complete = prefix
                    .facts
                    .pending
                    .first()
                    .is_none_or(|p| p.req > missing_bodies_through);
                if written == 0 && bodies_complete && (start >= drop_before || scan.at == self.end)
                {
                    let header = line::encode(&prefix);
                    let remaining = self.end - start;
                    if remaining <= available
                        && Prefix::check_header(&header, available - remaining).is_ok()
                    {
                        writer.write_all(&header)?;
                        written = header.len() as u64;
                    } else {
                        // Header size depends on what we drop. Halve the remaining
                        // suffix before measuring it again; avoid quadratic re-encoding.
                        drop_before = self.end
                            - (remaining / 2).min(available.saturating_sub(header.len() as u64));
                    }
                }
                if written == 0 {
                    if is_question(&event.body) {
                        new_question_bytes = new_question_bytes.saturating_add(n);
                    }
                    prefix.apply(event);
                    // Bound outstanding announcement bodies even when migrating
                    // legacy history. Measure at most once per budget of new requests.
                    if new_question_bytes > self.budget {
                        if line::encode(&prefix.pending).len() as u64 > self.budget {
                            if reserve != 0 {
                                return Err(io::Error::other(
                                    "pending requests exceed journal recovery budget",
                                )
                                .into());
                            }
                            // Their original bodies remain on disk. Keep folding
                            // summaries until all these large requests resolve.
                            prefix.pending.clear();
                            missing_bodies_through = prefix.seq;
                        }
                        new_question_bytes = 0;
                    }
                } else {
                    writer.write_all(&scan.line)?;
                    written += n;
                    checkpoint(&mut offsets, event.seq, written);
                }
            }
            if written == 0 {
                if prefix
                    .facts
                    .pending
                    .first()
                    .is_some_and(|p| p.req <= missing_bodies_through)
                {
                    debug_assert_eq!(reserve, 0);
                    return Ok(Some(Box::new(prefix)));
                }
                let header = line::encode(&prefix);
                if let Err(error) = Prefix::check_header(&header, available) {
                    if reserve == 0 {
                        return Ok(Some(Box::new(prefix)));
                    }
                    return Err(error);
                }
                writer.write_all(&header)?;
                written = header.len() as u64;
            }
            writer.flush()?;
            drop(writer);
            file.sync_all()
                .inspect_err(|e| self.gate.latch_sync_error(e))?;
            let meta = file.metadata()?;
            fs::rename(&tmp, &self.path)?;
            self.disk = Some(Arc::new(SyncFile {
                file,
                gate: self.gate.clone(),
            }));
            self.identity = (meta.dev(), meta.ino());
            self.dirty = false;
            self.end = written;
            self.head = scan.head;
            self.floor = prefix.seq;
            self.offsets = offsets;
            File::open(parent(&self.path))
                .and_then(|dir| dir.sync_all())
                .inspect_err(|e| self.gate.latch_sync_error(e))?;
            Ok(None)
        })();
        if !matches!(result, Ok(None)) {
            let _ = fs::remove_file(tmp);
        }
        result
    }

    /// One pwrite per event. A human-answerable question also requires a successful
    /// fdatasync before its seq can advance the head or reach a viewer, and a policy
    /// before it is said to be set.
    pub fn append(&mut self, body: EventBody, ts: u64) -> Result<JournalEvent, WriteFault> {
        let ev = JournalEvent {
            seq: self.head.checked_add(1).ok_or_else(|| WriteFault {
                error: io::Error::other("journal sequence exhausted"),
            })?,
            ts,
            body,
        };
        self.resume().map_err(|error| WriteFault { error })?;
        if self.truncate_before_write {
            self.shrink().map_err(|error| WriteFault { error })?;
        }
        // Never make ordinary updates wait for a background fdatasync.
        self.healthy().map_err(|error| WriteFault { error })?;
        let bytes = line::encode(&ev);
        if bytes.len() as u64 > self.budget.saturating_sub(self.end) {
            let legacy = self
                .compact(bytes.len() as u64)
                .map_err(|error| WriteFault {
                    error: io::Error::other(error),
                })?;
            debug_assert!(legacy.is_none(), "read-only fallback is for migration only");
        }
        if let Err(error) = self.write(&bytes) {
            self.disk.as_ref().unwrap().latch_write_eio(&error);
            return Err(self.rollback(error));
        }
        let synced = is_question(&ev.body) || matches!(ev.body, EventBody::Policy { .. });
        if synced && let Err(error) = self.sync_question() {
            return Err(self.rollback(error));
        }
        self.end += bytes.len() as u64;
        self.dirty = !synced;
        self.head = ev.seq;
        checkpoint(&mut self.offsets, self.head, self.end);
        Ok(ev)
    }

    fn rollback(&mut self, error: io::Error) -> WriteFault {
        self.truncate_before_write = true;
        if let Err(e) = self.shrink() {
            error!(error = %e, end = self.end, "cannot durably roll back failed journal append");
        }
        WriteFault { error }
    }

    fn shrink(&mut self) -> io::Result<()> {
        #[cfg(test)]
        if self.fail_truncate {
            return Err(io::Error::other("injected truncate failure"));
        }
        let disk = self.disk.as_ref().unwrap();
        disk.file
            .set_len(self.end)
            .inspect_err(|e| disk.latch_write_eio(e))?;
        // Even on a poisoned fd we must commit removal of a never-offered
        // question. This sync cannot certify the preceding data.
        disk.sync(
            SyncOp::Shrink,
            #[cfg(test)]
            self.fail_shrink_sync,
        )?;
        self.truncate_before_write = false;
        Ok(())
    }

    fn sync_question(&mut self) -> io::Result<()> {
        self.disk.as_ref().unwrap().sync(
            SyncOp::Question(
                #[cfg(test)]
                self.pause_question.take(),
            ),
            #[cfg(test)]
            self.fail_sync,
        )
    }

    /// Startup normalisation (DESIGN §3.4.4, 10 §3 step 5). When `facts`, the fold of
    /// this journal, has a `spawn` with no later `exit`, appends the death invariant with
    /// code `interrupted`, then `exit{code:null, signal:null, reason:"hub_restart"}`,
    /// folding each line into `facts` once it is on disk. Returns the appended events;
    /// when there are any, the caller then awaits `sync()`.
    ///
    /// On a fault the lines before it stay written and folded, and calling this again
    /// appends the rest.
    pub fn normalise(
        &mut self,
        facts: &mut Facts,
        ts: u64,
    ) -> Result<Vec<JournalEvent>, WriteFault> {
        debug_assert_eq!(
            facts.head_seq, self.head,
            "facts are the fold of this journal"
        );
        if !facts.running {
            return Ok(Vec::new());
        }
        let mut lines = facts.death_lines(true, HUB_RESTART);
        lines.push(EventBody::Exit {
            code: None,
            signal: None,
            reason: ExitReason::HubRestart,
        });
        let mut written = Vec::with_capacity(lines.len());
        for body in lines {
            let ev = self.append(body, ts)?;
            facts.apply(&ev);
            written.push(ev);
        }
        Ok(written)
    }

    /// Off-thread sync, sharing the question barrier's writeback-error state.
    pub fn sync(&self) -> JoinHandle<io::Result<()>> {
        let disk = self.disk.clone();
        let gate = self.gate.clone();
        #[cfg(test)]
        let fail = self.fail_background_sync;
        tokio::task::spawn_blocking(move || {
            let Some(disk) = disk else {
                return gate.healthy();
            };
            disk.sync(
                SyncOp::Prefix,
                #[cfg(test)]
                fail,
            )
        })
    }

    /// Complete a pending rollback and sync the journal on orderly shutdown.
    pub fn close(mut self) -> JoinHandle<io::Result<()>> {
        tokio::task::spawn_blocking(move || {
            if self.truncate_before_write {
                self.shrink()?;
            }
            let Some(disk) = self.disk else {
                return self.gate.healthy();
            };
            disk.sync(
                SyncOp::Prefix,
                #[cfg(test)]
                self.fail_background_sync,
            )
        })
    }

    /// The head seq: the seq of the last event written, 0 for an empty journal.
    pub fn len(&self) -> u64 {
        self.head
    }

    /// An offset hint after `checkpoint_seq(since)`, or zero if not indexed.
    pub fn replay_offset(&self, since: u64) -> u64 {
        let block = checkpoint_seq(since) / CHECKPOINT_STRIDE;
        block
            .checked_sub(self.floor / CHECKPOINT_STRIDE + 1)
            .and_then(|i| usize::try_from(i).ok())
            .and_then(|i| self.offsets.get(i).copied())
            .unwrap_or(0)
    }

    /// One `pwrite(2)` of `bytes` at the end of the last complete line; a short write
    /// is an error.
    fn write(&mut self, bytes: &[u8]) -> io::Result<()> {
        #[cfg(any(test, debug_assertions))]
        if self.fail_at == Some(self.head + 1) {
            self.fail_at = None;
            self.disk
                .as_ref()
                .unwrap()
                .file
                .write_at(&bytes[..bytes.len() / 2], self.end)?;
            return Err(io::Error::other("injected journal write fault"));
        }
        let n = self.disk.as_ref().unwrap().file.write_at(bytes, self.end)?;
        if n == bytes.len() {
            Ok(())
        } else {
            Err(io::Error::new(
                io::ErrorKind::WriteZero,
                format!("short write: {n} of {} bytes", bytes.len()),
            ))
        }
    }
}

fn is_question(body: &EventBody) -> bool {
    matches!(
        body,
        EventBody::Permission { .. } | EventBody::Elicitation { .. }
    )
}

/// `WB_HUB_TEST_FAIL_WRITE_AT=N`, in debug builds only (DESIGN §4; also compiled into
/// unit tests, which never set it): the first journal this process opens fails its
/// first attempt to append seq N, after writing half the line. Later journals,
/// including a reopen of the same file, are not affected, so a retry of the same seq
/// succeeds.
#[cfg(any(test, debug_assertions))]
fn fail_at_from_env() -> Option<u64> {
    use std::sync::atomic::{AtomicBool, Ordering};
    static TAKEN: AtomicBool = AtomicBool::new(false);
    let n = std::env::var("WB_HUB_TEST_FAIL_WRITE_AT")
        .ok()?
        .parse()
        .ok()?;
    (!TAKEN.swap(true, Ordering::Relaxed)).then_some(n)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};

    use serde_json::json;
    use wb_proto::journal::{SessionVia, SetupErrorCode, SpawnVia};

    use super::*;

    fn fresh_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("wb-journal-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir(&dir).unwrap();
        dir
    }

    fn spawn() -> EventBody {
        EventBody::Spawn {
            pid: 7,
            via: SpawnVia::New,
        }
    }

    fn session() -> EventBody {
        EventBody::Session {
            via: SessionVia::New,
            session_id: "s-1".into(),
            modes: None,
            config_options: None,
        }
    }

    fn prompt() -> EventBody {
        EventBody::Prompt {
            prompt: vec![json!({"type": "text", "text": "go"})],
            submission_id: None,
        }
    }

    fn chunk(text: &str) -> EventBody {
        EventBody::Update {
            update: json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}),
            session_id: None,
        }
    }

    /// Appends `bodies` at ts = seq and returns the folded facts.
    fn write_all(j: &mut Journal, bodies: &[EventBody]) -> Facts {
        let mut facts = Facts::default();
        for b in bodies {
            let ev = j.append(b.clone(), j.len() + 1).unwrap();
            facts.apply(&ev);
        }
        facts
    }

    fn open(path: &Path) -> Result<Journal> {
        Journal::open(
            path,
            Arc::default(),
            crate::config::DEFAULT_ACP_JOURNAL_BYTES,
            true,
            drop,
        )
    }

    fn open_events(path: &Path) -> Result<(Journal, Vec<JournalEvent>)> {
        let mut events = Vec::new();
        let journal = Journal::open(
            path,
            Arc::default(),
            crate::config::DEFAULT_ACP_JOURNAL_BYTES,
            true,
            |record| match record {
                Stored::Event(ev) => events.push(ev),
                Stored::Checkpoint(_) => panic!("unexpected compaction"),
            },
        )?;
        Ok((journal, events))
    }

    fn fold(events: &[JournalEvent]) -> Facts {
        let mut f = Facts::default();
        for ev in events {
            f.apply(ev);
        }
        f
    }

    #[test]
    fn append_and_reload_round_trip() {
        let path = fresh_dir("round").join("s.jsonl");
        let (mut j, events) = open_events(&path).unwrap();
        assert!(events.is_empty());
        assert_eq!(j.len(), 0);
        let notice = EventBody::Notice {
            level: wb_proto::journal::NoticeLevel::Info,
            text: "revived via session/resume".into(),
        };
        let bodies = [spawn(), session(), prompt(), chunk("héllo\n"), notice];
        let mut written = Vec::new();
        for (i, b) in bodies.iter().enumerate() {
            let ev = j.append(b.clone(), 100 + i as u64).unwrap();
            assert_eq!((ev.seq, ev.ts, &ev.body), (i as u64 + 1, 100 + i as u64, b));
            written.push(ev);
        }
        assert_eq!(j.len(), 5);
        drop(j);

        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let expected: Vec<u8> = written.iter().flat_map(line::encode).collect();
        assert_eq!(fs::read(&path).unwrap(), expected);

        let (j, events) = open_events(&path).unwrap();
        assert_eq!(events, written);
        assert_eq!(j.len(), 5);
    }

    /// A `tracing` writer into a shared buffer.
    #[derive(Clone, Default)]
    struct Logs(Arc<Mutex<Vec<u8>>>);

    impl io::Write for Logs {
        fn write(&mut self, b: &[u8]) -> io::Result<usize> {
            crate::lock(&self.0).extend_from_slice(b);
            Ok(b.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    /// Held by the tests that reach the torn-tail `warn!`. tracing caches a callsite's interest
    /// process-wide, so a first hit from a thread with no subscriber, racing the subscriber
    /// below, could leave that `warn!` disabled for it.
    static TORN_WARN: Mutex<()> = Mutex::new(());

    #[test]
    fn a_torn_final_line_is_truncated_and_logged() {
        let _torn = crate::lock(&TORN_WARN);
        let path = fresh_dir("torn").join("s.jsonl");
        let mut j = open(&path).unwrap();
        write_all(&mut j, &[spawn(), session()]);
        drop(j);
        let good = fs::read(&path).unwrap();
        let mut torn = good.clone();
        torn.extend_from_slice(br#"{"seq":3,"ts":3,"e":"pro"#);
        fs::write(&path, &torn).unwrap();

        let logs = Logs::default();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_writer({
                let logs = logs.clone();
                move || logs.clone()
            })
            .finish();
        let (mut j, events) =
            tracing::subscriber::with_default(subscriber, || open_events(&path)).unwrap();
        let logged = String::from_utf8(crate::lock(&logs.0).clone()).unwrap();
        assert!(logged.contains("torn journal tail"), "{logged}");
        assert_eq!(events.len(), 2);
        assert_eq!(j.len(), 2);
        assert_eq!(fs::read(&path).unwrap(), good);

        let ev = j.append(prompt(), 3).unwrap();
        assert_eq!(ev.seq, 3);
        let (_, events) = open_events(&path).unwrap();
        assert_eq!(events.last(), Some(&ev));
    }

    #[test]
    fn a_complete_bad_line_or_a_seq_gap_fails_the_load() {
        let dir = fresh_dir("bad");
        let ok1 = r#"{"seq":1,"ts":1,"e":"spawn","pid":7,"via":"new"}"#;
        let ok2 = r#"{"seq":2,"ts":2,"e":"notice","level":"info","text":"x"}"#;
        let ok3 = r#"{"seq":3,"ts":3,"e":"notice","level":"info","text":"y"}"#;
        let cases = [
            ("garbage-only", "garbage\n".to_owned()),
            ("garbage-middle", format!("{ok1}\nnot json\n{ok2}\n")),
            ("garbage-last", format!("{ok1}\n{{\"seq\":2}}\n")),
            ("empty-line", format!("{ok1}\n\n")),
            ("gap", format!("{ok1}\n{ok3}\n")),
            ("repeat", format!("{ok1}\n{ok2}\n{ok2}\n")),
            ("not-from-1", format!("{ok2}\n{ok3}\n")),
        ];
        for (name, content) in cases {
            let path = dir.join(format!("{name}.jsonl"));
            fs::write(&path, &content).unwrap();
            assert!(open(&path).is_err(), "{name} loaded");
            assert_eq!(
                fs::read_to_string(&path).unwrap(),
                content,
                "{name} was changed"
            );
        }
    }

    #[test]
    fn a_write_fault_truncates_and_reuses_no_seq() {
        let path = fresh_dir("fault").join("s.jsonl");
        let mut j = open(&path).unwrap();
        let mut live = write_all(&mut j, &[spawn(), session()]);
        let before = fs::read(&path).unwrap();

        j.fail_at = Some(3);
        let fault = j.append(chunk(&"x".repeat(1000)), 3).unwrap_err();
        assert_eq!(fault.error.to_string(), "injected journal write fault");
        assert_eq!(
            fs::read(&path).unwrap(),
            before,
            "the half-written line was truncated away"
        );
        assert_eq!(j.len(), 2);

        let mut seqs = vec![1, 2];
        for b in [prompt(), chunk("after")] {
            let ev = j.append(b, 9).unwrap();
            live.apply(&ev);
            seqs.push(ev.seq);
        }
        assert_eq!(seqs, [1, 2, 3, 4]);

        let (j, events) = open_events(&path).unwrap();
        assert_eq!(j.len(), 4);
        assert_eq!(events[2].body, prompt());
        assert_eq!(
            fold(&events),
            live,
            "the live facts are the fold of the disk"
        );
    }

    #[test]
    fn replay_crosses_checkpoints_after_a_write_fault_and_reload() {
        let path = fresh_dir("seek").join("s.jsonl");
        let mut j = open(&path).unwrap();
        for seq in 1..=2 * CHECKPOINT_STRIDE + 2 {
            if seq == CHECKPOINT_STRIDE {
                j.fail_at = Some(seq);
                assert!(j.append(chunk(&"x".repeat(5000)), seq).is_err());
            }
            j.append(prompt(), seq).unwrap();
        }
        let check = |j: &Journal| {
            for since in [0, CHECKPOINT_STRIDE - 1, CHECKPOINT_STRIDE, j.len() - 1] {
                let replay = super::super::replay::scan(
                    &path,
                    j.replay_offset(since),
                    since,
                    j.len(),
                    &[],
                    usize::MAX,
                )
                .unwrap();
                assert!(replay.events.iter().map(|e| e.seq).eq(since + 1..=j.len()));
            }
        };
        check(&j);
        drop(j);
        check(&open(&path).unwrap());
    }

    #[test]
    fn stale_replay_checkpoint_cannot_skip_requested_records() {
        use super::super::replay::scan;

        let path = fresh_dir("seek-shift").join("s.jsonl");
        let since = CHECKPOINT_STRIDE;
        let head = since + 2;
        let mut journal = open(&path).unwrap();
        for seq in 1..=head {
            journal.append(prompt(), seq).unwrap();
        }
        let boundary = journal.replay_offset(since) as usize;
        drop(journal);
        let compact = fs::read(&path).unwrap();
        let tail = &compact[boundary..];
        let next_len = tail.iter().position(|&b| b == b'\n').unwrap() + 1;
        let full = scan(&path, 0, since, head, &[], usize::MAX).unwrap();
        assert!(full.events.iter().map(|e| e.seq).eq(since + 1..=head));

        // Index a longer first record, then shorten it without changing any seq.
        // The stale offset lands inside record 129, on record 130, or at EOF.
        for shift in [1, next_len, tail.len()] {
            let mut padded = vec![b' '; shift];
            padded.extend_from_slice(&compact);
            fs::write(&path, padded).unwrap();
            let journal = open(&path).unwrap();
            let offset = journal.replay_offset(since);
            assert_eq!(offset as usize, boundary + shift);
            fs::write(&path, &compact).unwrap();
            assert_eq!(
                scan(&path, offset, since, head, &[], usize::MAX).unwrap(),
                full
            );
        }
    }

    #[test]
    fn missing_replay_checkpoint_scans_from_zero() {
        let path = fresh_dir("seek-missing").join("s.jsonl");
        let mut journal = open(&path).unwrap();
        let since = CHECKPOINT_STRIDE;
        for seq in 1..=since + 1 {
            journal.append(prompt(), seq).unwrap();
        }
        journal.offsets.clear();
        let offset = journal.replay_offset(since);
        assert_eq!(offset, 0);
        let replay =
            super::super::replay::scan(&path, offset, since, journal.len(), &[], usize::MAX)
                .unwrap();
        assert!(replay.events.iter().map(|e| e.seq).eq([since + 1]));
    }

    /// A checkpoint followed by one requested, complete record.
    fn journal_with_indexed_tail(name: &str) -> (PathBuf, u64) {
        let path = fresh_dir(name).join("s.jsonl");
        let mut journal = open(&path).unwrap();
        for seq in 1..=CHECKPOINT_STRIDE + 1 {
            journal.append(prompt(), seq).unwrap();
        }
        (path, journal.replay_offset(CHECKPOINT_STRIDE))
    }

    #[test]
    fn indexed_replay_rejects_junk_before_expected_json() {
        let (path, offset) = journal_with_indexed_tail("seek-junk");
        let mut bytes = fs::read(&path).unwrap();
        bytes.insert(offset as usize, b'!');
        fs::write(&path, bytes).unwrap();

        let since = CHECKPOINT_STRIDE;
        let scan = |at| super::super::replay::scan(&path, at, since, since + 1, &[], usize::MAX);
        let from_zero = scan(0).unwrap_err();
        let at_json = scan(offset + 1).unwrap_err();
        assert_eq!(at_json.to_string(), from_zero.to_string());
    }

    #[test]
    fn indexed_replay_ignores_expected_json_without_final_newline() {
        let (path, offset) = journal_with_indexed_tail("seek-no-newline");
        let file = OpenOptions::new().write(true).open(&path).unwrap();
        file.set_len(file.metadata().unwrap().len() - 1).unwrap();

        let since = CHECKPOINT_STRIDE;
        let replay =
            super::super::replay::scan(&path, offset, since, since + 1, &[], usize::MAX).unwrap();
        assert!(replay.events.is_empty());
    }

    #[test]
    fn bytes_left_by_a_failed_truncation_heal() {
        let _torn = crate::lock(&TORN_WARN);
        let path = fresh_dir("heal").join("s.jsonl");
        let mut j = open(&path).unwrap();
        write_all(&mut j, &[spawn()]);
        let end = fs::metadata(&path).unwrap().len();
        let junk = br#"{"seq":2,"ts":2,"e":"update","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"#;
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .write_at(junk, end)
            .unwrap();

        let ev2 = j.append(session(), 2).unwrap();
        assert!(
            fs::metadata(&path).unwrap().len() > j.end,
            "junk is left after the line"
        );
        drop(j);
        let (j, events) = open_events(&path).unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[1], ev2);
        assert_eq!(fs::metadata(&path).unwrap().len(), j.end);
    }

    /// The journal before normalisation: a turn with a pending permission and a pending
    /// elicitation.
    fn mid_turn() -> Vec<EventBody> {
        vec![
            spawn(),
            session(),
            prompt(),
            EventBody::Permission {
                tool_call: json!({"toolCallId": "t1", "title": "Run ls"}),
                options: vec![json!({"optionId": "ok", "name": "Allow", "kind": "allow_once"})],
            },
            EventBody::Elicitation {
                request: json!({"mode": "form", "message": "Colour?"}),
            },
        ]
    }

    fn retained(path: &Path, budget: u64) -> (Journal, Prefix, Vec<JournalEvent>) {
        let mut prefix = Prefix::default();
        let mut tail = Vec::new();
        let journal = Journal::open(path, Arc::default(), budget, false, |record| match record {
            Stored::Checkpoint(p) => prefix = *p,
            Stored::Event(ev) => tail.push(ev),
        })
        .unwrap();
        assert_eq!(prefix.seq, journal.floor());
        assert!(
            tail.iter()
                .map(|ev| ev.seq)
                .eq(prefix.seq + 1..=journal.len())
        );
        (journal, prefix, tail)
    }

    #[test]
    fn repeated_trim_preserves_facts_pending_bodies_and_sparse_index() {
        let path = fresh_dir("bounded").join("s.jsonl");
        let budget = 8192;
        let mut j = Journal::open(&path, Arc::default(), budget, true, drop).unwrap();
        let bodies = mid_turn();
        let mut live = write_all(&mut j, &bodies);
        let mut trims = 0;
        let mut indexed_after_trim = false;
        let mut snapshot = File::open(&path).unwrap();
        let old_identity = snapshot.metadata().unwrap().ino();
        let mut floor = 0;
        for seq in 6..=400 {
            let ev = j
                .append(chunk("a streamed notification body"), seq)
                .unwrap();
            live.apply(&ev);
            assert_eq!(ev.seq, seq);
            assert!(fs::metadata(&path).unwrap().len() <= budget);
            if j.floor() != floor {
                assert!(j.floor() > floor);
                floor = j.floor();
                trims += 1;
            }
            if floor > 0 && seq.is_multiple_of(CHECKPOINT_STRIDE) {
                let offset = j.replay_offset(seq);
                assert_eq!(offset, fs::metadata(&path).unwrap().len());
                indexed_after_trim = true;
            }
        }
        assert!(trims > 2 && indexed_after_trim);
        assert_ne!(old_identity, fs::metadata(&path).unwrap().ino());
        // A replay holding the previous inode can finish its captured prefix.
        let mut old = String::new();
        snapshot.read_to_string(&mut old).unwrap();
        assert!(old.starts_with("{\"seq\":1,"));
        drop(j);
        let (mut j, prefix, tail) = retained(&path, budget);
        assert!(!tail.is_empty());
        assert_eq!(prefix.pending.len(), 2);
        assert_eq!(prefix.pending[0].body, bodies[3]);
        assert_eq!(prefix.pending[1].body, bodies[4]);
        let mut recovered = prefix.facts;
        for ev in tail {
            recovered.apply(&ev);
        }
        assert_eq!(recovered, live);
        let death = j.normalise(&mut recovered, 401).unwrap();
        assert_eq!(death.len(), 4);
        assert_eq!(death[0].seq, 401);
        assert!(recovered.pending.is_empty() && !recovered.running);
        for seq in 405..=560 {
            j.append(prompt(), seq).unwrap();
        }
        drop(j);
        let (_, prefix, _) = retained(&path, budget);
        assert!(prefix.seq >= 404 && prefix.pending.is_empty());
    }

    #[test]
    fn oversized_legacy_migration_validates_before_replacement_and_keeps_raw_tail() {
        let path = fresh_dir("migration").join("s.jsonl");
        let mut j = open(&path).unwrap();
        write_all(&mut j, &mid_turn());
        let policy = serde_json::from_value(
            json!({"rules":[{"action":"allow", "command":{"matches":["["]}}]}),
        )
        .unwrap();
        j.append(EventBody::Policy { policy }, 6).unwrap();
        for seq in 7..100 {
            j.append(chunk("legacy notification"), seq).unwrap();
        }
        drop(j);
        let unknown = b"{\"seq\":100,\"ts\":100,\"e\":\"newer_event\",\"futureField\":123}\n";
        OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(unknown)
            .unwrap();
        let original = fs::read(&path).unwrap();
        let budget = 3072;
        assert!(original.len() as u64 > budget);
        let mut bad = original.clone();
        bad.extend_from_slice(b"broken\n");
        fs::write(&path, &bad).unwrap();
        assert!(Journal::open(&path, Arc::default(), budget, false, drop).is_err());
        assert_eq!(fs::read(&path).unwrap(), bad);
        fs::write(&path, original).unwrap();
        let (mut j, prefix, tail) = retained(&path, budget);
        let on_disk = fs::read(&path).unwrap();
        assert!(on_disk.len() as u64 <= budget && on_disk.ends_with(unknown));
        assert!(prefix.seq >= 6 && prefix.policy_notice && prefix.facts.policy.is_none());
        assert_eq!(prefix.pending.len(), 2);
        assert_eq!(tail.last().unwrap().seq, 100);
        let notice = EventBody::Notice {
            level: wb_proto::journal::NoticeLevel::Warn,
            text: super::super::INVALID_POLICY_NOTICE.into(),
        };
        assert_eq!(j.append(notice, 101).unwrap().seq, 101);
        for seq in 102..=160 {
            j.append(prompt(), seq).unwrap();
        }
        drop(j);
        let (j, prefix, _) = retained(&path, budget);
        assert_eq!(j.len(), 160);
        assert!(prefix.seq >= 101 && !prefix.policy_notice);
    }

    #[test]
    fn oversized_legacy_state_is_readable_without_bypassing_write_budget() {
        let path = fresh_dir("read-only").join("s.jsonl");
        let mut j = open(&path).unwrap();
        let task = "a".repeat(1500);
        j.append(
            EventBody::Task {
                task: Some(task.clone()),
            },
            1,
        )
        .unwrap();
        drop(j);
        let before = fs::read(&path).unwrap();
        let (mut j, prefix, _) = retained(&path, 1024);
        assert!(j.over_budget());
        assert_eq!(prefix.facts.task, Some(task));
        assert_eq!(j.len(), 1);
        assert!(j.append(prompt(), 2).is_err());
        assert_eq!(fs::read(&path).unwrap(), before);
        drop(j);
        assert_eq!(open(&path).unwrap().append(prompt(), 2).unwrap().seq, 2);
    }

    #[test]
    fn lowered_cap_reads_old_checkpoint_before_its_resolution() {
        let path = fresh_dir("lowered-checkpoint").join("s.jsonl");
        let cap = 1024;
        let mut saved = Prefix::default();
        saved.apply(JournalEvent {
            seq: 1,
            ts: 1,
            body: EventBody::Elicitation {
                request: json!({"message":"choose", "data":"x".repeat(4096)}),
            },
        });
        let resolution = JournalEvent {
            seq: 2,
            ts: 2,
            body: saved.facts.death_lines(true, "").remove(0),
        };
        let mut bytes = line::encode(&saved);
        assert!(bytes.len() as u64 > cap);
        bytes.extend(line::encode(&resolution));
        fs::write(&path, &bytes).unwrap();

        // Scale down the legacy event-line ceiling instead of writing 32 MiB.
        let file = File::open(&path).unwrap();
        let mut scan = Scan::new(&file, bytes.len() as u64, cap).unwrap();
        scan.max_line = cap;
        let Some(Stored::Checkpoint(prefix)) = scan.next().unwrap() else {
            panic!("missing old checkpoint");
        };
        assert_eq!(prefix.pending, saved.pending);
        assert!(matches!(scan.next().unwrap(), Some(Stored::Event(ev)) if ev == resolution));
        assert!(scan.next().unwrap().is_none());

        let (mut j, prefix, tail) = retained(&path, cap);
        let mut facts = prefix.facts;
        for ev in tail {
            facts.apply(&ev);
        }
        assert!(facts.pending.is_empty());
        assert_eq!(j.append(prompt(), 3).unwrap().seq, 3);
    }

    #[test]
    fn oversized_checkpoint_allowance_is_limited_to_one_framed_header() {
        let path = fresh_dir("checkpoint-framing").join("s.jsonl");
        let mut saved = Prefix::default();
        saved.apply(JournalEvent {
            seq: 1,
            ts: 1,
            body: chunk("x"),
        });
        let mut split = line::encode(&saved);
        // Legal JSON whitespace inside the header, but not a single record.
        let close = split.len() - 2;
        split.insert(close, b'\n');
        let ordinary = line::encode(&JournalEvent {
            seq: 1,
            ts: 1,
            body: chunk(&"x".repeat(512)),
        });
        for bytes in [split, ordinary] {
            fs::write(&path, &bytes).unwrap();
            let file = File::open(&path).unwrap();
            let mut scan = Scan::new(&file, bytes.len() as u64, 128).unwrap();
            scan.max_line = 128;
            assert!(scan.next().is_err());
        }
    }

    #[test]
    fn compaction_never_installs_a_checkpoint_too_deep_to_reopen() {
        let path = fresh_dir("checkpoint-depth").join("s.jsonl");
        let cap = 2048;
        let mut j = Journal::open(&path, Arc::default(), cap, true, drop).unwrap();
        let request = (0..126).fold(json!(0), |inner, _| serde_json::Value::Array(vec![inner]));
        let question = j.append(EventBody::Elicitation { request }, 1).unwrap();
        let event: JournalEvent = serde_json::from_slice(&line::encode(&question)).unwrap();
        assert_eq!(event, question);
        j.append(chunk(&"a".repeat(1200)), 2).unwrap();
        let original = fs::read(&path).unwrap();
        let result = j.append(chunk(&"b".repeat(800)), 3);
        if result.is_err() {
            assert_eq!(fs::read(&path).unwrap(), original);
        }
        let head = j.len();
        drop(j);
        let (j, _, _) = retained(&path, cap);
        assert_eq!(j.len(), head);
        drop(j);

        // A lower cap on restart must not turn a readable legacy file into
        // an unreadable checkpoint either, even when no suffix can be kept.
        fs::write(&path, &original).unwrap();
        let (j, _, _) = retained(&path, 1024);
        assert_eq!(j.len(), 2);
        if j.over_budget() {
            assert_eq!(fs::read(&path).unwrap(), original);
        }
    }

    #[test]
    fn migration_keeps_large_newest_line_that_fits_with_the_header() {
        let path = fresh_dir("large-newest").join("s.jsonl");
        let mut j = open(&path).unwrap();
        for seq in 1..=16 {
            j.append(prompt(), seq).unwrap();
        }
        let latest = j.append(chunk(&"a".repeat(1150)), 17).unwrap();
        drop(j);
        let (_, prefix, tail) = retained(&path, 2048);
        assert_eq!(prefix.seq, 16);
        assert_eq!(tail, [latest]);
    }

    #[test]
    fn checkpoint_only_restart_and_unrepresentable_append_fail_closed() {
        let path = fresh_dir("floor-only").join("s.jsonl");
        let mut j = open(&path).unwrap();
        j.append(chunk(&"legacy chunk".repeat(1000)), 1).unwrap();
        drop(j);
        let budget = 1024;
        let (j, prefix, tail) = retained(&path, budget);
        assert_eq!((prefix.seq, j.len()), (1, 1));
        assert!(tail.is_empty());
        drop(j);
        let (mut j, _, _) = retained(&path, budget);
        let before = fs::read(&path).unwrap();
        assert!(j.append(chunk(&"x".repeat(2000)), 2).is_err());
        assert_eq!(j.len(), 1);
        assert_eq!(fs::read(&path).unwrap(), before);
        assert_eq!(j.append(prompt(), 2).unwrap().seq, 2);

        // Individually legal events may need more room than is available for
        // their required checkpoint plus the new event. Preserve the old file.
        let path = fresh_dir("unrepresentable-state").join("s.jsonl");
        let mut j = Journal::open(&path, Arc::default(), budget, true, drop).unwrap();
        j.append(
            EventBody::Task {
                task: Some("t".repeat(750)),
            },
            1,
        )
        .unwrap();
        let before = fs::read(&path).unwrap();
        assert!(j.append(chunk(&"x".repeat(400)), 2).is_err());
        assert_eq!(j.len(), 1);
        assert_eq!(fs::read(&path).unwrap(), before);
        assert!(!path.with_extension("jsonl.tmp").exists());
    }

    const NORMALISED: &str = concat!(
        r#"{"seq":6,"ts":99,"e":"permission_resolved","req":4,"outcome":{"outcome":"cancelled"},"by":"hub"}"#,
        "\n",
        r#"{"seq":7,"ts":99,"e":"elicitation_resolved","req":5,"response":{"action":"cancel"},"by":"hub"}"#,
        "\n",
        r#"{"seq":8,"ts":99,"e":"turn_error","code":"interrupted","message":"interrupted by a hub restart"}"#,
        "\n",
        r#"{"seq":9,"ts":99,"e":"exit","code":null,"signal":null,"reason":"hub_restart"}"#,
        "\n",
    );

    /// Opens the journal at `path`, folds it and normalises it at ts 99.
    fn load(path: &Path) -> (Journal, Facts, Result<Vec<JournalEvent>, WriteFault>) {
        let (mut j, events) = open_events(path).unwrap();
        let mut facts = fold(&events);
        let res = j.normalise(&mut facts, 99);
        (j, facts, res)
    }

    #[test]
    fn normalisation_appends_exactly_the_death_invariant() {
        let path = fresh_dir("norm").join("s.jsonl");
        let mut j = open(&path).unwrap();
        write_all(&mut j, &mid_turn());
        drop(j);
        let before = fs::read(&path).unwrap();

        let (j, facts, res) = load(&path);
        let appended = res.unwrap();
        assert_eq!(
            appended.iter().map(|e| e.seq).collect::<Vec<_>>(),
            [6, 7, 8, 9]
        );
        let after = fs::read(&path).unwrap();
        assert_eq!(&after[..before.len()], &before[..]);
        assert_eq!(
            std::str::from_utf8(&after[before.len()..]).unwrap(),
            NORMALISED
        );

        assert_eq!(j.len(), 9);
        assert!(!facts.running && facts.pending.is_empty());
        assert_eq!(facts.activity, wb_proto::hub::Activity::None);
        let last = facts.last.clone().unwrap();
        assert_eq!(
            (last.seq, last.error.unwrap().code.as_str()),
            (8, "interrupted")
        );
        drop(j);

        let (_, again, res) = load(&path);
        assert!(
            res.unwrap().is_empty(),
            "a normalised journal is left alone"
        );
        assert_eq!(again, facts);
        assert_eq!(fs::read(&path).unwrap(), after);
    }

    #[test]
    fn normalisation_ends_a_setup() {
        let path = fresh_dir("norm-setup").join("s.jsonl");
        let mut j = open(&path).unwrap();
        write_all(&mut j, &[spawn()]);
        drop(j);
        let (_, facts, res) = load(&path);
        let bodies: Vec<EventBody> = res.unwrap().into_iter().map(|e| e.body).collect();
        assert_eq!(
            bodies,
            [
                EventBody::SetupError {
                    code: SetupErrorCode::Interrupted,
                    message: HUB_RESTART.into(),
                    rpc: None
                },
                EventBody::Exit {
                    code: None,
                    signal: None,
                    reason: ExitReason::HubRestart
                },
            ]
        );
        assert!(!facts.running);
    }

    #[test]
    fn normalisation_of_an_idle_live_agent_appends_only_the_exit() {
        let auth_wait = EventBody::SetupError {
            code: SetupErrorCode::AuthRequired,
            message: "log in".into(),
            rpc: None,
        };
        for (name, bodies) in [
            ("idle", vec![spawn(), session()]),
            ("auth", vec![spawn(), auth_wait]),
        ] {
            let path = fresh_dir(&format!("norm-{name}")).join("s.jsonl");
            let mut j = open(&path).unwrap();
            write_all(&mut j, &bodies);
            drop(j);
            let (_, _, res) = load(&path);
            let appended = res.unwrap();
            assert_eq!(appended.len(), 1, "{name}");
            assert!(matches!(
                appended[0].body,
                EventBody::Exit {
                    reason: ExitReason::HubRestart,
                    ..
                }
            ));
        }
    }

    #[test]
    fn normalisation_leaves_journals_without_a_live_spawn_alone() {
        let spawn_failed = EventBody::SetupError {
            code: SetupErrorCode::SpawnFailed,
            message: "no such file".into(),
            rpc: None,
        };
        let exited = EventBody::Exit {
            code: Some(0),
            signal: None,
            reason: ExitReason::Exited,
        };
        for (name, bodies) in [
            ("empty", vec![]),
            ("spawn-failed", vec![spawn_failed]),
            ("ended", vec![spawn(), session(), exited]),
        ] {
            let path = fresh_dir(&format!("alone-{name}")).join("s.jsonl");
            let mut j = open(&path).unwrap();
            write_all(&mut j, &bodies);
            drop(j);
            let before = fs::read(&path).unwrap();
            let (_, _, res) = load(&path);
            assert!(res.unwrap().is_empty(), "{name}");
            assert_eq!(fs::read(&path).unwrap(), before, "{name}");
        }
    }

    #[test]
    fn a_fault_during_normalisation_folds_what_was_written_and_a_retry_completes() {
        let path = fresh_dir("norm-fault").join("s.jsonl");
        let mut j = open(&path).unwrap();
        write_all(&mut j, &mid_turn());
        drop(j);
        let before = fs::read(&path).unwrap();

        let (mut j, events) = open_events(&path).unwrap();
        let mut facts = fold(&events);
        j.fail_at = Some(7);
        assert!(j.normalise(&mut facts, 99).is_err());
        assert_eq!(facts.head_seq, 6);
        assert_eq!(facts.pending.iter().map(|p| p.req).collect::<Vec<_>>(), [5]);
        assert!(facts.running);
        // Inspect the active writer without opening a second append handle.
        let on_disk = fs::read_to_string(&path)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(fold(&on_disk), facts, "the facts are the fold of the disk");

        let retried = j.normalise(&mut facts, 99).unwrap();
        assert_eq!(retried.iter().map(|e| e.seq).collect::<Vec<_>>(), [7, 8, 9]);
        let after = fs::read(&path).unwrap();
        assert_eq!(
            std::str::from_utf8(&after[before.len()..]).unwrap(),
            NORMALISED
        );
        assert!(!facts.running);
    }

    #[test]
    fn failed_question_shrink_stays_pending_until_synced() {
        for fail_truncate in [false, true] {
            let path = fresh_dir(&format!("rollback-{fail_truncate}")).join("s.jsonl");
            let mut j = open(&path).unwrap();
            j.append(spawn(), 1).unwrap();
            let prefix = fs::read(&path).unwrap();
            j.fail_sync = true;
            j.fail_truncate = fail_truncate;
            j.fail_shrink_sync = !fail_truncate;
            let q = EventBody::Elicitation { request: json!({}) };
            assert!(j.append(q, 2).is_err());
            assert!(
                j.truncate_before_write,
                "missing rollback ({fail_truncate})"
            );
            j.fail_truncate = false;
            j.fail_shrink_sync = false;
            j.fail_sync = false;
            assert!(j.append(prompt(), 2).is_err(), "uncertain prefix accepted");
            assert!(!j.truncate_before_write);
            assert_eq!(fs::read(&path).unwrap(), prefix);
            drop(j);
            let (mut recovered, events) = open_events(&path).unwrap();
            assert_eq!(events.len(), 1, "replayed a never-offered question");
            assert_eq!(recovered.append(prompt(), 3).unwrap().seq, 2);
        }
    }

    #[tokio::test]
    async fn sync_reaches_the_disk_off_the_caller() {
        let path = fresh_dir("sync").join("s.jsonl");
        let mut j = open(&path).unwrap();
        write_all(&mut j, &[spawn()]);
        j.sync().await.unwrap().unwrap();
    }
}
