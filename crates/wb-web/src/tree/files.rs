//! Local transcript names come from untrusted reports, not from the tree query.

mod pieces;

use std::collections::HashSet;
use std::env;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read};
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::fs::{FileExt, MetadataExt};
use std::path::{Component, Path, PathBuf};

use rustix::fs::{CWD, Dir, FileType, Mode, OFlags, fstat, openat};
use serde_json::Value;

use super::codex::Threads;
use super::index::extent;
use crate::observed::{OBS_TEXT_MAX, ObservedSession, excerpt, valid_session_id};
pub(super) use pieces::{PIECES_MAX, belongs};

const MAX_ENTRIES: usize = 4096;
const MAX_DEPTH: usize = 32;
const MAX_WORKERS: usize = 1024;
const MAX_META: u64 = 64 << 10;
const MAX_JOURNAL: u64 = 16 << 20;
/// Where a transcript says its title: near its end, or in its first record.
const TITLE_TAIL: usize = 256 << 10;
const TITLE_HEAD: usize = 4 << 10;

/// What the files of a worker say of it beside its history. omp writes none.
#[derive(Default)]
pub(super) struct Meta {
    pub name: Option<String>,
    pub agent_type: Option<String>,
    /// The call that started it, and the worker which made that call.
    pub call: Option<String>,
    pub parent: Option<String>,
    /// The workflow run it belongs to.
    pub run: Option<String>,
    pub finished: bool,
    /// When this was written, in milliseconds.
    pub noted: u64,
}

pub(super) struct Sources {
    claude: PathBuf,
    omp: PathBuf,
    codex: Threads,
}

impl Sources {
    pub(super) fn new(home: &Path) -> Self {
        Self {
            claude: home.join(".claude/projects"),
            omp: home.join(".omp/agent/sessions"),
            codex: Threads::new(home.join(".codex")),
        }
    }

    pub(super) fn local() -> Self {
        let mut sources = Self::new(Path::new(&env::var_os("HOME").unwrap_or_default()));
        if let Some(config) = env::var_os("CLAUDE_CONFIG_DIR") {
            sources.claude = Path::new(&config).join("projects");
        }
        if let Some(config) = env::var_os("PI_CODING_AGENT_DIR") {
            sources.omp = Path::new(&config).join("sessions");
        }
        if let Some(home) = env::var_os("CODEX_HOME") {
            sources.codex = Threads::new(home.into());
        }
        sources
    }

    pub(super) fn knows(harness: &str) -> bool {
        matches!(harness, "claude" | "omp" | "codex")
    }

    /// The folder in which a harness keeps its sessions.
    fn base(&self, harness: &str) -> io::Result<&Path> {
        match harness {
            "claude" => Ok(&self.claude),
            "omp" => Ok(&self.omp),
            "codex" => Ok(self.codex.home()),
            _ => Err(denied()),
        }
    }

    fn locate<'a>(&self, session: &'a ObservedSession) -> io::Result<Location<'a>> {
        let base = self.base(&session.harness)?;
        let path = session.transcript_path.as_deref().ok_or_else(denied)?;
        if !base.is_absolute() || path.len() > OBS_TEXT_MAX || !valid_id(&session.session_id) {
            return Err(denied());
        }
        // Split the literal registration, without normalising away any components.
        let relative = path
            .strip_prefix(base.to_str().ok_or_else(denied)?)
            .and_then(|s| s.strip_prefix('/'))
            .ok_or_else(denied)?;
        let (stem, agent) = layout(relative, session).ok_or_else(denied)?;
        Ok(Location {
            root: Place::at(base)?,
            file: Path::new(relative),
            stem: Path::new(stem),
            agent,
        })
    }

    pub(super) fn open(&self, session: &ObservedSession, agent: Option<&str>) -> io::Result<File> {
        if session.harness == "codex" {
            return self.codex.open(session, agent);
        }
        let location = self.locate(session)?;
        let pinned = match (location.agent, agent) {
            (registered, requested) if registered == requested => {
                location.root.pin(location.file)?
            }
            (None, Some(id)) if valid_id(id) => location.child(id, session.harness == "claude")?.1,
            _ => return Err(denied()),
        };
        reopen(&pinned)
    }

    /// The title a session's own transcript gives it, and whether its owner chose it.
    pub(super) fn title(&self, session: &ObservedSession) -> Option<(String, bool)> {
        if session.harness == "codex" {
            return self.codex.title(&session.session_id);
        }
        let file = self.open(session, None).ok()?;
        let len = file.metadata().ok()?.len();
        match session.harness.as_str() {
            // Claude Code repeats its title records as the transcript grows.
            "claude" => claude_title(&part(&file, len, TITLE_TAIL, true).ok()?),
            // omp keeps room for one in the first record.
            _ => omp_title(&part(&file, len, TITLE_HEAD, false).ok()?),
        }
    }

    /// The Claude workers with a transcript, directly under the session or in a workflow
    /// run, and whether that is all of them.
    pub(super) fn workers(
        &self,
        session: &ObservedSession,
        run: Option<&str>,
    ) -> (Vec<String>, bool) {
        let mut ids = Vec::new();
        if session.harness != "claude" || !run.is_none_or(valid_id) {
            return (ids, true);
        }
        let Ok(location) = self.locate(session) else {
            return (ids, true);
        };
        let mut path = location.stem.join("subagents");
        if let Some(run) = run {
            path.push("workflows");
            path.push(run);
        }
        let Ok(entries) = location.root.entries(&path) else {
            return (ids, true);
        };
        for (n, entry) in entries.flatten().enumerate() {
            if n == MAX_ENTRIES {
                return (ids, false);
            }
            let Ok(name) = entry.file_name().to_str() else {
                continue;
            };
            if let Some(id) = claude_agent(name) {
                if ids.len() == MAX_WORKERS {
                    return (ids, false);
                }
                path.push(name);
                if location.root.pin(&path).is_ok() {
                    ids.push(id.to_owned());
                }
                path.pop();
            }
        }
        ids.sort_unstable();
        (ids, true)
    }

    /// A worker's transcript, whichever of the session's agents started it, and its metadata.
    /// Claude Code writes that at the start; the call's own result can be hours away.
    pub(super) fn worker(&self, session: &ObservedSession, id: &str) -> io::Result<(File, Meta)> {
        if session.harness == "codex" {
            return self.codex.worker(session, id);
        }
        let location = self.locate(session)?;
        if !valid_id(id) {
            return Err(denied());
        }
        let (path, pinned) = location.child(id, session.harness == "claude")?;
        let mut meta = Meta::default();
        if let Ok(file) = location.root.pin(&path.with_extension("meta.json"))
            && let Ok(m) = serde_json::from_reader::<_, Value>(reopen(&file)?.take(MAX_META))
        {
            let noted = extent(&file).map_or(0, |(_, at)| at);
            let text = |name: &str| m[name].as_str().map(|s| excerpt(s.trim(), 160));
            meta = Meta {
                name: text("description").filter(|s| !s.is_empty()),
                agent_type: text("agentType"),
                call: text("toolUseId"),
                parent: text("parentAgentId"),
                finished: m["finished"] == true,
                noted,
                run: None,
            };
        }
        let runs = location.stem.join("subagents/workflows");
        meta.run =
            (path.strip_prefix(runs).ok()).and_then(|p| p.parent()?.to_str().map(str::to_owned));
        Ok((reopen(&pinned)?, meta))
    }

    /// The workers of a run which have returned a result, from its journal.
    pub(super) fn returned(&self, session: &ObservedSession, run: &str) -> HashSet<String> {
        let mut ids = HashSet::new();
        let Ok(location) = self.locate(session) else {
            return ids;
        };
        let path = location.stem.join("subagents/workflows").join(run);
        let journal = location
            .root
            .pin(&path.join("journal.jsonl"))
            .and_then(|f| reopen(&f));
        if let Ok(file) = journal {
            for line in BufReader::new(file.take(MAX_JOURNAL)).lines() {
                let Ok(line) = line else { break };
                // The results themselves can be long; most lines need no decoding.
                if line.contains("\"result\"")
                    && let Ok(row) = serde_json::from_str::<Value>(&line)
                    && row["type"] == "result"
                    && let Some(id) = row["agentId"].as_str()
                {
                    ids.insert(id.to_owned());
                }
            }
        }
        ids
    }
}

fn claude_title(tail: &[u8]) -> Option<(String, bool)> {
    let mut found = [None, None, None];
    for line in tail
        .rsplit(|b| *b == b'\n')
        .filter(|l| l.len() <= TITLE_HEAD)
    {
        let kinds = [
            ("custom-title", "customTitle"),
            ("agent-name", "agentName"),
            ("ai-title", "aiTitle"),
        ];
        // Most lines are about something else and need no decoding.
        let start = String::from_utf8_lossy(&line[..line.len().min(64)]);
        if !kinds.iter().any(|(kind, _)| start.contains(kind)) {
            continue;
        }
        let Ok(row) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        for (slot, (kind, field)) in found.iter_mut().zip(kinds) {
            if slot.is_none() && row["type"] == kind {
                *slot = said(&row[field]);
            }
        }
        if found[0].is_some() {
            break;
        }
    }
    let [custom, agent, ai] = found;
    (custom.or(agent).map(|t| (t, true))).or(ai.map(|t| (t, false)))
}

fn omp_title(head: &[u8]) -> Option<(String, bool)> {
    let line = head.split(|b| *b == b'\n').next()?;
    let row: Value = serde_json::from_slice(line).ok()?;
    let title = said(&row["title"]).filter(|_| row["type"] == "title")?;
    Some((title, true))
}

/// A title that says something, on one line.
pub(super) fn said(title: &Value) -> Option<String> {
    let line = title
        .as_str()?
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty());
    line.map(str::to_owned)
}

/// The first or last `max` bytes of a transcript.
pub(super) fn part(file: &File, len: u64, max: usize, last: bool) -> io::Result<Vec<u8>> {
    let mut bytes = vec![0; len.min(max as u64) as usize];
    let start = if last { len - bytes.len() as u64 } else { 0 };
    file.read_exact_at(&mut bytes, start)?;
    Ok(bytes)
}

/// Opens the checked inode, never the (possibly replaced) directory entry.
pub(super) fn reopen(pinned: &File) -> io::Result<File> {
    File::open(format!("/proc/self/fd/{}", pinned.as_raw_fd()))
}

pub(super) fn denied() -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}

// The registry's ID alphabet, but an ID here must also be a safe path component.
pub(super) fn valid_id(id: &str) -> bool {
    valid_session_id(id) && !matches!(id, "." | "..")
}

fn claude_agent(name: &str) -> Option<&str> {
    let id = name.strip_prefix("agent-")?.strip_suffix(".jsonl")?;
    valid_id(id).then_some(id)
}

fn omp_session(name: &str) -> Option<&str> {
    let (stamp, rest) = name.split_once('_')?;
    const FORMAT: &[u8] = b"0000-00-00T00-00-00-000Z";
    (stamp.len() == FORMAT.len()
        && stamp.bytes().zip(FORMAT).all(|(byte, &expected)| {
            if expected == b'0' {
                byte.is_ascii_digit()
            } else {
                byte == expected
            }
        }))
    .then_some(rest)
}

/// The session's artifact directory and the native ID if the report named a child file.
fn layout<'a>(path: &'a str, session: &ObservedSession) -> Option<(&'a str, Option<&'a str>)> {
    let bucket = path
        .split_once('/')
        .and_then(|(name, rest)| (!matches!(name, "" | "." | "..")).then_some(rest));
    let claude = session.harness == "claude";
    let name = if claude {
        bucket?
    } else {
        omp_session(path).or_else(|| omp_session(bucket?))?
    };
    let tail = name.strip_prefix(&session.session_id)?;
    let stem = path.strip_suffix(tail)?;
    if tail == ".jsonl" {
        return Some((stem, None));
    }
    let id = if claude {
        let file = tail.strip_prefix("/subagents/")?;
        let file = if let Some(workflow) = file.strip_prefix("workflows/") {
            let (run, file) = workflow.split_once('/')?;
            valid_id(run).then_some(file)?
        } else {
            file
        };
        claude_agent(file)?
    } else {
        let lineage = tail.strip_prefix('/')?.strip_suffix(".jsonl")?;
        if !lineage.split('/').all(valid_id) {
            return None;
        }
        lineage.rsplit('/').next()?
    };
    Some((stem, Some(id)))
}

/// A folder of transcripts, held open.
pub(super) struct Place(OwnedFd);

struct Location<'a> {
    root: Place,
    file: &'a Path,
    stem: &'a Path,
    agent: Option<&'a str>,
}

// O_NOFOLLOW applies only to the last component. Pin each directory before
// looking inside it so swapping an intermediate component cannot redirect us.
fn walk(root: &OwnedFd, path: &Path, flags: OFlags) -> io::Result<OwnedFd> {
    let mut dir = None;
    let mut parts = path.components().peekable();
    while let Some(part) = parts.next() {
        let Component::Normal(name) = part else {
            return Err(denied());
        };
        let how = if parts.peek().is_none() {
            flags
        } else {
            OFlags::PATH | OFlags::DIRECTORY
        };
        dir = Some(openat(
            dir.as_ref().unwrap_or(root),
            name,
            how | OFlags::CLOEXEC | OFlags::NOFOLLOW,
            Mode::empty(),
        )?);
    }
    dir.ok_or_else(denied)
}

impl From<Place> for OwnedFd {
    fn from(place: Place) -> Self {
        place.0
    }
}

impl Place {
    pub fn at(base: &Path) -> io::Result<Self> {
        let slash = openat(
            CWD,
            "/",
            OFlags::PATH | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
        )?;
        let root = walk(
            &slash,
            base.strip_prefix("/").map_err(|_| denied())?,
            OFlags::PATH | OFlags::DIRECTORY,
        )?;
        Ok(Self(root))
    }

    fn resolve(&self, path: &Path, flags: OFlags) -> io::Result<OwnedFd> {
        let fd = walk(&self.0, path, flags)?;
        if fstat(&fd)?.st_dev != fstat(&self.0)?.st_dev {
            return Err(denied());
        }
        Ok(fd)
    }

    pub fn entries(&self, path: &Path) -> io::Result<Dir> {
        Ok(Dir::new(
            self.resolve(path, OFlags::RDONLY | OFlags::DIRECTORY)?,
        )?)
    }

    pub fn pin(&self, path: &Path) -> io::Result<File> {
        // O_PATH doesn't open a device or wait on a FIFO, even during a rename race.
        let file = File::from(self.resolve(path, OFlags::PATH)?);
        let meta = file.metadata()?;
        if !meta.is_file() || meta.nlink() != 1 {
            return Err(denied());
        }
        Ok(file)
    }
}

impl Location<'_> {
    fn candidate(&self, dir: &Path, name: &str) -> io::Result<Option<(PathBuf, File)>> {
        let path = dir.join(name);
        match self.root.pin(&path) {
            Ok(file) => Ok(Some((path, file))),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    fn child(&self, id: &str, claude: bool) -> io::Result<(PathBuf, File)> {
        let mut dir = self.stem.to_owned();
        let name = if claude {
            dir.push("subagents");
            format!("agent-{id}.jsonl")
        } else {
            format!("{id}.jsonl")
        };
        // That is a session of its own, whose folder this session's stands for.
        if !claude && omp_session(&name).is_some() {
            return Err(io::ErrorKind::NotFound.into());
        }
        let mut found = self.candidate(&dir, &name)?;
        if claude {
            dir.push("workflows");
        }
        let mut left = MAX_ENTRIES;
        let recurse = (!claude).then_some(MAX_DEPTH);
        self.search(&mut dir, &name, recurse, &mut left, &mut found)?;
        found.ok_or_else(|| io::ErrorKind::NotFound.into())
    }

    // Only descend into this session's run/agent directories. A bare ID must
    // identify one file; an incomplete search must not pick an arbitrary match.
    fn search(
        &self,
        dir: &mut PathBuf,
        name: &str,
        recurse: Option<usize>,
        left: &mut usize,
        found: &mut Option<(PathBuf, File)>,
    ) -> io::Result<()> {
        let entries = match self.root.entries(dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        };
        for entry in entries {
            *left = left.checked_sub(1).ok_or_else(denied)?;
            let entry = entry?;
            let Ok(part) = entry.file_name().to_str() else {
                continue;
            };
            if !matches!(entry.file_type(), FileType::Directory | FileType::Unknown)
                || !valid_id(part)
            {
                continue;
            }
            dir.push(part);
            if entry.file_type() == FileType::Unknown
                && self
                    .root
                    .resolve(dir, OFlags::PATH | OFlags::DIRECTORY)
                    .is_err()
            {
                dir.pop();
                continue;
            }
            if let Some(file) = self.candidate(dir, name)?
                && found.replace(file).is_some()
            {
                return Err(denied());
            }
            if let Some(depth) = recurse {
                let next = depth.checked_sub(1).ok_or_else(denied)?;
                self.search(dir, name, Some(next), left, found)?;
            }
            dir.pop();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::symlink;

    use serde_json::json;
    use tempfile::tempdir;

    use super::*;
    use crate::observed::Registry;

    fn session(home: &Path, harness: &str, path: &Path) -> ObservedSession {
        let registry = Registry::load(home, "here", home, 0, Default::default());
        let event = json!({
            "harness": harness,
            "payload": {"hook_event_name": "SessionStart", "kind": "start",
                        "session_id": "s_1", "transcript_path": path}
        });
        registry.ingest("here", event, 0).unwrap();
        registry.list().pop().unwrap()
    }

    fn put(path: &Path, body: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, body).unwrap();
    }

    #[test]
    fn claude_root_subagent_and_workflow() {
        let home = tempdir().unwrap();
        let sources = Sources::new(home.path());
        let root = sources.claude.join("-work/s_1.jsonl");
        let sub = sources.claude.join("-work/s_1/subagents");
        let run = sub.join("workflows/r1");
        put(&root, "root");
        put(&sub.join("agent-a.jsonl"), "a");
        put(&run.join("agent-b.jsonl"), "b");
        put(&run.join("agent-c.jsonl"), "c");
        put(&run.join("agent-?.jsonl"), "bad id");
        put(&sub.join("workflows/r2/agent-d.jsonl"), "d");
        let mut s = session(home.path(), "claude", &root);
        assert_eq!(sources.workers(&s, Some("r1")).0, ["b", "c"]);
        assert!(sources.workers(&s, Some("../r1")).0.is_empty());
        assert_eq!(
            io::read_to_string(sources.open(&s, None).unwrap()).unwrap(),
            "root"
        );
        for id in ["a", "b", "c"] {
            let file = sources.open(&s, Some(id)).unwrap();
            assert_eq!(io::read_to_string(file).unwrap(), id);
        }
        put(&sub.join("workflows/r2/agent-c.jsonl"), "different");
        assert!(sources.open(&s, Some("c")).is_err());
        s.transcript_path = Some(run.join("agent-c.jsonl").display().to_string());
        let file = sources.open(&s, Some("c")).unwrap();
        assert_eq!(io::read_to_string(file).unwrap(), "c");
        assert!(sources.open(&s, Some("b")).is_err());
        assert!(sources.open(&s, None).is_err());
    }

    #[test]
    fn a_listing_says_when_it_is_cut() {
        let home = tempdir().unwrap();
        let sources = Sources::new(home.path());
        let root = sources.claude.join("bucket/s_1.jsonl");
        let sub = root.with_extension("").join("subagents");
        for n in 0..=MAX_WORKERS {
            put(&sub.join(format!("agent-{n}.jsonl")), "");
        }
        let s = session(home.path(), "claude", &root);
        let (ids, all) = sources.workers(&s, None);
        assert_eq!((ids.len(), all), (MAX_WORKERS, false));
        fs::remove_file(sub.join("agent-0.jsonl")).unwrap();
        assert!(sources.workers(&s, None).1);
    }

    #[test]
    fn only_exact_registered_layout_and_session() {
        let home = tempdir().unwrap();
        let sources = Sources::new(home.path());
        let root = sources.claude.join("bucket/s_1.jsonl");
        put(&root, "root");
        for wrong in [
            home.path().join("bucket/s_1.jsonl"),
            sources.claude.join("bucket/other.jsonl"),
            sources.claude.join("bucket/inner/s_1.jsonl"),
            sources.claude.join("bucket/../bucket/s_1.jsonl"),
        ] {
            put(&wrong, "wrong");
            let s = session(home.path(), "claude", &wrong);
            assert!(sources.open(&s, None).is_err());
        }
        let s = session(home.path(), "claude", &root);
        put(
            &sources.claude.join("bucket/s_1/subagents/agent-x/y.jsonl"),
            "wrong",
        );
        assert!(sources.open(&s, Some("x/y")).is_err());
        assert!(
            sources
                .open(&session(home.path(), "omp", &root), None)
                .is_err()
        );
    }

    #[test]
    fn no_links_or_special_files_even_in_workflows() {
        let home = tempdir().unwrap();
        let sources = Sources::new(home.path());
        let outside = home.path().join("outside/s_1.jsonl");
        put(&outside, "outside");
        let root = sources.claude.join("bucket/s_1.jsonl");
        let run = sources.claude.join("bucket/s_1/subagents/workflows/r1");
        fs::create_dir_all(&run).unwrap();
        let s = session(home.path(), "claude", &root);
        symlink(&outside, &root).unwrap();
        assert!(sources.open(&s, None).is_err());
        fs::remove_file(&root).unwrap();
        put(&root, "root");
        symlink(outside.parent().unwrap(), sources.claude.join("alias")).unwrap();
        let alias = sources.claude.join("alias/s_1.jsonl");
        let linked = session(home.path(), "claude", &alias);
        assert!(sources.open(&linked, None).is_err());
        symlink(&outside, run.join("agent-link.jsonl")).unwrap();
        fs::hard_link(&outside, run.join("agent-hard.jsonl")).unwrap();
        rustix::fs::mkfifoat(CWD, run.join("agent-fifo.jsonl"), Mode::RUSR).unwrap();
        assert!(sources.workers(&s, Some("r1")).0.is_empty());
        let sub = root.with_extension("").join("subagents");
        put(&home.path().join("meta"), r#"{"toolUseId":"t"}"#);
        symlink(home.path().join("meta"), sub.join("agent-x.meta.json")).unwrap();
        put(&sub.join("agent-x.jsonl"), "x");
        assert!(sources.worker(&s, "x").unwrap().1.call.is_none());
        for id in ["link", "hard", "fifo"] {
            assert!(sources.open(&s, Some(id)).is_err());
        }
    }

    #[test]
    fn omp_uses_the_timestamped_session_and_recursive_artifacts() {
        let home = tempdir().unwrap();
        let sources = Sources::new(home.path());
        let stem = sources.omp.join("-work/2026-03-21T12-30-10-123Z_s_1");
        let root = stem.with_extension("jsonl");
        let child = stem.join("Scout/Deep.jsonl");
        put(&root, "root");
        put(&stem.join("Scout.jsonl"), "scout");
        put(&child, "deep");
        let mut s = session(home.path(), "omp", &root);
        let file = sources.open(&s, None).unwrap();
        assert_eq!(io::read_to_string(file).unwrap(), "root");
        let file = sources.open(&s, Some("Deep")).unwrap();
        assert_eq!(io::read_to_string(file).unwrap(), "deep");
        put(&stem.join("Deep.jsonl"), "other");
        assert!(sources.open(&s, Some("Deep")).is_err());
        s.transcript_path = Some(child.display().to_string());
        let file = sources.open(&s, Some("Deep")).unwrap();
        assert_eq!(io::read_to_string(file).unwrap(), "deep");
        s.session_id = "1".into();
        assert!(sources.open(&s, Some("Deep")).is_err());
    }
}
