use std::fs::hard_link;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::os::unix::net::{UnixListener, UnixStream};

use rustix::net::listen;
use tempfile::TempDir;

use super::*;

const MAIN: &str = "-project/test.jsonl";
const KEY: &str = "box/claude/test";

fn session(id: &str) -> ObservedSession {
    ObservedSession::blank("box", "claude", id, None, 0)
}

fn part(path: &str, offset: u64, text: &str, anew: bool) -> Vec<u8> {
    let part = Part {
        path: path.to_owned(),
        offset,
        length: text.len(),
        modified: 1_700_000_000_123,
        anew,
    };
    let mut frame = line(&Frame::Part(part));
    frame.extend_from_slice(text.as_bytes());
    frame
}

fn line(frame: &Frame) -> Vec<u8> {
    let mut line = serde_json::to_vec(frame).unwrap();
    line.push(b'\n');
    line
}

/// A cache without connections.
struct Cache {
    dir: TempDir,
    afar: Afar,
}

impl Cache {
    fn new(limit: u64) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let commands = BTreeMap::from([("box".to_owned(), Way::Command(vec!["false".to_owned()]))]);
        let afar = Afar::with(dir.path(), commands, limit, IDLE, RETRY);
        Self { dir, afar }
    }

    fn path(&self, id: &str, path: &str) -> PathBuf {
        self.dir.path().join("afar/box/claude").join(id).join(path)
    }

    /// Takes a stream until its end or its refusal.
    fn take(&self, id: &str, stream: &[u8]) -> Result<(), String> {
        let shared = &self.afar.shared;
        let (key, session) = (format!("box/claude/{id}"), session(id));
        let dir = shared.root.join(&key);
        let (top, _) = (shared.open(&key, &dir, &session)).map_err(|e| e.to_string())?;
        let lock = RwLock::new(());
        match shared.receive(&key, &session, &top, &mut &stream[..], &lock) {
            Ok(never) => match never {},
            Err(Failure(Trouble::Unreachable, _)) => Ok(()),
            Err(Failure(Trouble::Unreadable, why)) => Err(why),
        }
    }

    fn files(&self) -> Vec<String> {
        fn below(dir: &Path, all: &mut Vec<PathBuf>) {
            for entry in fs::read_dir(dir).unwrap().flatten() {
                match entry.file_type().unwrap().is_dir() {
                    true => below(&entry.path(), all),
                    false => all.push(entry.path()),
                }
            }
        }
        let mut all = Vec::new();
        below(self.dir.path(), &mut all);
        let root = self.dir.path().join("afar/box/claude");
        let name = |path: &PathBuf| path.strip_prefix(&root).unwrap().display().to_string();
        let mut names: Vec<String> = all.iter().map(name).collect();
        names.sort();
        names
    }
}

#[test]
fn what_comes_is_kept_as_it_was_there() {
    let cache = Cache::new(LIMIT);
    let agent = "-project/test/subagents/agent-a.jsonl";
    let mut stream = part(MAIN, 0, "one\n", true);
    stream.extend(part(agent, 0, "x", true));
    stream.extend(part(MAIN, 4, "two\n", false));
    // The connection breaks within the last part.
    let broken = part(MAIN, 8, "three\n", false);
    stream.extend(&broken[..broken.len() - 2]);
    cache.take("test", &stream).unwrap();
    let main = cache.path("test", MAIN);
    assert_eq!(fs::read_to_string(&main).unwrap(), "one\ntwo\n");
    let meta = fs::metadata(&main).unwrap();
    assert_eq!(meta.permissions().mode() & 0o777, 0o600);
    let modified = meta.modified().unwrap();
    let modified = modified.duration_since(SystemTime::UNIX_EPOCH).unwrap();
    assert_eq!(modified.as_millis(), 1_700_000_000_123);
    for dir in ["", "-project", "-project/test/subagents"] {
        let mode = fs::metadata(cache.path("test", dir)).unwrap();
        assert_eq!(mode.permissions().mode() & 0o777, 0o700, "{dir}");
    }
    assert_eq!(
        cache.files(),
        [format!("test/{MAIN}"), format!("test/{agent}")]
    );

    // The next connection goes on from there.
    let shared = &cache.afar.shared;
    let (_, have) = (shared.open(KEY, &shared.root.join(KEY), &session("test"))).unwrap();
    let have: BTreeMap<String, Seen> = serde_json::from_slice(&have).unwrap();
    assert!(have.keys().eq([MAIN, agent]));
    let mut stream = part(MAIN, 0, "ONE", false);
    stream.extend(part(MAIN, 8, "three\n", false));
    stream.extend(line(&Frame::Gone(agent.into())));
    stream.extend(line(&Frame::Gone(
        "-project/test/subagents/workflows/r/agent-b.jsonl".into(),
    )));
    cache.take("test", &stream).unwrap();
    assert_eq!(fs::read_to_string(&main).unwrap(), "ONE\ntwo\nthree\n");
    assert_eq!(cache.files(), [format!("test/{MAIN}")]);
    cache.take("test", &part(MAIN, 0, "new\n", true)).unwrap();
    assert_eq!(fs::read_to_string(&main).unwrap(), "new\n");
}

#[test]
fn a_path_outside_the_session_ends_the_connection() {
    let cache = Cache::new(LIMIT);
    let deep = format!("-project/{}test.jsonl", "a/".repeat(40));
    let long = format!("{}/test.jsonl", "p".repeat(3000));
    for path in [
        "",
        "test.jsonl",
        "/etc/passwd",
        "../test.jsonl",
        "../other/-project/test.jsonl",
        "-project/../test.jsonl",
        "-project/other.jsonl",
        "-project/test2.jsonl",
        "-project/test",
        "-project/test.jsonl/",
        "-project//test.jsonl",
        "-project/./test.jsonl",
        "/-project/test.jsonl",
        "./test.jsonl",
        "-project/test.jsonl\0",
        "-pro\nject/test.jsonl",
        "-project/test/x.jsonl",
        "-project/test/subagents/agent-../../../../x.jsonl",
        "-project/test/subagents/../agent-a.jsonl",
        "-project/test/subagents/agent-a.txt",
        "-project/test/subagents/workflows/../agent-a.jsonl",
        "-project/test/subagents/workflows/../journal.jsonl",
        "-project/test/subagents/workflows/a/b/agent-a.jsonl",
        "-project/other/subagents/agent-a.jsonl",
        &deep,
        &long,
    ] {
        let refused = cache.take("test", &part(path, 0, "x", true));
        assert!(refused.is_err(), "{path:?}");
        let refused = cache.take("test", &line(&Frame::Gone(path.into())));
        assert!(refused.is_err(), "gone {path:?}");
    }
    assert!(cache.files().is_empty());
}

#[test]
fn only_threads_come_from_codex() {
    let session = ObservedSession::blank("box", "codex", "test", None, 0);
    let name = "rollout-2026-12-27T16-20-02-test.jsonl";
    assert!(belongs(&format!("sessions/2026/12/27/{name}"), &session));
    assert!(belongs(&format!("archived_sessions/{name}"), &session));
    for path in [
        "auth.json",
        "sessions/2026/12/27/auth.json",
        &format!("sessions/{name}"),
        &format!("sessions/2026/12/../{name}"),
        &format!("../sessions/2026/12/27/{name}"),
        &format!("archived_sessions/x/{name}"),
        "sessions/2026/12/27/rollout-2026-12-27T16-20-02-...jsonl",
        "sessions/2026/12/27/rollout-2026-12-27T16-20-02-a/b.jsonl",
    ] {
        assert!(!belongs(path, &session), "{path}");
    }
}

#[test]
fn a_link_in_the_cache_is_not_written_through() {
    let agent = "-project/test/subagents/agent-a.jsonl";
    let mut good = part(MAIN, 0, "one\n", true);
    good.extend(part(agent, 0, "x", true));
    let outside = tempfile::tempdir().unwrap();
    let there = outside.path().join("there");
    for (place, path) in [
        ("-project/test/subagents", agent),
        ("-project/test", agent),
        (agent, agent),
    ] {
        for anew in [false, true] {
            let cache = Cache::new(LIMIT);
            cache.take("test", &good).unwrap();
            // The link comes after the connection began.
            let shared = &cache.afar.shared;
            let session = session("test");
            let (top, _) = shared.open(KEY, &shared.root.join(KEY), &session).unwrap();
            fs::rename(cache.path("test", place), &there).unwrap();
            symlink(&there, cache.path("test", place)).unwrap();
            let stream = part(path, 0, "evil", anew);
            let end = shared.receive(KEY, &session, &top, &mut &stream[..], &RwLock::new(()));
            let refused = matches!(end, Err(Failure(Trouble::Unreadable, _)));
            // A file that starts anew takes the place of the link itself.
            assert_eq!(refused, !(anew && place == path), "{place} {anew}");
            let file = format!("{}{}", there.display(), &path[place.len()..]);
            assert_eq!(fs::read_to_string(file).unwrap(), "x", "{place} {anew}");
            match there.is_dir() {
                true => fs::remove_dir_all(&there).unwrap(),
                false => fs::remove_file(&there).unwrap(),
            }
        }
    }
    let cache = Cache::new(LIMIT);
    cache.take("test", &good).unwrap();
    let shared = &cache.afar.shared;
    let (top, _) = (shared.open(KEY, &shared.root.join(KEY), &session("test"))).unwrap();
    hard_link(cache.path("test", MAIN), &there).unwrap();
    let put = |anew| {
        let stream = part(MAIN, 0, "evil", anew);
        let lock = RwLock::new(());
        let end = shared.receive(KEY, &session("test"), &top, &mut &stream[..], &lock);
        matches!(end, Err(Failure(Trouble::Unreadable, _)))
    };
    assert!(put(false));
    assert!(!put(true));
    assert_eq!(fs::read_to_string(&there).unwrap(), "one\n");
}

#[test]
fn what_is_no_frame_or_too_large_ends_the_connection() {
    let much = Part {
        path: MAIN.into(),
        offset: 0,
        length: PART_MAX + 1,
        modified: 0,
        anew: true,
    };
    let late = Part {
        path: MAIN.into(),
        offset: 0,
        length: 0,
        modified: u64::MAX,
        anew: true,
    };
    for stream in [
        b"Welcome to box!\n".to_vec(),
        b"{}\n".to_vec(),
        b"\n".to_vec(),
        vec![b'x'; 1 << 20],
        line(&Frame::Missing),
        line(&Frame::Part(much)),
        part(MAIN, 1, "x", true),
        part(MAIN, 0, "x", false),
        part(MAIN, u64::MAX, "x", true),
    ] {
        let refused = Cache::new(LIMIT).take("test", &stream);
        assert!(
            refused.is_err(),
            "{:?}",
            String::from_utf8_lossy(&stream[..stream.len().min(80)])
        );
    }
    let cache = Cache::new(LIMIT);
    // Whatever becomes of an odd time, nothing breaks.
    let _ = cache.take("test", &line(&Frame::Part(late)));
    // What is refused is not in the log, and takes nothing away.
    let secret = cache.take("test", b"\"a secret\"\n").unwrap_err();
    assert!(!secret.contains("secret"), "{secret}");
    let mut hole = part(MAIN, 0, "one\n", true);
    hole.extend(part(MAIN, 5, "x", false));
    assert!(cache.take("test", &hole).is_err());
    assert!(cache.take("test", &part(MAIN, 1, "x", true)).is_err());
    assert_eq!(
        fs::read_to_string(cache.path("test", MAIN)).unwrap(),
        "one\n"
    );
}

#[test]
fn a_session_has_no_endless_files_or_folders() {
    let cache = Cache::new(LIMIT);
    let mut stream = part(MAIN, 0, "", true);
    for n in 0..2 * PIECES_MAX {
        let path = format!("-project/test/subagents/agent-{n}.jsonl");
        stream.extend(part(&path, 0, "", true));
    }
    let why = cache.take("test", &stream).unwrap_err();
    assert!(why.contains("too many files"), "{why}");
    assert!(cache.files().len() < 2 * PIECES_MAX);

    // Folders stay when their file goes.
    let mut stream = part(MAIN, 0, "", true);
    for n in 0..2 * PIECES_MAX {
        let path = format!("-project/test/subagents/workflows/{n}/agent-a.jsonl");
        stream.extend(part(&path, 0, "", true));
        stream.extend(line(&Frame::Gone(path)));
    }
    let why = cache.take("other", &part("-p/other.jsonl", 0, "", true));
    assert!(why.is_ok());
    fs::remove_dir_all(cache.path("test", "")).unwrap();
    let why = cache.take("test", &stream).unwrap_err();
    assert!(why.contains("too many files"), "{why}");
}

#[test]
fn a_list_that_the_sender_would_refuse_begins_anew() {
    let cache = Cache::new(LIMIT);
    // Each name is as long as it can be, and each quote takes two bytes in the list.
    let id = "s".repeat(128);
    let project = "\"".repeat(255);
    let run = format!("{project}/{id}/subagents/workflows/{}", "r".repeat(128));
    fs::create_dir_all(cache.path(&id, &run)).unwrap();
    fs::write(cache.path(&id, &format!("{project}/{id}.jsonl")), "x").unwrap();
    let open = || {
        let key = format!("box/claude/{id}");
        let shared = &cache.afar.shared;
        let (_, have) = (shared.open(&key, &shared.root.join(&key), &session(&id))).unwrap();
        (have.len(), shared.state().kept[&key].files)
    };
    assert!(open().0 > 100);
    for n in 0..PIECES_MAX {
        let agent = format!("{run}/agent-{n:0128}.jsonl");
        fs::write(cache.path(&id, &agent), "").unwrap();
    }
    assert_eq!(open(), (2, 1));
    assert!(cache.files().is_empty());
}

#[test]
fn a_full_cache_forgets_whole_sessions_that_nobody_reads() {
    let kib = "x".repeat(1 << 10);
    // Room for three files with their two folders.
    let cache = Cache::new(3 * (3 * FILE_COST + (1 << 10)));
    let take = |id: &str| cache.take(id, &part(&format!("-p/{id}.jsonl"), 0, &kib, true));
    for id in ["a", "b", "c"] {
        take(id).unwrap();
    }
    let read = |id: &str| {
        let now = Instant::now();
        let link = Link {
            asked: now,
            begun: now,
            live: true,
            stop: false,
            ready: true,
            trouble: None,
            ended: now,
            files: Arc::default(),
        };
        let mut state = cache.afar.shared.state();
        state.links.insert(format!("box/claude/{id}"), link);
    };
    read("a");
    take("d").unwrap();
    assert_eq!(
        cache.files(),
        ["a/-p/a.jsonl", "c/-p/c.jsonl", "d/-p/d.jsonl"]
    );
    for id in ["c", "d"] {
        read(id);
    }
    assert_eq!(take("e").unwrap_err(), "the cache is full");
    assert_eq!(cache.files().len(), 3);
    // More of its own does not fit either.
    let more = part("-p/a.jsonl", 1 << 10, &kib, false);
    assert!(cache.take("a", &more).is_err());

    // The next run counts what is there, and forgets hosts that it does not know.
    let commands =
        |host: &str| BTreeMap::from([(host.to_owned(), Way::Command(vec!["false".to_owned()]))]);
    let run = |host| Afar::with(cache.dir.path(), commands(host), LIMIT, IDLE, RETRY);
    let bytes = |afar: Afar| -> u64 { afar.shared.state().kept.values().map(|k| k.bytes).sum() };
    assert_eq!(bytes(run("box")), 3 * (3 * FILE_COST + (1 << 10)));
    assert_eq!(bytes(run("other")), 0);
    assert!(!cache.dir.path().join("afar/box").exists());
}

/// A host whose command is a script, called with the harness and the ID.
struct Host {
    dir: TempDir,
    afar: Afar,
}

impl Host {
    fn new(script: &str, idle: Duration, retry: Duration) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let script = format!("cd \"$0\"; echo \"$1 $2\" >> begun; {script}");
        let argv = ["bash", "-c", &script, dir.path().to_str().unwrap()];
        let commands =
            BTreeMap::from([("box".into(), Way::Command(argv.map(String::from).to_vec()))]);
        let afar = Afar::with(&dir.path().join("state"), commands, LIMIT, idle, retry);
        Self { dir, afar }
    }

    fn stream(&self, frames: &[Vec<u8>]) {
        fs::write(self.dir.path().join("stream"), frames.concat()).unwrap();
    }

    fn begun(&self) -> Vec<String> {
        let begun = fs::read_to_string(self.dir.path().join("begun")).unwrap_or_default();
        begun.lines().map(String::from).collect()
    }

    fn live(&self) -> usize {
        let state = self.afar.shared.state();
        state.links.values().filter(|link| link.live).count()
    }

    fn look(&self, id: &str) -> View {
        self.afar.look(&session(id)).unwrap()
    }

    fn until(&self, what: &str, mut is: impl FnMut() -> bool) {
        let since = Instant::now();
        while !is() {
            assert!(since.elapsed() < Duration::from_secs(60), "never {what}");
            thread::sleep(Duration::from_millis(20));
        }
    }
}

/// Sends the stream, then goes on until its input closes.
const FOLLOWS: &str = "cat stream; exec cat 3>&1 >/dev/null";
const LONG: Duration = Duration::from_secs(600);

#[test]
fn many_readers_share_one_connection_that_ends_when_they_leave() {
    let host = Host::new(
        &format!("echo $$ > pid; {FOLLOWS}; echo left"),
        Duration::from_secs(2),
        LONG,
    );
    host.stream(&[part(MAIN, 0, "one\n", true), line(&Frame::Ready)]);
    thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| {
                let view = host.look("test");
                let path = view.transcript.unwrap();
                assert_eq!(fs::read_to_string(path).unwrap(), "one\n");
            });
        }
    });
    host.until("ready", || host.look("test").notice.is_none());
    assert_eq!(host.begun(), ["claude test"]);
    assert_eq!(host.live(), 1);
    let pid = fs::read_to_string(host.dir.path().join("pid")).unwrap();
    let process = Path::new("/proc").join(pid.trim());
    assert!(process.exists());
    host.until("over", || host.live() == 0);
    assert!(!process.exists());
    assert!(host.afar.shared.state().links.is_empty());
    // What was read is there at once.
    let view = host.look("test");
    assert!(view.transcript.is_some());
    host.until("ready", || host.look("test").notice.is_none());
    assert_eq!(host.begun().len(), 2);
}

#[test]
fn a_command_that_does_not_end_is_killed_with_what_it_started() {
    let host = Host::new(
        "trap '' TERM; sleep 1000 & echo $! > pid; cat stream; while :; do sleep 1000; done",
        Duration::from_millis(300),
        LONG,
    );
    host.stream(&[part(MAIN, 0, "one\n", true), line(&Frame::Ready)]);
    host.until("ready", || host.look("test").notice.is_none());
    let pid = fs::read_to_string(host.dir.path().join("pid")).unwrap();
    let state = || fs::read_to_string(format!("/proc/{}/stat", pid.trim())).unwrap_or_default();
    assert!(!state().is_empty());
    host.until("over", || host.live() == 0);
    // It may wait for whoever collects orphans here.
    host.until("dead", || state().is_empty() || state().contains(") Z "));
}

#[test]
fn a_lost_connection_is_told_and_begins_again() {
    let host = Host::new(
        "cat stream; test ! -e broken && exec cat 3>&1 >/dev/null; echo no way >&2",
        LONG,
        Duration::ZERO,
    );
    let broken = host.dir.path().join("broken");
    // Never reached.
    fs::write(&broken, "").unwrap();
    host.stream(&[]);
    host.until("lost", || {
        let view = host.look("test");
        assert!(view.transcript.is_none());
        view.notice == Some(MACHINE.nothing)
    });
    fs::remove_file(&broken).unwrap();
    host.stream(&[part(MAIN, 0, "one\n", true), line(&Frame::Ready)]);
    host.until("here", || {
        let view = host.look("test");
        view.transcript.is_some() && view.notice.is_none()
    });
    // It breaks, and is not there for a while.
    let link = |change: fn(&mut Link)| {
        change(host.afar.shared.state().links.get_mut(KEY).unwrap());
    };
    fs::write(&broken, "").unwrap();
    host.stream(&[]);
    link(|link| link.stop = true);
    host.until("lost", || {
        host.look("test").notice == Some(MACHINE.unreachable)
    });
    assert!(host.look("test").transcript.is_some());
    fs::remove_file(&broken).unwrap();
    host.stream(&[part(MAIN, 4, "two\n", false), line(&Frame::Ready)]);
    host.until("back", || host.look("test").notice.is_none());
    let path = host.look("test").transcript.unwrap();
    assert_eq!(fs::read_to_string(path).unwrap(), "one\ntwo\n");
    host.until("one", || host.live() == 1);
}

#[test]
fn a_socket_that_takes_no_connection_is_told_and_leaves_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("worker.sock");
    let told = || {
        let ways = BTreeMap::from([("box".to_owned(), Way::Worker(socket.clone()))]);
        let afar = Afar::with(&dir.path().join("state"), ways, LIMIT, LONG, LONG);
        let since = Instant::now();
        while afar.look(&session("test")).unwrap().notice != Some(WORKER.nothing) {
            assert!(since.elapsed() < Duration::from_secs(60), "never told");
        }
        let state = afar.shared.state();
        assert!(state.kept.is_empty());
        assert!(!afar.shared.root.join(KEY).exists());
    };
    // It is not there.
    told();
    // Nobody takes what waits, and no more can.
    let listener = UnixListener::bind(&socket).unwrap();
    listen(&listener, 0).unwrap();
    let _waits = UnixStream::connect(&socket).unwrap();
    told();
}

#[test]
fn a_question_does_not_wait_for_a_silent_machine() {
    let host = Host::new("exec sleep 1000", LONG, LONG);
    let since = Instant::now();
    let view = host.look("test");
    assert!(view.transcript.is_none());
    assert_eq!(view.notice, Some(ON_ITS_WAY));
    assert!(since.elapsed() >= WAIT);
    // The next one does not wait at all.
    let waited = (0..5).map(|_| {
        let since = Instant::now();
        assert_eq!(host.look("test").notice, Some(ON_ITS_WAY));
        since.elapsed()
    });
    assert!(waited.min().unwrap() < WAIT / 2);
    for link in host.afar.shared.state().links.values_mut() {
        link.stop = true;
    }
    host.until("over", || host.live() == 0);
}

#[test]
fn the_connection_that_was_not_used_for_longest_makes_room() {
    let host = Host::new(FOLLOWS, LONG, LONG);
    host.stream(&[line(&Frame::Ready)]);
    let ids = ["a", "b", "c", "d"];
    for id in ids {
        host.until("ready", || host.look(id).notice.is_none());
    }
    // All are in use.
    assert_eq!(host.look("e").notice, Some(ON_ITS_WAY));
    assert_eq!(host.live(), LINKS_MAX);
    let long_ago = Instant::now().checked_sub(UNUSED * 2).unwrap();
    let mut state = host.afar.shared.state();
    state.links.get_mut("box/claude/b").unwrap().asked = long_ago;
    drop(state);
    host.until("room", || host.look("e").notice.is_none());
    let state = host.afar.shared.state();
    assert!(!state.links.contains_key("box/claude/b"));
    assert_eq!(
        state.links.values().filter(|link| link.live).count(),
        LINKS_MAX
    );
}

#[test]
fn only_a_session_that_can_be_named_starts_a_command() {
    let host = Host::new("exit 1", LONG, LONG);
    let look = |host_name: &str, harness: &str, id: &str| {
        let session = ObservedSession::blank(host_name, harness, id, None, 0);
        host.afar.look(&session).is_some()
    };
    for (name, harness, id) in [
        ("other", "claude", "test"),
        ("box", "gemini", "test"),
        ("box", "../claude", "test"),
        ("box", "claude", "-oProxyCommand=x"),
        ("box", "claude", ".."),
        ("box", "claude", "a/b"),
        ("box", "claude", "a b"),
        ("box", "claude", ""),
    ] {
        assert!(!look(name, harness, id), "{name} {harness} {id}");
    }
    assert!(host.begun().is_empty());
    assert!(host.afar.shared.state().links.is_empty());
    assert!(look("box", "claude", "test"));
}
