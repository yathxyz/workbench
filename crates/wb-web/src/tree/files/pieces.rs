//! A session's files as a whole, for reading them from another machine: found by the
//! session's ID alone, and named by their paths below the harness's folder.
use super::super::codex;
use super::*;

/// Directory entries looked at for one session.
const LOOKED_MAX: usize = 1 << 16;
pub(in crate::tree) const PIECES_MAX: usize = 8192;

pub(in crate::tree) struct Pieces {
    /// The session's own transcript first.
    pub paths: Vec<String>,
    /// Whether that is all of them.
    pub all: bool,
}

impl Sources {
    /// A folder that holds one session, laid out as its harness does it.
    pub(in crate::tree) fn only(dir: &Path) -> Self {
        Self {
            claude: dir.to_owned(),
            omp: dir.to_owned(),
            codex: Threads::new(dir.to_owned()),
        }
    }

    /// The session with this ID, with the transcript that is there. An ID must name one.
    pub(in crate::tree) fn find(&self, harness: &str, id: &str) -> io::Result<ObservedSession> {
        let base = self.base(harness)?;
        if !valid_id(id) {
            return Err(denied());
        }
        let place = Place::at(base)?;
        let session = |path: &Path| {
            let mut session = ObservedSession::blank("", harness, id, None, 0);
            session.transcript_path = Some(base.join(path).to_str().ok_or_else(denied)?.to_owned());
            Ok(session)
        };
        if harness == "codex" {
            return session(&self.codex.find(&place, id)?.0);
        }
        let file = format!("{id}.jsonl");
        let mut found = Vec::new();
        let mut left = LOOKED_MAX;
        let mut look = || -> io::Result<()> {
            left = left.checked_sub(1).ok_or_else(denied)?;
            Ok(())
        };
        let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC;
        for entry in Dir::new(openat(&place.0, ".", flags, Mode::empty())?)? {
            look()?;
            let entry = entry?;
            let Ok(name) = entry.file_name().to_str() else {
                continue;
            };
            if harness == "omp" && omp_session(name) == Some(&file) {
                found.push(name.to_owned());
            }
            if matches!(name, "." | "..")
                || !matches!(entry.file_type(), FileType::Directory | FileType::Unknown)
            {
                continue;
            }
            if harness == "claude" {
                found.push(format!("{name}/{file}"));
            } else if let Ok(entries) = place.entries(Path::new(name)) {
                for entry in entries {
                    look()?;
                    let entry = entry?;
                    if let Ok(inner) = entry.file_name().to_str()
                        && omp_session(inner) == Some(&file)
                    {
                        found.push(format!("{name}/{inner}"));
                    }
                }
            }
        }
        found.retain(|path| place.pin(Path::new(path)).is_ok());
        match found.as_slice() {
            [path] => session(Path::new(path)),
            [] => Err(io::ErrorKind::NotFound.into()),
            _ => Err(denied()),
        }
    }

    /// The files of a session that [`find`](Self::find) gave: those the reader reads, that
    /// belong to `owner`, and nothing else that a harness keeps beside them.
    pub(in crate::tree) fn pieces(
        &self,
        session: &ObservedSession,
        owner: u32,
    ) -> io::Result<Pieces> {
        if session.harness == "codex" {
            let (paths, all) = self.codex.all(&session.session_id, owner)?;
            return Ok(Pieces { paths, all });
        }
        let place = self.locate(session)?;
        let main = place.file.to_str().ok_or_else(denied)?;
        if !belongs(main, session) || place.root.pin(place.file)?.metadata()?.uid() != owner {
            return Err(denied());
        }
        let mut pieces = Pieces {
            paths: vec![main.to_owned()],
            all: true,
        };
        let mut dir = place.stem.to_owned();
        if session.harness == "claude" {
            dir.push("subagents");
        }
        let mut left = LOOKED_MAX;
        pieces.all = place.gather(&mut dir, session, owner, &mut left, &mut pieces.paths);
        pieces.paths[1..].sort_unstable();
        Ok(pieces)
    }

    /// Whether this open file is still the one that [`pieces`](Self::pieces) found. Of the
    /// other harnesses the path alone tells whose a file is.
    pub(in crate::tree) fn holds(
        &self,
        session: &ObservedSession,
        path: &str,
        file: &File,
    ) -> bool {
        session.harness != "codex" || self.codex.holds(&session.session_id, path, file)
    }

    /// Opens one file of a session, under the rules of [`pieces`](Self::pieces).
    pub(in crate::tree) fn piece(
        &self,
        session: &ObservedSession,
        path: &str,
        owner: u32,
    ) -> io::Result<File> {
        if !belongs(path, session) {
            return Err(denied());
        }
        let pinned = Place::at(self.base(&session.harness)?)?.pin(Path::new(path))?;
        if pinned.metadata()?.uid() != owner {
            return Err(denied());
        }
        reopen(&pinned)
    }
}

impl Location<'_> {
    /// Adds the files of a session below `dir`, and says whether it saw all of them.
    fn gather(
        &self,
        dir: &mut PathBuf,
        session: &ObservedSession,
        owner: u32,
        left: &mut usize,
        paths: &mut Vec<String>,
    ) -> bool {
        let entries = match self.root.entries(dir) {
            Ok(entries) => entries,
            Err(e) => {
                return matches!(
                    e.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                );
            }
        };
        let mut all = true;
        for entry in entries {
            let Ok(entry) = entry else { return false };
            if *left == 0 || paths.len() == PIECES_MAX {
                return false;
            }
            *left -= 1;
            let Ok(name) = entry.file_name().to_str() else {
                continue;
            };
            if matches!(name, "." | "..") {
                continue;
            }
            let kind = entry.file_type();
            dir.push(name);
            if matches!(kind, FileType::RegularFile | FileType::Unknown)
                && let Some(path) = dir.to_str().filter(|path| belongs(path, session))
                && (self.root.pin(dir).and_then(|f| f.metadata())).is_ok_and(|m| m.uid() == owner)
            {
                paths.push(path.to_owned());
            }
            if matches!(kind, FileType::Directory | FileType::Unknown) && valid_id(name) {
                all &= dir.components().count() >= MAX_DEPTH
                    || self.gather(dir, session, owner, left, paths);
            }
            dir.pop();
        }
        all
    }
}

/// Whether this path, relative to the harness's folder, is a transcript of this session, or
/// what Claude Code writes beside one of a worker. Of Codex it can be any thread: only what
/// is in the file tells whose it is, and the reader asks that.
pub(in crate::tree) fn belongs(path: &str, session: &ObservedSession) -> bool {
    if path.len() > OBS_TEXT_MAX
        || path.split('/').count() > MAX_DEPTH
        || path.contains(char::is_control)
    {
        return false;
    }
    if session.harness == "codex" {
        return codex::layout(path).is_some();
    }
    if let Some((_, agent)) = layout(path, session) {
        // omp's list of what a session changed lies where its workers do.
        return session.harness != "omp" || agent != Some("changes");
    }
    let Some((dir, name)) = path
        .rsplit_once('/')
        .filter(|_| session.harness == "claude")
    else {
        return false;
    };
    let worker = match name.strip_suffix(".meta.json") {
        Some(stem) => format!("{dir}/{stem}.jsonl"),
        None if name == "journal.jsonl" && dir.rsplit('/').nth(1) == Some("workflows") => {
            format!("{dir}/agent-x.jsonl")
        }
        None => return false,
    };
    layout(&worker, session).is_some_and(|(_, agent)| agent.is_some())
}
