//! Codex keeps each thread in a file of its own, in the folder of the day it began, or with
//! the archived ones. A helper is such a thread too, and nothing beside its file says whose.
use std::collections::HashMap;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use serde_json::Value;

use super::super::files::{Meta, Place, denied, part, reopen, said, valid_id};
use super::super::record::key;
use super::last;
use crate::observed::{OBS_TEXT_MAX, ObservedSession, excerpt};
use crate::util::utc;

/// The instructions of the model stand in the first record.
const HEAD_MAX: u64 = 4 << 20;
const NAMES_TAIL: usize = 1 << 20;
const DAY_MS: u64 = 86_400_000;
const LINEAGE_MAX: usize = 32;
const KNOWN_MAX: usize = 4096;
const ENTRIES_MAX: usize = 20_000;

/// The threads below Codex's folder.
pub(in super::super) struct Threads {
    home: PathBuf,
    /// The threads found before. Where one lies is asked again when it is not there.
    known: Mutex<HashMap<String, Found>>,
}

#[derive(Clone)]
struct Found {
    path: PathBuf,
    /// The device and the inode of the file that was read.
    file: (u64, u64),
    /// The first thread of its session, and the one that started it.
    session: Option<String>,
    parent: Option<String>,
    name: Option<String>,
    role: Option<String>,
}

/// The thread of a file `rollout-STAMP-THREAD.jsonl`; one that Codex took back to an
/// earlier state has the id of that after it.
fn thread(name: &str) -> Option<&str> {
    const FORMAT: &[u8] = b"0000-00-00T00-00-00-";
    let rest = name.strip_prefix("rollout-")?.strip_suffix(".jsonl")?;
    let stamp = rest.get(..FORMAT.len())?;
    let fits = (stamp.bytes().zip(FORMAT)).all(|(b, f)| {
        if *f == b'0' {
            b.is_ascii_digit()
        } else {
            b == *f
        }
    });
    let id = rest[FORMAT.len()..].split('_').next()?;
    (fits && valid_id(id)).then_some(id)
}

/// The thread of a file by its path below Codex's folder.
fn layout(path: &str) -> Option<&str> {
    let parts: Vec<&str> = path.split('/').collect();
    let number = |s: &str, len| s.len() == len && s.bytes().all(|b| b.is_ascii_digit());
    match parts[..] {
        ["archived_sessions", name] => thread(name),
        ["sessions", y, m, d, name] if number(y, 4) && number(m, 2) && number(d, 2) => thread(name),
        _ => None,
    }
}

/// When a thread began, by its id.
pub(super) fn began(id: &str) -> Option<u64> {
    let hex: String = id.chars().filter(|c| *c != '-').collect();
    let version = hex.as_bytes().get(12);
    (hex.len() == 32 && version == Some(&b'7')).then(|| u64::from_str_radix(&hex[..12], 16).ok())?
}

/// By what a file is known, whatever its name.
fn same(file: &File) -> io::Result<(u64, u64)> {
    file.metadata().map(|m| (m.dev(), m.ino()))
}

impl Threads {
    pub fn new(home: PathBuf) -> Self {
        Self {
            home,
            known: Mutex::default(),
        }
    }

    /// The file of the session's thread, or of a helper of the session's.
    pub fn open(&self, session: &ObservedSession, agent: Option<&str>) -> io::Result<File> {
        match agent.filter(|id| *id != session.session_id) {
            Some(id) => Ok(self.worker(session, id)?.0),
            None => {
                let place = Place::at(&self.home)?;
                let pinned = match self.reported(&place, session) {
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {
                        self.find(&place, &session.session_id)?.1
                    }
                    pinned => pinned?,
                };
                reopen(&pinned)
            }
        }
    }

    /// The file that Codex named for the session.
    fn reported(&self, place: &Place, session: &ObservedSession) -> io::Result<File> {
        let Some(path) = session.transcript_path.as_deref() else {
            return Err(io::ErrorKind::NotFound.into());
        };
        let relative = (path.strip_prefix(self.home.to_str().ok_or_else(denied)?))
            .and_then(|s| s.strip_prefix('/'))
            .filter(|_| path.len() <= OBS_TEXT_MAX)
            .ok_or_else(denied)?;
        match layout(relative).ok_or_else(denied)? {
            id if id == session.session_id => place.pin(Path::new(relative)),
            // The report was about a helper.
            _ => Err(io::ErrorKind::NotFound.into()),
        }
    }

    /// Finds the file of a thread by its id: the newest, if it was taken back.
    fn find(&self, place: &Place, id: &str) -> io::Result<(PathBuf, File)> {
        if !valid_id(id) {
            return Err(denied());
        }
        let mut dirs = vec![PathBuf::from("archived_sessions")];
        if let Some(at) = began(id) {
            // The folder has the date of the place where Codex ran.
            for at in [at.saturating_sub(DAY_MS), at, at + DAY_MS] {
                let day = utc(at / 1000);
                dirs.push(Path::new("sessions").join(day[..10].replace('-', "/")));
            }
        }
        let mut found: Option<(String, PathBuf)> = None;
        for dir in dirs {
            let Ok(entries) = place.entries(&dir) else {
                continue;
            };
            for entry in entries.flatten().take(ENTRIES_MAX) {
                let Ok(name) = entry.file_name().to_str() else {
                    continue;
                };
                if thread(name) == Some(id) && found.as_ref().is_none_or(|(n, _)| **n < *name) {
                    found = Some((name.to_owned(), dir.join(name)));
                }
            }
        }
        let (_, path) = found.ok_or(io::ErrorKind::NotFound)?;
        let file = place.pin(&path)?;
        Ok((path, file))
    }

    /// The file of a thread, and what its first record says.
    fn look(&self, place: &Place, id: &str) -> io::Result<(File, Found)> {
        let known = || self.known.lock().unwrap_or_else(PoisonError::into_inner);
        let before = known().get(id).cloned();
        if let Some(found) = before
            && let Ok(file) = place.pin(&found.path)
            && same(&file)? == found.file
        {
            return Ok((file, found));
        }
        let (path, file) = self.find(place, id)?;
        let mut head = Vec::new();
        BufReader::new(reopen(&file)?.take(HEAD_MAX)).read_until(b'\n', &mut head)?;
        let row: Value = serde_json::from_slice(&head)?;
        let p = &row["payload"];
        if row["type"] != "session_meta" || p["id"] != id {
            return Err(denied());
        }
        let text = |v: &Value| {
            let text = v.as_str().map(|s| excerpt(s.trim(), 160));
            text.filter(|s| !s.is_empty())
        };
        let spawned = &p["source"]["subagent"]["thread_spawn"];
        let either = |name: &str| text(&p[name]).or_else(|| text(&spawned[name]));
        let found = Found {
            path,
            file: same(&file)?,
            session: key(&p["session_id"]).map(str::to_owned),
            parent: either("parent_thread_id"),
            // Its path ends with the name of its task; its other name says nothing.
            name: (either("agent_path").map(|path| last(&path).to_owned()))
                .or_else(|| either("agent_nickname")),
            role: either("agent_role"),
        };
        let mut known = known();
        if known.len() == KNOWN_MAX {
            known.clear();
        }
        known.insert(id.to_owned(), found.clone());
        Ok((file, found))
    }

    /// The file of a helper, whichever of the session's agents started it.
    pub fn worker(&self, session: &ObservedSession, id: &str) -> io::Result<(File, Meta)> {
        let top = &session.session_id;
        let place = Place::at(&self.home)?;
        let (file, found) = self.look(&place, id)?;
        // Older files do not name the session, only the thread above.
        let mut up = found.clone();
        for _ in 0..LINEAGE_MAX {
            if up.session.as_ref() == Some(top) || up.parent.as_ref() == Some(top) {
                let meta = Meta {
                    name: found.name,
                    agent_type: found.role,
                    parent: found.parent.filter(|p| p != top),
                    ..Meta::default()
                };
                return Ok((reopen(&file)?, meta));
            }
            up = self.look(&place, &up.parent.ok_or_else(denied)?)?.1;
        }
        Err(denied())
    }

    /// The name of a thread: the owner's, or else his first words.
    pub fn title(&self, id: &str) -> Option<(String, bool)> {
        let place = Place::at(&self.home).ok()?;
        let file = reopen(&place.pin(Path::new("session_index.jsonl")).ok()?).ok()?;
        let len = file.metadata().ok()?.len();
        let tail = part(&file, len, NAMES_TAIL, true).ok()?;
        let line = tail.rsplit(|b| *b == b'\n').find_map(|line| {
            let row = serde_json::from_slice::<Value>(line).ok()?;
            (row["id"] == id).then_some(row)
        })?;
        Some((said(&line["thread_name"])?, false))
    }
}
