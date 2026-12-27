//! `wb-web send HARNESS SESSION`: sends the files of one session on standard output, then
//! what is added to them, for a Workbench on another machine ([`super::afar`]).
//!
//! It reads one line, what the other side has already, and then only waits for its
//! standard input to close. No path comes from there: the session's ID alone finds the
//! files, below the harness's own folder.
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, BufRead, Read, Write};
use std::os::fd::AsFd;
use std::os::unix::fs::{FileExt, MetadataExt};
use std::process::ExitCode;
use std::time::{Duration, Instant};
use std::{env, process, thread};

use rustix::process::geteuid;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::files::Sources;
use super::index::extent;
use crate::observed::ObservedSession;

/// The most bytes of a file in one frame.
pub(super) const PART_MAX: usize = 1 << 20;
/// The longest line before a frame's bytes.
pub(super) const LINE_MAX: u64 = 16 << 10;
/// The longest line of what the other side has.
pub(super) const HAVE_MAX: u64 = 8 << 20;
/// Something is sent at least this often, so that both sides notice a dead connection.
pub(super) const ALIVE_EVERY: Duration = Duration::from_secs(10);
const LOOK_EVERY: Duration = Duration::from_secs(1);
/// What is compared of a file that was sent: its start, where omp keeps the title, and
/// its end.
const START: u64 = 4 << 10;
const END: u64 = 64 << 10;

/// One line of JSON; the bytes of a [`Part`] follow it.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Frame {
    Part(Part),
    /// This file of the session is there no more.
    Gone(String),
    /// Everything that was there has been sent.
    Ready,
    Alive,
    /// There is no such session, or its files are not to be read.
    Missing,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Part {
    /// Relative to the harness's folder.
    pub path: String,
    pub offset: u64,
    pub length: usize,
    /// When the file was last written, in milliseconds.
    pub modified: u64,
    /// The file starts again, with nothing of what was sent before.
    pub anew: bool,
}

/// What is known of a file on the other side.
#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct Seen {
    length: u64,
    modified: u64,
    start: String,
    end: String,
    #[serde(skip)]
    inode: Option<(u64, u64)>,
}

impl Seen {
    /// The first `length` bytes of a file.
    fn of(file: &File, length: u64) -> io::Result<Self> {
        let hash = |from: u64, to: u64| -> io::Result<String> {
            let mut bytes = vec![0; (to - from) as usize];
            file.read_exact_at(&mut bytes, from)?;
            let digest = Sha256::digest(&bytes);
            Ok(digest.iter().map(|b| format!("{b:02x}")).collect())
        };
        let start = length.min(START);
        Ok(Self {
            length,
            start: hash(0, start)?,
            end: hash(start.max(length.saturating_sub(END)), length)?,
            ..Self::default()
        })
    }

    pub fn now(file: &File) -> io::Result<Self> {
        let (length, modified) = extent(file)?;
        let meta = file.metadata()?;
        Ok(Self {
            modified,
            inode: Some((meta.dev(), meta.ino())),
            ..Self::of(file, length)?
        })
    }

    /// Whether `now` only adds to this, and whether its start is another one all the same.
    /// omp writes a new title over the old one there.
    fn grew(&self, file: &File, now: &Self, titled: bool) -> io::Result<Option<bool>> {
        if now.length < self.length || self.inode.is_some() && now.inode != self.inode {
            return Ok(None);
        }
        let there = Self::of(file, self.length)?;
        let start = there.start != self.start;
        // Written, but not at an end: something between them changed.
        let within =
            now.length == self.length && now.modified != self.modified && now.length > START + END;
        let other = there.end != self.end || (start || within) && !titled;
        Ok((!other).then_some(start))
    }
}

struct Sender<'a, W> {
    sources: &'a Sources,
    session: ObservedSession,
    owner: u32,
    seen: HashMap<String, Seen>,
    out: W,
    said: Instant,
}

impl<W: Write> Sender<'_, W> {
    fn say(&mut self, frame: &Frame, bytes: &[u8]) -> io::Result<()> {
        let mut line = serde_json::to_vec(frame)?;
        line.push(b'\n');
        line.extend_from_slice(bytes);
        self.said = Instant::now();
        self.out.write_all(&line)
    }

    /// Sends what is new. Returns false when the session cannot be read any more; an error
    /// is one of the output.
    fn look(&mut self) -> io::Result<bool> {
        let Ok(pieces) = self.sources.pieces(&self.session, self.owner) else {
            self.say(&Frame::Missing, &[])?;
            return Ok(false);
        };
        for path in &pieces.paths {
            self.send(path)?;
        }
        if pieces.all {
            let there: HashSet<&String> = pieces.paths.iter().collect();
            let gone: Vec<String> = (self.seen.keys())
                .filter(|path| !there.contains(path))
                .cloned()
                .collect();
            for path in gone {
                self.seen.remove(&path);
                self.say(&Frame::Gone(path), &[])?;
            }
        }
        Ok(true)
    }

    fn part(
        &mut self,
        path: &str,
        offset: u64,
        bytes: &[u8],
        modified: u64,
        anew: bool,
    ) -> io::Result<()> {
        let part = Part {
            path: path.to_owned(),
            offset,
            length: bytes.len(),
            modified,
            anew,
        };
        self.say(&Frame::Part(part), bytes)
    }

    fn send(&mut self, path: &str) -> io::Result<()> {
        // A file that cannot be read now is looked at again the next time.
        let Ok(file) = self.sources.piece(&self.session, path, self.owner) else {
            return Ok(());
        };
        let before = self.seen.get(path);
        if let Some(before) = before
            && let (Ok((length, modified)), Ok(meta)) = (extent(&file), file.metadata())
            && (length, modified) == (before.length, before.modified)
            && before.inode == Some((meta.dev(), meta.ino()))
        {
            return Ok(());
        }
        if !self.sources.holds(&self.session, path, &file) {
            return Ok(());
        }
        // Taken before the bytes are read: what changes meanwhile differs the next time.
        let Ok(now) = Seen::now(&file) else {
            return Ok(());
        };
        let (length, modified) = (now.length, now.modified);
        let titled = self.session.harness == "omp";
        let grew = match before.map(|before| (before, before.grew(&file, &now, titled))) {
            Some((before, Ok(Some(start)))) => Some((before, start)),
            Some((_, Err(_))) => return Ok(()),
            _ => None,
        };
        let mut at = grew.map_or(0, |(before, _)| before.length);
        let start = grew.is_some_and(|(_, start)| start);
        let same = grew.is_some_and(|(before, _)| before.modified == modified) && at == length;
        let mut anew = grew.is_none();
        let mut bytes = Vec::new();
        if start {
            bytes.resize(at.min(START) as usize, 0);
            if file.read_exact_at(&mut bytes, 0).is_err() {
                return Ok(());
            }
            self.part(path, 0, &bytes, modified, false)?;
        }
        while anew || at < length || !same {
            bytes.resize((length - at).min(PART_MAX as u64) as usize, 0);
            if file.read_exact_at(&mut bytes, at).is_err() {
                // It got shorter, or cannot be read. The next look sends the rest.
                return Ok(());
            }
            self.part(path, at, &bytes, modified, anew)?;
            anew = false;
            at += bytes.len() as u64;
            if at == length {
                break;
            }
        }
        self.seen.insert(path.to_owned(), now);
        Ok(())
    }
}

fn run(sources: &Sources, harness: &str, id: &str) -> io::Result<()> {
    let mut line = Vec::new();
    io::stdin()
        .lock()
        .take(HAVE_MAX)
        .read_until(b'\n', &mut line)?;
    if !line.ends_with(b"\n") {
        return Err(io::Error::other("no line that says what is there already"));
    }
    let seen = serde_json::from_slice(&line)?;
    // Also when the output is stuck, the end of the input ends all.
    thread::spawn(|| {
        let _ = io::copy(&mut io::stdin(), &mut io::sink());
        process::exit(0);
    });
    let mut out = File::from(io::stdout().as_fd().try_clone_to_owned()?);
    let Ok(session) = sources.find(harness, id) else {
        out.write_all(&serde_json::to_vec(&Frame::Missing)?)?;
        return out.write_all(b"\n");
    };
    let mut sender = Sender {
        sources,
        session,
        owner: geteuid().as_raw(),
        seen,
        out,
        said: Instant::now(),
    };
    let mut ready = false;
    while sender.look()? {
        if !ready {
            sender.say(&Frame::Ready, &[])?;
            ready = true;
        } else if sender.said.elapsed() >= ALIVE_EVERY {
            sender.say(&Frame::Alive, &[])?;
        }
        thread::sleep(LOOK_EVERY);
    }
    Ok(())
}

/// Runs the sender if that is what the program was started for.
pub(crate) fn command() -> Option<ExitCode> {
    let mut args = env::args_os().skip(1);
    if args.next()? != "send" {
        return None;
    }
    let (Some(harness), Some(id), None) = (args.next(), args.next(), args.next()) else {
        eprintln!("usage: wb-web send HARNESS SESSION");
        return Some(ExitCode::from(2));
    };
    let sent = match (harness.to_str(), id.to_str()) {
        (Some(harness), Some(id)) if !id.starts_with('-') => run(&Sources::local(), harness, id),
        _ => Err(io::ErrorKind::InvalidInput.into()),
    };
    Some(match sent {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("wb-web send: {e}");
            ExitCode::FAILURE
        }
    })
}
