use std::fs::{self, OpenOptions, hard_link, rename};
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use tempfile::TempDir;

use super::*;

const CLAUDE: &str = ".claude/projects";
const OMP: &str = ".omp/agent/sessions";
const MAIN: &str = "-project/test.jsonl";

struct Home(TempDir);

impl Home {
    fn new(files: &[(&str, &str)]) -> Self {
        let home = Self(tempfile::tempdir().unwrap());
        for folder in [CLAUDE, OMP] {
            fs::create_dir_all(home.0.path().join(folder)).unwrap();
        }
        for (path, text) in files {
            home.write(path, text);
        }
        home
    }

    fn path(&self, path: &str) -> PathBuf {
        self.0.path().join(path)
    }

    fn write(&self, path: &str, text: &str) {
        let path = self.path(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn sources(&self) -> Sources {
        Sources::new(self.0.path())
    }

    /// The paths that would be sent, or none when the session is refused.
    fn paths(&self, harness: &str, id: &str, owner: u32) -> Option<Vec<String>> {
        let sources = self.sources();
        let session = sources.find(harness, id).ok()?;
        Some(sources.pieces(&session, owner).ok()?.paths)
    }
}

fn me() -> u32 {
    geteuid().as_raw()
}

fn sender<'a>(sources: &'a Sources, harness: &str) -> Sender<'a, Vec<u8>> {
    sender_of(sources, sources.find(harness, "test").unwrap())
}

fn sender_of(sources: &Sources, session: ObservedSession) -> Sender<'_, Vec<u8>> {
    Sender {
        sources,
        session,
        owner: me(),
        seen: HashMap::new(),
        out: Vec::new(),
        said: Instant::now(),
    }
}

impl Sender<'_, Vec<u8>> {
    /// What one look sends, each frame in a few words.
    fn sends(&mut self) -> Vec<String> {
        self.out.clear();
        self.look().unwrap();
        let mut rest = &self.out[..];
        let mut frames = Vec::new();
        while !rest.is_empty() {
            let end = rest.iter().position(|b| *b == b'\n').unwrap() + 1;
            let (line, more) = rest.split_at(end);
            rest = more;
            frames.push(match serde_json::from_slice(line).unwrap() {
                Frame::Part(part) => {
                    let (bytes, more) = rest.split_at(part.length);
                    rest = more;
                    let text = match String::from_utf8_lossy(bytes) {
                        long if long.len() > 40 => format!("({})", long.len()),
                        text => text.into_owned(),
                    };
                    let anew = if part.anew { "anew " } else { "" };
                    format!("{anew}{} {} {text}", part.path, part.offset)
                }
                Frame::Gone(path) => format!("gone {path}"),
                Frame::Ready => "ready".into(),
                Frame::Alive => "alive".into(),
                Frame::Missing => "missing".into(),
            });
        }
        frames
    }
}

fn append(path: &Path, text: &str) {
    let mut file = OpenOptions::new().append(true).open(path).unwrap();
    file.write_all(text.as_bytes()).unwrap();
}

/// Overwrites a part in place, at a time that differs from the one before.
fn patch(path: &Path, at: u64, text: &str) {
    let file = OpenOptions::new().write(true).open(path).unwrap();
    file.write_all_at(text.as_bytes(), at).unwrap();
    let later = SystemTime::now() + Duration::from_secs(at + 5);
    file.set_modified(later).unwrap();
}

#[test]
fn only_the_files_of_the_session_are_sent() {
    let claude = |path: &str| format!("{CLAUDE}/{path}");
    let home = Home::new(&[
        (&claude(MAIN), "main"),
        (&claude("-project/test2.jsonl"), "x"),
        (&claude("-project/other.jsonl"), "x"),
        (&claude("-project/memory/MEMORY.md"), "x"),
        (&claude("-project/other/subagents/agent-a.jsonl"), "x"),
        (&claude("-project/test/tool-results/out.txt"), "x"),
        (&claude("-project/test/subagents/agent-a.jsonl"), "x"),
        (&claude("-project/test/subagents/agent-a.meta.json"), "x"),
        (&claude("-project/test/subagents/agent-a.txt"), "x"),
        (&claude("-project/test/subagents/journal.jsonl"), "x"),
        (
            &claude("-project/test/subagents/workflows/r1/agent-b.jsonl"),
            "x",
        ),
        (
            &claude("-project/test/subagents/workflows/r1/journal.jsonl"),
            "x",
        ),
        (
            &claude("-project/test/subagents/workflows/r1/script.js"),
            "x",
        ),
        (".claude/settings.json", "x"),
        (
            &format!("{OMP}/-p/2026-03-19T13-14-12-123Z_test.jsonl"),
            "main",
        ),
        (
            &format!("{OMP}/-p/2026-03-19T13-14-12-123Z_test/A/B.jsonl"),
            "x",
        ),
        (
            &format!("{OMP}/-p/2026-03-19T13-14-12-123Z_test/A.jsonl"),
            "x",
        ),
        (&format!("{OMP}/-p/2026-03-19T13-14-12-123Z_test/A.md"), "x"),
        (
            &format!("{OMP}/-p/2026-03-19T13-14-12-123Z_test/changes.jsonl"),
            "x",
        ),
        (
            &format!("{OMP}/-p/2026-03-19T13-14-12-123Z_test/A/changes.jsonl"),
            "x",
        ),
        (
            &format!("{OMP}/-p/2026-03-19T13-14-12-123Z_other.jsonl"),
            "x",
        ),
    ]);
    assert_eq!(
        home.paths("claude", "test", me()).unwrap(),
        [
            MAIN,
            "-project/test/subagents/agent-a.jsonl",
            "-project/test/subagents/agent-a.meta.json",
            "-project/test/subagents/workflows/r1/agent-b.jsonl",
            "-project/test/subagents/workflows/r1/journal.jsonl",
        ]
    );
    assert_eq!(
        home.paths("omp", "test", me()).unwrap(),
        [
            "-p/2026-03-19T13-14-12-123Z_test.jsonl",
            "-p/2026-03-19T13-14-12-123Z_test/A.jsonl",
            "-p/2026-03-19T13-14-12-123Z_test/A/B.jsonl",
        ]
    );
}

#[test]
fn a_session_is_named_only_by_a_plain_id_of_a_known_harness() {
    let home = Home::new(&[
        (&format!("{CLAUDE}/{MAIN}"), "main"),
        (&format!("{CLAUDE}/-project/twice.jsonl"), "x"),
        (&format!("{CLAUDE}/-other/twice.jsonl"), "x"),
        (&format!("{CLAUDE}/-project/deep/below.jsonl"), "x"),
    ]);
    assert!(home.paths("claude", "test", me()).is_some());
    for (harness, id) in [
        ("other", "test"),
        ("", "test"),
        ("../claude", "test"),
        ("omp", "test"),
        ("claude", ""),
        ("claude", "."),
        ("claude", ".."),
        ("claude", "../-project/test"),
        ("claude", "-project/test"),
        ("claude", "/etc/passwd"),
        ("claude", "test\n"),
        ("claude", "te\0st"),
        ("claude", "*"),
        ("claude", &"t".repeat(300)),
        ("claude", "missing"),
        ("claude", "twice"),
        ("claude", "below"),
        ("claude", "deep/below"),
    ] {
        assert!(home.paths(harness, id, me()).is_none(), "{harness} {id:?}");
    }
}

#[test]
fn a_link_is_never_followed() {
    let agent = "-project/test/subagents/agent-a.jsonl";
    // Each place in turn is a link to what would be sent without it.
    for place in [
        ".claude",
        CLAUDE,
        ".claude/projects/-project",
        ".claude/projects/-project/test.jsonl",
        ".claude/projects/-project/test",
        ".claude/projects/-project/test/subagents",
        ".claude/projects/-project/test/subagents/agent-a.jsonl",
    ] {
        let home = Home::new(&[
            (&format!("{CLAUDE}/{MAIN}"), "main"),
            (&format!("{CLAUDE}/{agent}"), "x"),
        ]);
        let there = home.path("elsewhere");
        rename(home.path(place), &there).unwrap();
        symlink(&there, home.path(place)).unwrap();
        let paths = home.paths("claude", "test", me());
        if place.contains("-project/test/") || place.ends_with("-project/test") {
            assert_eq!(paths.unwrap(), [MAIN], "{place}");
        } else {
            assert!(paths.is_none(), "{place}");
        }
    }
}

#[test]
fn a_file_with_a_second_name_or_of_another_user_is_not_sent() {
    let agent = "-project/test/subagents/agent-a.jsonl";
    let files = [
        (&*format!("{CLAUDE}/{MAIN}"), "main"),
        (&*format!("{CLAUDE}/{agent}"), "x"),
    ];
    let home = Home::new(&files);
    assert!(home.paths("claude", "test", me() + 1).is_none());
    let sources = home.sources();
    let session = sources.find("claude", "test").unwrap();
    assert!(sources.piece(&session, agent, me()).is_ok());
    assert!(sources.piece(&session, agent, me() + 1).is_err());
    assert!(
        sources
            .piece(&session, "-project/other.jsonl", me())
            .is_err()
    );
    hard_link(home.path(files[1].0), home.path("second")).unwrap();
    assert_eq!(home.paths("claude", "test", me()).unwrap(), [MAIN]);
    assert!(sources.piece(&session, agent, me()).is_err());
    hard_link(home.path(files[0].0), home.path("third")).unwrap();
    assert!(home.paths("claude", "test", me()).is_none());
}

#[test]
fn what_is_added_is_sent_alone_and_what_changed_anew() {
    let home = Home::new(&[(&format!("{CLAUDE}/{MAIN}"), "one\n")]);
    let (main, sources) = (home.path(&format!("{CLAUDE}/{MAIN}")), home.sources());
    let mut s = sender(&sources, "claude");
    assert_eq!(s.sends(), [format!("anew {MAIN} 0 one\n")]);
    assert!(s.sends().is_empty());
    append(&main, "two\n");
    assert_eq!(s.sends(), [format!("{MAIN} 4 two\n")]);
    // Another connection, whose cache has a part.
    let had = s.seen.clone();
    append(&main, "three\n");
    let mut later = sender(&sources, "claude");
    later.seen = serde_json::from_slice(&serde_json::to_vec(&had).unwrap()).unwrap();
    assert_eq!(later.sends(), [format!("{MAIN} 8 three\n")]);
    assert_eq!(s.sends(), [format!("{MAIN} 8 three\n")]);
    // Only the time.
    patch(&main, 0, "one");
    assert_eq!(s.sends(), [format!("{MAIN} 14 ")]);

    let shorter = OpenOptions::new().write(true).open(&main).unwrap();
    shorter.set_len(4).unwrap();
    assert_eq!(s.sends(), [format!("anew {MAIN} 0 one\n")]);
    patch(&main, 0, "ONE");
    assert_eq!(s.sends(), [format!("anew {MAIN} 0 ONE\n")]);
    // Another file with the same beginning.
    fs::write(home.path("new"), "ONE\nfour\n").unwrap();
    rename(home.path("new"), &main).unwrap();
    assert_eq!(s.sends(), [format!("anew {MAIN} 0 ONE\nfour\n")]);

    let agent = "-project/test/subagents/agent-a.jsonl";
    home.write(&format!("{CLAUDE}/{agent}"), "x");
    assert_eq!(s.sends(), [format!("anew {agent} 0 x")]);
    fs::remove_file(home.path(&format!("{CLAUDE}/{agent}"))).unwrap();
    assert_eq!(s.sends(), [format!("gone {agent}")]);
    fs::remove_file(&main).unwrap();
    assert_eq!(s.sends(), ["missing"]);
}

#[test]
fn a_long_file_is_sent_in_parts_and_its_middle_is_looked_at() {
    let long = "0123456789abcde\n".repeat(80_000);
    let home = Home::new(&[
        (&format!("{CLAUDE}/{MAIN}"), &long),
        (&format!("{OMP}/2026-03-19T13-14-12-123Z_test.jsonl"), &long),
    ]);
    let sources = home.sources();
    let whole = |path: &str| {
        let rest = long.len() - PART_MAX;
        vec![
            format!("anew {path} 0 ({PART_MAX})"),
            format!("{path} {PART_MAX} ({rest})"),
        ]
    };
    let main = home.path(&format!("{CLAUDE}/{MAIN}"));
    let mut s = sender(&sources, "claude");
    assert_eq!(s.sends(), whole(MAIN));
    patch(&main, 500_000, "changed");
    assert_eq!(s.sends(), whole(MAIN));
    patch(&main, 0, "title");
    assert_eq!(s.sends(), whole(MAIN));

    // omp writes its title in place: that must not send all of it again.
    let main = home.path(&format!("{OMP}/2026-03-19T13-14-12-123Z_test.jsonl"));
    let mut s = sender(&sources, "omp");
    assert_eq!(s.sends(), whole("2026-03-19T13-14-12-123Z_test.jsonl"));
    patch(&main, 0, "title");
    append(&main, "more\n");
    assert_eq!(
        s.sends(),
        [
            "2026-03-19T13-14-12-123Z_test.jsonl 0 (4096)".to_owned(),
            format!("2026-03-19T13-14-12-123Z_test.jsonl {} more\n", long.len()),
        ]
    );
}

#[test]
fn a_codex_thread_is_sent_with_the_threads_it_began() {
    let id = |n: u32| format!("01a2b84d-{n:04x}-7433-b68d-d1502b601952");
    let path = |day: &str, n: u32, more: &str| {
        format!(
            "sessions/2026/{day}/rollout-2026-12-27T16-20-02-{}{more}.jsonl",
            id(n)
        )
    };
    let meta = |n: u32, session: Option<u32>, parent: Option<u32>| {
        let payload = serde_json::json!({"id": id(n), "session_id": session.map(id),
            "source": {"subagent": {"thread_spawn": {"parent_thread_id": parent.map(id)}}}});
        format!(
            "{}\n",
            serde_json::json!({"type": "session_meta", "payload": payload})
        )
    };
    let home = Home::new(&[]);
    for (path, text) in [
        (path("12/27", 5, ""), meta(5, Some(5), None)),
        (path("12/27", 6, ""), meta(6, Some(5), Some(5))),
        // Older ones name only the thread above.
        (path("12/28", 7, ""), meta(7, None, Some(5))),
        (path("12/28", 8, ""), meta(8, None, Some(7))),
        (path("12/27", 9, ""), meta(9, Some(9), None)),
        (path("12/27", 10, ""), meta(10, None, Some(9))),
        // It says that it is another one.
        (path("12/27", 11, ""), meta(6, Some(5), Some(5))),
        (
            path("12/27", 12, ""),
            "{\"type\": \"session_meta\", \"pay".into(),
        ),
        // It began before the session.
        (path("12/27", 1, ""), meta(1, Some(5), Some(5))),
        ("session_index.jsonl".into(), "x".into()),
        ("auth.json".into(), "x".into()),
    ] {
        home.write(&format!(".codex/{path}"), &text);
    }
    let paths = |n: u32| home.paths("codex", &id(n), me());
    let ours = [
        path("12/27", 5, ""),
        path("12/27", 6, ""),
        path("12/28", 7, ""),
        path("12/28", 8, ""),
    ];
    assert_eq!(paths(5).unwrap(), ours);
    assert!(home.paths("codex", &id(5), me() + 1).is_none());
    assert!(home.paths("codex", "../auth", me()).is_none());

    let sources = home.sources();
    let session = sources.find("codex", &id(5)).unwrap();
    assert!(sources.piece(&session, &ours[1], me()).is_ok());
    for path in ["auth.json", "session_index.jsonl", "sessions/../auth.json"] {
        assert!(sources.piece(&session, path, me()).is_err(), "{path}");
    }
    let all = || sources.pieces(&session, me()).unwrap().paths;
    assert_eq!(all(), ours);
    // Another thread under a name that was looked at before.
    let mut sender = sender_of(&sources, session.clone());
    assert_eq!(sender.sends().len(), ours.len());
    home.write(&format!(".codex/{}", ours[3]), &meta(9, Some(9), None));
    assert_eq!(all(), ours);
    assert_eq!(sender.sends(), [""; 0]);
    home.write(&format!(".codex/{}", ours[3]), &meta(8, None, Some(7)));
    // Codex takes a thread back to an earlier state in a new file, and puts one away.
    let back = path("12/27", 5, "_1");
    home.write(&format!(".codex/{back}"), &meta(5, Some(5), None));
    let away = ours[1].replace("sessions/2026/12/27", "archived_sessions");
    fs::create_dir(home.path(".codex/archived_sessions")).unwrap();
    rename(
        home.path(&format!(".codex/{}", ours[1])),
        home.path(&format!(".codex/{away}")),
    )
    .unwrap();
    assert_eq!(all(), [&back, &away, &ours[2], &ours[3]].map(String::clone));
    // A link is no thread.
    fs::remove_file(home.path(&format!(".codex/{}", ours[2]))).unwrap();
    symlink(
        home.path(&format!(".codex/{back}")),
        home.path(&format!(".codex/{}", ours[2])),
    )
    .unwrap();
    assert_eq!(all(), [&back, &away].map(String::clone));
}

#[test]
fn a_codex_file_that_was_replaced_is_sent_only_as_what_it_is_now() {
    let id = |n: u32| format!("01a2b84d-{n:04x}-7433-b68d-d1502b601952");
    let path = |n: u32| {
        format!(
            "sessions/2026/12/27/rollout-2026-12-27T16-20-02-{}.jsonl",
            id(n)
        )
    };
    let meta = |n: u32, session: u32| {
        let payload = serde_json::json!({"id": id(n), "session_id": id(session)});
        format!(
            "{}\n",
            serde_json::json!({"type": "session_meta", "payload": payload})
        )
    };
    let home = Home::new(&[]);
    let replace = |n: u32, text: &str| {
        home.write("new", text);
        rename(home.path("new"), home.path(&format!(".codex/{}", path(n)))).unwrap();
    };
    for (n, session) in [(5, 5), (6, 5), (7, 9)] {
        home.write(&format!(".codex/{}", path(n)), &meta(n, session));
    }
    let sources = home.sources();
    let session = sources.find("codex", &id(5)).unwrap();
    let all = || sources.pieces(&session, me()).unwrap().paths;
    assert_eq!(all(), [path(5), path(6)]);
    // Each now has what the other had: one leaves the session, the other joins it.
    replace(6, &meta(6, 9));
    replace(7, &meta(7, 5));
    assert_eq!(all(), [path(5), path(7)]);
    // One is replaced between the look at the folder and the opening of the file.
    let holds = |n: u32| {
        let file = sources.piece(&session, &path(n), me()).unwrap();
        sources.holds(&session, &path(n), &file)
    };
    assert!(holds(5) && holds(7));
    replace(7, &meta(7, 9));
    assert!(!holds(7));
    assert_eq!(all(), [path(5)]);
    replace(5, &meta(9, 9));
    assert!(!holds(5));
}
