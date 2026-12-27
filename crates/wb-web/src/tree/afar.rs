//! Sessions whose files are not this user's to read. For each host with a command,
//! `HARNESS SESSION` added to it starts the sender there ([`super::send`]); for the
//! sessions of the worker ([`super::worker`]) its socket does. What comes is written into
//! a cache that is laid out as the folders there, one folder for each session. The reader
//! reads that; nothing after this file knows where the session runs.
//!
//! What comes in is taken as if an enemy had sent it: a stream can write only paths that
//! the reader accepts for its own session, below that session's folder, without following
//! a link, and not more than the cache holds.
#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, DirBuilder, File};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::fd::OwnedFd;
use std::os::unix::fs::{DirBuilderExt, FileExt, MetadataExt};
use std::os::unix::process::CommandExt;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, RwLock, RwLockReadGuard};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use rustix::event::{PollFd, PollFlags, Timespec, poll};
use rustix::fs::{AtFlags, FileType, Mode, OFlags, fcntl_setfl, mkdirat, openat, statat, unlinkat};
use rustix::net::{AddressFamily, SocketAddrUnix, SocketFlags, SocketType, connect, socket_with};
use rustix::process::{
    Pid, Signal, WaitId, WaitIdOptions, geteuid, kill_process, kill_process_group, waitid,
};
use serde_json::json;

use super::files::{PIECES_MAX, Place, Sources, belongs, valid_id};
use super::send::{ALIVE_EVERY, Frame, HAVE_MAX, LINE_MAX, PART_MAX, Part, Seen};
use super::worker;
use crate::observed::ObservedSession;

const LIMIT: u64 = 2 << 30;
/// A connection ends this long after the last question about its session.
const IDLE: Duration = Duration::from_secs(60);
/// A connection that failed is tried again after this, when somebody asks.
const RETRY: Duration = Duration::from_secs(10);
const LINKS_MAX: usize = 4;
/// A connection that nobody asked about for this long makes room for another.
const UNUSED: Duration = Duration::from_secs(10);
/// How long the first question waits for a session that is not here yet.
const WAIT: Duration = Duration::from_millis(1500);
/// A machine that says nothing for this long is not there.
const SILENT: Duration = ALIVE_EVERY.saturating_mul(4);
/// How long a command may take to end by itself, and then after a signal.
const GRACE: Duration = Duration::from_secs(2);
/// What a file takes besides its bytes, so that empty ones count too.
const FILE_COST: u64 = 4 << 10;

const ON_ITS_WAY: &str = "Its history is on its way.";
const UNREADABLE: &str = "Its history cannot be read whole. Showing what was read before.";

/// What is said of a session that is elsewhere.
pub(super) struct Reasons {
    unreachable: &'static str,
    /// The same when nothing was read before.
    nothing: &'static str,
    /// Why nothing more of it comes.
    pub silent: &'static str,
    /// Why it cannot be forked.
    pub fork: &'static str,
}

static MACHINE: Reasons = Reasons {
    unreachable: "Its machine cannot be reached. Showing what was read before.",
    nothing: "Its machine cannot be reached. Showing recent observed activity.",
    silent: "its machine sends nothing now",
    fork: "it runs on another machine",
};
static WORKER: Reasons = Reasons {
    unreachable: "Its files cannot be reached. Showing what was read before.",
    nothing: "Its files cannot be reached.",
    silent: "nothing is sent of it now",
    fork: "its agent runs as another user",
};

/// Where a sender is.
#[derive(Clone)]
enum Way {
    Command(Vec<String>),
    /// The worker's socket.
    Worker(PathBuf),
}

impl Way {
    fn reasons(&self) -> &'static Reasons {
        match self {
            Self::Command(_) => &MACHINE,
            Self::Worker(_) => &WORKER,
        }
    }

    /// What asks for a session, before what is here of it.
    fn request(&self, session: &ObservedSession) -> Vec<u8> {
        let (harness, id) = (&session.harness, &session.session_id);
        match self {
            Self::Command(_) => Vec::new(),
            Self::Worker(_) => {
                let request = json!({"op": "send", "harness": harness, "session": id});
                format!("{request}\n").into_bytes()
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Trouble {
    /// The connection ended or fell silent.
    Unreachable,
    /// The session is not there, or what came was refused.
    Unreadable,
}

/// Why a connection ended, with words for the log.
struct Failure(Trouble, String);

fn unreadable(why: impl ToString) -> Failure {
    Failure(Trouble::Unreadable, why.to_string())
}

fn refused(why: &str) -> io::Error {
    io::Error::other(why.to_owned())
}

/// A session that somebody asked about lately.
struct Link {
    asked: Instant,
    begun: Instant,
    /// It is connected.
    live: bool,
    stop: bool,
    /// All that was there has come.
    ready: bool,
    /// How the last connection ended, until the next one brings something.
    trouble: Option<Trouble>,
    ended: Instant,
    /// Held to write by whoever changes its files, and to read by whoever reads them: a
    /// file's bytes and its time change together.
    files: Arc<RwLock<()>>,
}

/// A session in the cache.
struct Kept {
    bytes: u64,
    files: usize,
    used: SystemTime,
}

#[derive(Default)]
struct State {
    links: HashMap<String, Link>,
    /// By the session's folder, `HOST/HARNESS/SESSION`.
    kept: HashMap<String, Kept>,
}

#[derive(Default)]
struct Shared {
    root: PathBuf,
    limit: u64,
    idle: Duration,
    retry: Duration,
    state: Mutex<State>,
    changed: Condvar,
}

#[derive(Default)]
pub(crate) struct Afar {
    ways: BTreeMap<String, Way>,
    shared: Arc<Shared>,
}

/// What is here of a session that is elsewhere.
pub(super) struct View {
    pub sources: Sources,
    /// Its transcript in the cache.
    pub transcript: Option<String>,
    pub notice: Option<&'static str>,
    pub reasons: &'static Reasons,
    files: Arc<RwLock<()>>,
}

impl View {
    /// Nothing changes in the session's files while this is held.
    pub fn still(&self) -> RwLockReadGuard<'_, ()> {
        self.files.read().unwrap_or_else(|e| e.into_inner())
    }
}

impl Afar {
    /// `commands` are those of other hosts, and `worker` is the socket of the worker.
    pub(crate) fn new(
        state_dir: &Path,
        commands: BTreeMap<String, Vec<String>>,
        worker: Option<PathBuf>,
    ) -> Self {
        let commands = commands
            .into_iter()
            .map(|(host, c)| (host, Way::Command(c)));
        let worker = worker.map(|socket| (worker::HOST.to_owned(), Way::Worker(socket)));
        let ways = commands.chain(worker).collect();
        Self::with(state_dir, ways, LIMIT, IDLE, RETRY)
    }

    fn with(
        state_dir: &Path,
        ways: BTreeMap<String, Way>,
        limit: u64,
        idle: Duration,
        retry: Duration,
    ) -> Self {
        let mut root = state_dir.join("afar");
        // Of a host that is not configured any more nothing stays.
        for dir in fs::read_dir(&root).into_iter().flatten().flatten() {
            if !(dir.file_name().to_str()).is_some_and(|name| ways.contains_key(name)) {
                let _ = fs::remove_dir_all(dir.path());
            }
        }
        if !ways.is_empty() {
            let made = folder(&root).and_then(|()| root.canonicalize());
            match made {
                Ok(path) => root = path,
                Err(e) => tracing::warn!("cannot keep sessions that are elsewhere: {e}"),
            }
        }
        let kept = kept(&root);
        Self {
            ways,
            shared: Arc::new(Shared {
                root,
                limit,
                idle,
                retry,
                state: Mutex::new(State {
                    kept,
                    ..State::default()
                }),
                changed: Condvar::new(),
            }),
        }
    }

    /// What is here of a session, and a connection to its sender while somebody asks.
    /// Nothing for a host without one.
    pub(super) fn look(&self, session: &ObservedSession) -> Option<View> {
        let (harness, id) = (&*session.harness, &*session.session_id);
        let way = self.ways.get(&session.host)?;
        // The ID is an argument, and must never be an option.
        if !Sources::knows(harness) || !valid_id(id) || id.starts_with('-') {
            return None;
        }
        let key = format!("{}/{harness}/{id}", session.host);
        let sources = Sources::only(&self.shared.root.join(&key));
        let find = || sources.find(harness, id).ok()?.transcript_path;
        let mut transcript = find();
        let mut state = self.shared.state();
        let now = Instant::now();
        let State { links, kept } = &mut *state;
        links.retain(|k, link| {
            // Whoever still reads it holds its lock.
            let used = link.live || Arc::strong_count(&link.files) > 1;
            used || *k == key || link.asked.elapsed() < self.shared.idle
        });
        if let Some(kept) = kept.get_mut(&key) {
            kept.used = SystemTime::now();
        }
        let link = links.entry(key.clone()).or_insert_with(|| Link {
            asked: now,
            begun: now,
            live: false,
            stop: false,
            ready: false,
            trouble: None,
            ended: now,
            files: Arc::default(),
        });
        link.asked = now;
        let files = link.files.clone();
        let (ready, trouble) = loop {
            let Some(link) = state.links.get(&key) else {
                break (false, None);
            };
            let rest = WAIT.saturating_sub(link.begun.elapsed());
            let again = link.trouble.is_none_or(|trouble| {
                let wait = match trouble {
                    Trouble::Unreachable => self.shared.retry,
                    Trouble::Unreadable => self.shared.retry * 6,
                };
                link.ended.elapsed() >= wait
            });
            let seen = (link.ready, link.trouble);
            if !link.live && again && state.room() {
                self.start(&mut state, &key, way, harness, id);
                continue;
            }
            if transcript.is_some() || seen != (false, None) || rest.is_zero() {
                break seen;
            }
            let waited = self.shared.changed.wait_timeout(state, rest);
            state = waited.unwrap_or_else(|e| e.into_inner()).0;
        };
        drop(state);
        if transcript.is_none() {
            transcript = find();
        }
        let notice = match trouble {
            _ if ready => None,
            None => Some(ON_ITS_WAY),
            Some(Trouble::Unreachable) => Some(match transcript {
                Some(_) => way.reasons().unreachable,
                None => way.reasons().nothing,
            }),
            // Then the reader says that there is no history here.
            Some(Trouble::Unreadable) if transcript.is_none() => None,
            Some(Trouble::Unreadable) => Some(UNREADABLE),
        };
        Some(View {
            sources,
            transcript,
            notice,
            reasons: way.reasons(),
            files,
        })
    }

    fn start(&self, state: &mut State, key: &str, way: &Way, harness: &str, id: &str) {
        let Some(link) = state.links.get_mut(key) else {
            return;
        };
        link.begun = Instant::now();
        (link.live, link.stop, link.ready) = (true, false, false);
        let files = link.files.clone();
        let (shared, name, way) = (self.shared.clone(), key.to_owned(), way.clone());
        let session = ObservedSession::blank("", harness, id, None, 0);
        let run = move || {
            let follow = AssertUnwindSafe(|| shared.follow(&name, session, &way, &files));
            let end = catch_unwind(follow).unwrap_or_else(|_| Err(unreadable("it panicked")));
            shared.ended(&name, end);
        };
        if let Err(e) = thread::Builder::new().name("afar".into()).spawn(run) {
            link.live = false;
            link.trouble = Some(Trouble::Unreachable);
            link.ended = Instant::now();
            tracing::warn!("cannot read a session that is elsewhere: {e}");
        }
    }
}

impl State {
    /// Whether one more connection may start. If not, the one that was not used for longest
    /// is told to end.
    fn room(&mut self) -> bool {
        let live = self.links.values_mut().filter(|link| link.live);
        let live: Vec<&mut Link> = live.collect();
        if live.len() < LINKS_MAX {
            return true;
        }
        if !live.iter().any(|link| link.stop)
            && let Some(oldest) = live.into_iter().min_by_key(|link| link.asked)
        {
            oldest.stop = oldest.asked.elapsed() > UNUSED;
        }
        false
    }
}

impl Shared {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn stopped(&self, key: &str) -> bool {
        let state = self.state();
        (state.links.get(key)).is_none_or(|link| link.stop || link.asked.elapsed() > self.idle)
    }

    fn ended(&self, key: &str, end: Result<(), Failure>) {
        let mut state = self.state();
        // The connection holds its lock too.
        let read = |link: &Link| Arc::strong_count(&link.files) > 2;
        if end.is_ok() && !state.links.get(key).is_some_and(read) {
            state.links.remove(key);
        } else if let Some(link) = state.links.get_mut(key) {
            (link.live, link.ready) = (false, false);
            link.ended = Instant::now();
            let before = link.trouble.take();
            if let Err(Failure(trouble, why)) = end {
                // Somebody who keeps asking makes no new line each time.
                if before != Some(trouble) {
                    tracing::warn!("reading {key} ended: {why:?}");
                }
                link.trouble = Some(trouble);
            }
        }
        drop(state);
        self.changed.notify_all();
    }

    /// Connects and writes what comes, until nobody asks any more.
    fn follow(
        &self,
        key: &str,
        session: ObservedSession,
        way: &Way,
        files: &RwLock<()>,
    ) -> Result<(), Failure> {
        let dir = self.root.join(key);
        let end = self.connect(key, &dir, &session, way, files);
        // Tells the next run of the server which session was used last.
        let _ = File::open(&dir).and_then(|dir| dir.set_modified(SystemTime::now()));
        // Goes only if nothing came.
        let _ = fs::remove_dir(&dir);
        if !dir.exists() {
            self.state().kept.remove(key);
        }
        end
    }

    fn connect(
        &self,
        key: &str,
        dir: &Path,
        session: &ObservedSession,
        way: &Way,
        files: &RwLock<()>,
    ) -> Result<(), Failure> {
        let (top, have) = {
            let _still = files.write().unwrap_or_else(|e| e.into_inner());
            self.open(key, dir, session).map_err(unreadable)?
        };
        let mut line = way.request(session);
        line.extend(have);
        line.push(b'\n');
        let mut pipe = Pipe::start(way, session, || self.stopped(key))
            .map_err(|e| Failure(Trouble::Unreachable, e.to_string()))?;
        let sent = pipe.send(&line);
        let mut input = BufReader::with_capacity(64 << 10, pipe);
        let end = sent
            .map_err(|e| Failure(Trouble::Unreachable, e.to_string()))
            .and_then(|()| self.receive(key, session, &top, &mut input, files));
        match end {
            _ if input.get_ref().stopped => Ok(()),
            Ok(never) => match never {},
            Err(Failure(trouble, why)) => {
                let said = String::from_utf8_lossy(&input.get_ref().said);
                Err(Failure(trouble, format!("{why}: {}", said.trim())))
            }
        }
    }

    /// The session's folder, and what it has, as the line for the sender. Room for it is
    /// counted from here on.
    fn open(
        &self,
        key: &str,
        dir: &Path,
        session: &ObservedSession,
    ) -> io::Result<(OwnedFd, Vec<u8>)> {
        let sources = Sources::only(dir);
        let me = geteuid().as_raw();
        let mut have = BTreeMap::new();
        let found = sources.find(&session.harness, &session.session_id);
        let pieces = found.and_then(|there| Ok((sources.pieces(&there, me)?, there)));
        let known = pieces.is_ok();
        if let Ok((pieces, there)) = pieces {
            for path in pieces.paths {
                let file = sources.piece(&there, &path, me)?;
                have.insert(path, Seen::now(&file)?);
            }
        }
        let mut line = serde_json::to_vec(&have)?;
        // Without its transcript the rest is of no use, and a list that is too long would be
        // refused each time.
        let anew = !known || line.len() as u64 >= HAVE_MAX;
        if anew {
            line = b"{}".to_vec();
            match fs::remove_dir_all(dir) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                _ => {}
            }
        }
        let (bytes, files) = if anew { (0, 0) } else { weigh(dir) };
        let used = SystemTime::now();
        let kept = Kept { bytes, files, used };
        self.state().kept.insert(key.to_owned(), kept);
        if anew {
            self.grow(key, FILE_COST, 1)?;
            folder(dir)?;
        }
        Ok((Place::at(dir)?.into(), line))
    }

    fn receive(
        &self,
        key: &str,
        session: &ObservedSession,
        top: &OwnedFd,
        input: &mut impl BufRead,
        files: &RwLock<()>,
    ) -> Result<std::convert::Infallible, Failure> {
        let lost = |e: io::Error| Failure(Trouble::Unreachable, e.to_string());
        let mut line = Vec::new();
        let mut bytes = Vec::new();
        loop {
            line.clear();
            (&mut *input)
                .take(LINE_MAX)
                .read_until(b'\n', &mut line)
                .map_err(lost)?;
            if !line.ends_with(b"\n") {
                return Err(match line.len() as u64 {
                    LINE_MAX => unreadable("a line is too long"),
                    _ => lost(refused("the connection ended")),
                });
            }
            // Its own words could quote the line.
            let frame =
                serde_json::from_slice(&line).map_err(|_| unreadable("a line is no frame"))?;
            let ready = matches!(frame, Frame::Ready);
            match frame {
                Frame::Missing => return Err(unreadable("there is no such session to read")),
                Frame::Alive | Frame::Ready => {}
                Frame::Gone(path) => {
                    if !belongs(&path, session) {
                        return Err(unreadable("a path is not one of the session"));
                    }
                    let _still = files.write().unwrap_or_else(|e| e.into_inner());
                    if let Some((dir, name)) =
                        self.within(key, top, &path, false).map_err(unreadable)?
                    {
                        self.remove(key, &dir, name).map_err(unreadable)?;
                    }
                }
                Frame::Part(part) => {
                    if part.length > PART_MAX || !belongs(&part.path, session) {
                        return Err(unreadable("a part is not one of the session"));
                    }
                    bytes.resize(part.length, 0);
                    input.read_exact(&mut bytes).map_err(lost)?;
                    let _still = files.write().unwrap_or_else(|e| e.into_inner());
                    self.put(key, top, &part, &bytes).map_err(unreadable)?;
                }
            }
            let mut state = self.state();
            if let Some(link) = state.links.get_mut(key)
                && (ready || link.trouble.is_some())
            {
                link.ready |= ready;
                link.trouble = None;
                drop(state);
                self.changed.notify_all();
            }
        }
    }

    fn put(&self, key: &str, top: &OwnedFd, part: &Part, bytes: &[u8]) -> io::Result<()> {
        let modified = SystemTime::UNIX_EPOCH
            .checked_add(Duration::from_millis(part.modified))
            .ok_or_else(|| refused("a time is out of range"))?;
        if part.anew && part.offset != 0 {
            return Err(refused("a new file does not start at its start"));
        }
        let Some((dir, name)) = self.within(key, top, &part.path, part.anew)? else {
            return Err(refused("a part does not follow what is there"));
        };
        let mut flags = OFlags::RDWR | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
        if part.anew {
            self.remove(key, &dir, name)?;
            self.grow(key, FILE_COST, 1)?;
            flags |= OFlags::CREATE | OFlags::EXCL;
        }
        let file = File::from(openat(&dir, name, flags, Mode::RUSR | Mode::WUSR)?);
        let meta = file.metadata()?;
        if !meta.is_file() || meta.nlink() != 1 || meta.uid() != geteuid().as_raw() {
            return Err(refused("a file in the cache is not its own"));
        }
        if part.offset > meta.len() {
            return Err(refused("a part does not follow what is there"));
        }
        let end = part.offset + bytes.len() as u64;
        self.grow(key, end.saturating_sub(meta.len()), 0)?;
        file.write_all_at(bytes, part.offset)?;
        file.set_modified(modified)
    }

    /// The folder and the name of a path that [`belongs`] accepted. None of the folders on
    /// the way to it is a link. One that is missing is made, if `make`, and counts as a
    /// file.
    fn within<'a>(
        &self,
        key: &str,
        top: &OwnedFd,
        path: &'a str,
        make: bool,
    ) -> io::Result<Option<(OwnedFd, &'a str)>> {
        let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let mut dir = top.try_clone()?;
        let mut rest = path;
        while let Some((name, more)) = rest.split_once('/') {
            dir = match openat(&dir, name, flags, Mode::empty()) {
                Err(rustix::io::Errno::NOENT) if make => {
                    self.grow(key, FILE_COST, 1)?;
                    mkdirat(&dir, name, Mode::RWXU)?;
                    openat(&dir, name, flags, Mode::empty())?
                }
                Err(rustix::io::Errno::NOENT) => return Ok(None),
                dir => dir?,
            };
            rest = more;
        }
        Ok(Some((dir, rest)))
    }

    /// Takes a file, or whatever has its name, out of the cache.
    fn remove(&self, key: &str, dir: &OwnedFd, name: &str) -> io::Result<()> {
        let stat = match statat(dir, name, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(stat) => stat,
            Err(rustix::io::Errno::NOENT) => return Ok(()),
            Err(e) => return Err(e.into()),
        };
        unlinkat(dir, name, AtFlags::empty())?;
        if FileType::from_raw_mode(stat.st_mode) == FileType::RegularFile
            && let Some(kept) = self.state().kept.get_mut(key)
        {
            kept.files = kept.files.saturating_sub(1);
            kept.bytes = (kept.bytes).saturating_sub(stat.st_size as u64 + FILE_COST);
        }
        Ok(())
    }

    /// Counts what is about to be written, and makes room for it: the sessions that nobody
    /// asked about for longest go, whole.
    fn grow(&self, key: &str, bytes: u64, files: usize) -> io::Result<()> {
        let mut state = self.state();
        let State { links, kept } = &mut *state;
        while kept.values().map(|k| k.bytes).sum::<u64>() + bytes > self.limit {
            let old = kept
                .iter()
                .filter(|(k, _)| *k != key && !links.contains_key(*k));
            let Some(old) = old.min_by_key(|(_, k)| k.used).map(|(k, _)| k.clone()) else {
                return Err(refused("the cache is full"));
            };
            fs::remove_dir_all(self.root.join(&old))?;
            kept.remove(&old);
        }
        let own = kept
            .get_mut(key)
            .ok_or_else(|| refused("it is not counted"))?;
        if own.files + files > 2 * PIECES_MAX {
            return Err(refused("the session has too many files"));
        }
        own.files += files;
        own.bytes += bytes;
        Ok(())
    }
}

/// Makes a folder that only this user can enter.
fn folder(dir: &Path) -> io::Result<()> {
    DirBuilder::new().recursive(true).mode(0o700).create(dir)
}

/// What a folder takes with all that is below it, and how many files and folders that is.
fn weigh(dir: &Path) -> (u64, usize) {
    let (mut bytes, mut files) = (FILE_COST, 1);
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            let (b, f) = weigh(&entry.path());
            (bytes, files) = (bytes + b, files + f);
        } else {
            (bytes, files) = (bytes + meta.len() + FILE_COST, files + 1);
        }
    }
    (bytes, files)
}

/// The sessions that an earlier run left in the cache.
fn kept(root: &Path) -> HashMap<String, Kept> {
    let dirs = |dir: PathBuf| {
        let entries = fs::read_dir(dir).into_iter().flatten().flatten();
        entries.filter(|e| e.file_type().is_ok_and(|kind| kind.is_dir()))
    };
    let sessions = dirs(root.to_owned())
        .flat_map(|host| dirs(host.path()))
        .flat_map(|harness| dirs(harness.path()));
    let sessions = sessions.filter_map(|dir| {
        let path = dir.path();
        let key = path.strip_prefix(root).ok()?.to_str()?.to_owned();
        let used = dir.metadata().ok()?.modified().ok()?;
        let (bytes, files) = weigh(&path);
        Some((key, Kept { bytes, files, used }))
    });
    sessions.collect()
}

/// A sender: a command and its pipes, or the worker's socket. It is read with patience: a
/// read ends when the connection is to stop or says nothing for too long. Dropping it ends
/// the sender.
struct Pipe<S> {
    child: Option<Child>,
    /// Open for as long as the sender shall go on.
    input: Option<File>,
    output: Option<File>,
    stderr: Option<ChildStderr>,
    /// The beginning of what it wrote on standard error.
    said: Vec<u8>,
    heard: Instant,
    stop: S,
    /// It ended because of that.
    stopped: bool,
}

impl<S: Fn() -> bool> Pipe<S> {
    fn start(way: &Way, session: &ObservedSession, stop: S) -> io::Result<Self> {
        let file = |fd: OwnedFd| Some(File::from(fd));
        let (child, input, output, stderr) = match way {
            Way::Command(argv) => {
                let (program, args) = argv.split_first().ok_or_else(|| refused("no command"))?;
                let mut child = Command::new(program)
                    .args(args)
                    .args([&session.harness, &session.session_id])
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .process_group(0)
                    .spawn()?;
                let input = child.stdin.take().and_then(|fd| file(fd.into()));
                let output = child.stdout.take().and_then(|fd| file(fd.into()));
                let stderr = child.stderr.take();
                (Some(child), input, output, stderr)
            }
            Way::Worker(socket) => {
                // With a full queue this fails at once, where the other way would wait.
                let address = SocketAddrUnix::new(socket)?;
                let flags = SocketFlags::NONBLOCK | SocketFlags::CLOEXEC;
                let socket = socket_with(AddressFamily::UNIX, SocketType::STREAM, flags, None)?;
                connect(&socket, &address)?;
                let input = file(socket.try_clone()?);
                (None, input, file(socket), None)
            }
        };
        Ok(Self {
            child,
            input,
            output,
            stderr,
            said: Vec::new(),
            heard: Instant::now(),
            stop,
            stopped: false,
        })
    }

    /// Waits a moment until the sender takes input, or gives output.
    fn wait(&mut self, takes: bool) -> io::Result<bool> {
        if (self.stop)() {
            self.stopped = true;
            return Err(refused("nobody asks any more"));
        }
        let wanted = match takes {
            true => (self.input.as_ref()).map(|fd| PollFd::new(fd, PollFlags::OUT)),
            false => (self.output.as_ref()).map(|fd| PollFd::new(fd, PollFlags::IN)),
        };
        let mut fds = vec![wanted.ok_or_else(|| refused("the connection is closed"))?];
        fds.extend((self.stderr.as_ref()).map(|fd| PollFd::new(fd, PollFlags::IN)));
        let moment = Timespec {
            tv_sec: 0,
            tv_nsec: 250_000_000,
        };
        match poll(&mut fds, Some(&moment)) {
            Ok(_) | Err(rustix::io::Errno::INTR) => {}
            Err(e) => return Err(e.into()),
        }
        let able = !fds[0].revents().is_empty();
        if !able && self.heard.elapsed() > SILENT {
            return Err(refused("nothing came for too long"));
        }
        let speaks = fds.get(1).is_some_and(|fd| !fd.revents().is_empty());
        if speaks && let Some(stderr) = &mut self.stderr {
            let mut bytes = [0; 4096];
            match stderr.read(&mut bytes) {
                Ok(n) if n > 0 => {
                    let room = 512_usize.saturating_sub(self.said.len());
                    self.said.extend_from_slice(&bytes[..n.min(room)]);
                }
                _ => self.stderr = None,
            }
        }
        Ok(able)
    }

    fn send(&mut self, mut bytes: &[u8]) -> io::Result<()> {
        // Of a socket this holds for reading too.
        if let Some(input) = &self.input {
            fcntl_setfl(input, OFlags::NONBLOCK)?;
        }
        while !bytes.is_empty() {
            if self.wait(true)?
                && let Some(input) = &mut self.input
            {
                match input.write(bytes) {
                    Ok(n) => bytes = &bytes[n..],
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                    Err(e) => return Err(e),
                }
            }
        }
        Ok(())
    }
}

impl<S: Fn() -> bool> Read for Pipe<S> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        loop {
            if self.wait(false)?
                && let Some(output) = &mut self.output
            {
                match output.read(buf) {
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                    read => {
                        self.heard = Instant::now();
                        return read;
                    }
                }
            }
        }
    }
}

impl<S> Drop for Pipe<S> {
    fn drop(&mut self) {
        self.input = None;
        self.output = None;
        self.stderr = None;
        let Some(child) = &mut self.child else {
            return;
        };
        let pid = Pid::from_child(child);
        // Not reaped yet, so that its number and that of its group stay its own.
        let ended = || {
            let options = WaitIdOptions::EXITED | WaitIdOptions::NOHANG | WaitIdOptions::NOWAIT;
            !matches!(waitid(WaitId::Pid(pid), options), Ok(None))
        };
        let within = |time: Duration| {
            let since = Instant::now();
            while !ended() {
                if since.elapsed() > time {
                    return false;
                }
                thread::sleep(Duration::from_millis(20));
            }
            true
        };
        if !within(GRACE) {
            let _ = kill_process_group(pid, Signal::TERM);
            within(GRACE);
        }
        // Whatever it left behind in its group goes with it.
        let _ = kill_process_group(pid, Signal::KILL);
        let _ = kill_process(pid, Signal::KILL);
        let _ = child.wait();
    }
}
