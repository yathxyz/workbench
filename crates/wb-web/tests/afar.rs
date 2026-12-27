//! A session of another machine, read through the real sender (design §3.8.3). In place of
//! ssh a shell runs the sender, with the folders of the other machine.

mod common;

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use common::{FakeHub, Req, WAIT, Web};
use serde_json::{Value, json};
use tokio::time::sleep;

const TOLD: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/src/tree/told");
const CLAUDE: &str = "claude/projects/-home-me-garden/ec634622-27da-4784-9d05-c6fe1cd141d2.jsonl";
const CODEX: &str = "codex/sessions/2026/12/27/\
                     rollout-2026-12-27T16-20-02-01a2b84d-4ada-7433-b68d-d1502b601952.jsonl";
const OMP: &str = "omp/sessions/-garden/\
                   2026-12-27T16-13-51-916Z_01a2b847-a1ac-75a5-a6e7-d545f411df9f.jsonl";

fn copy(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap().flatten() {
        let to = to.join(entry.file_name());
        match entry.file_type().unwrap().is_dir() {
            true => copy(&entry.path(), &to),
            false => {
                fs::write(&to, fs::read(entry.path()).unwrap()).unwrap();
                // When a worker was last heard of tells how long it took.
                let at = SystemTime::UNIX_EPOCH + Duration::from_secs(1_798_388_100);
                File::options()
                    .write(true)
                    .open(to)
                    .unwrap()
                    .set_modified(at)
                    .unwrap();
            }
        }
    }
}

struct Machines {
    _hub: FakeHub,
    web: Web,
    api: SocketAddr,
    /// The other machine.
    laptop: tempfile::TempDir,
}

impl Machines {
    async fn start() -> Self {
        let laptop = tempfile::tempdir().unwrap();
        let there = laptop.path();
        copy(Path::new(TOLD), there);
        let script = r#"cd "$0" || exit
            echo "$2 $3" >> begun
            if test -e away; then echo "no route to laptop" >&2; exit 255; fi
            export CLAUDE_CONFIG_DIR="$0/claude" PI_CODING_AGENT_DIR="$0/omp" CODEX_HOME="$0/codex"
            exec "$1" send "$2" "$3""#;
        let command = json!(["/bin/sh", "-c", script, there, env!("CARGO_BIN_EXE_wb-web")]);
        let token = |name: &str| {
            let path = there.join(name);
            fs::write(&path, format!("{}\n", name.repeat(64))).unwrap();
            path
        };
        let clients = json!({
            "owner": {"tokenFile": token("1"), "scopes": ["read", "control"]},
            "here": {"tokenFile": token("2"), "scopes": ["events"], "host": "testhost"},
            "there": {"tokenFile": token("3"), "scopes": ["events"], "host": "laptop"},
        });
        let hub = FakeHub::start();
        let web = Web::start_with(&hub.path, |cfg| {
            cfg["api"] = json!({"listen": "127.0.0.2:0", "clients": clients});
            cfg["readCommands"] = json!({"laptop": command});
        });
        let api = web.api_addr().await;
        Self {
            _hub: hub,
            web,
            api,
            laptop,
        }
    }

    fn req(&self, method: &str, path: &str, token: &str) -> Req {
        let token = format!("Bearer {}", token.repeat(64));
        Req::to(self.api, method, path).set("Authorization", &token)
    }

    /// Reports a session as its harness's hook does. Returns its observed id.
    async fn report(&self, token: &str, harness: &str, file: &Path) -> String {
        let name = file.file_stem().unwrap().to_str().unwrap();
        let id = match harness {
            "codex" => &name[name.len() - 36..],
            _ => name.rsplit('_').next().unwrap(),
        };
        let event = json!({"harness": harness, "payload": {
            "session_id": id, "cwd": "/home/me/garden", "hook_event_name": "UserPromptSubmit",
            "kind": "prompt", "text": "last words", "prompt": "last words",
            "transcript_path": file}});
        let sent = self
            .req("POST", "/v1/events", token)
            .body(event.to_string());
        assert_eq!(sent.send().await.status, 204);
        let host = if token == "3" { "laptop" } else { "testhost" };
        let list = self.req("GET", "/v1/observed", "1").send().await.json();
        let mut sessions = list["sessions"].as_array().unwrap().iter();
        let session = sessions.find(|s| s["host"] == host && s["harness"] == harness);
        session.unwrap()["id"].as_str().unwrap().to_owned()
    }

    async fn tree(&self, id: &str, query: &str) -> Value {
        let path = format!("/v1/observed/{id}/tree{query}");
        let since = Instant::now();
        let answer = self.req("GET", &path, "1").send().await;
        assert!(since.elapsed() < WAIT, "it waited");
        assert_eq!(answer.status, 200, "{path}");
        answer.json()
    }

    /// The page once it is as wanted.
    async fn until(&self, id: &str, what: &str, is: impl Fn(&Value) -> bool) -> Value {
        let since = Instant::now();
        loop {
            let page = self.tree(id, "?limit=256").await;
            if is(&page) {
                return page;
            }
            let log = self.web.log();
            assert!(since.elapsed() < 6 * WAIT, "never {what}: {page:#}\n{log}");
            sleep(Duration::from_millis(100)).await;
        }
    }

    fn begun(&self) -> usize {
        let begun = fs::read_to_string(self.laptop.path().join("begun"));
        begun.unwrap_or_default().lines().count()
    }

    fn cached(&self, harness: &str) -> Vec<PathBuf> {
        fn below(dir: &Path, all: &mut Vec<PathBuf>) {
            for entry in fs::read_dir(dir).unwrap().flatten() {
                match entry.file_type().unwrap().is_dir() {
                    true => below(&entry.path(), all),
                    false => all.push(entry.path()),
                }
            }
        }
        let mut all = Vec::new();
        let dir = self.web.dir.path().join("state/afar/laptop").join(harness);
        below(&dir, &mut all);
        all.sort();
        all
    }
}

fn whole(page: &Value) -> bool {
    page.get("notice").is_none_or(Value::is_null)
}

fn says(page: &Value, text: &str) -> bool {
    page["nodes"].to_string().contains(text)
}

#[tokio::test]
async fn a_session_of_another_machine_reads_like_one_of_this() {
    let m = Machines::start().await;
    let there = m.laptop.path().join(CLAUDE);
    copy(&Path::new(TOLD).join("claude"), m.web.dir.path());
    let here = m
        .web
        .dir
        .path()
        .join(CLAUDE.strip_prefix("claude/").unwrap());
    // The path that the other machine reports means nothing here.
    let far = m.report("3", "claude", &there).await;
    let near = m.report("2", "claude", &here).await;
    let page = m.until(&far, "whole", whole).await;
    let same = m.tree(&near, "?limit=256").await;
    assert!(page["total"].as_u64().unwrap() > 20, "{page:#}");
    for part in ["total", "nodes", "ancestors"] {
        assert_eq!(page[part], same[part], "{part}");
    }
    let search = "?find=readme&in=all&limit=256";
    let (far_hits, near_hits) = (m.tree(&far, search).await, m.tree(&near, search).await);
    assert!(!far_hits["hits"].as_array().unwrap().is_empty());
    assert_eq!(far_hits["hits"], near_hits["hits"]);
    let helper = "?limit=256&agent=a4b88a2ef366b3dad";
    let (far_helper, near_helper) = (m.tree(&far, helper).await, m.tree(&near, helper).await);
    assert!(far_helper["total"].as_u64().unwrap() > 3);
    assert_eq!(far_helper["nodes"], near_helper["nodes"]);
    assert_eq!(m.begun(), 1);
    assert_eq!(m.cached("claude").len(), 3);

    // It is of the other machine all the same.
    let body = json!({"node": page["nodes"][0]["key"], "revision": page["revision"],
        "text": "go on", "key": "a-key"});
    let fork = m.req("POST", &format!("/v1/observed/{far}/fork"), "1");
    let refused = fork.body(body.to_string()).send().await;
    assert_eq!(refused.status, 409);
    assert!(refused.json().to_string().contains("another machine"));
}

#[tokio::test]
async fn a_codex_thread_comes_with_its_helpers() {
    let m = Machines::start().await;
    let id = m.report("3", "codex", &m.laptop.path().join(CODEX)).await;
    let page = m.until(&id, "whole", whole).await;
    assert!(page["total"].as_u64().unwrap() > 20, "{page:#}");
    assert_eq!(m.cached("codex").len(), 2);
    let helper = m
        .tree(&id, "?agent=01a2b84d-506e-7f31-bc6e-2ef5bf12d9e5")
        .await;
    assert!(helper["total"].as_u64().unwrap() > 3, "{helper:#}");
    assert!(whole(&helper));
}

#[tokio::test]
async fn it_grows_while_it_is_read_and_stays_when_its_machine_is_gone() {
    let m = Machines::start().await;
    let file = m.laptop.path().join(OMP);
    let id = m.report("3", "omp", &file).await;
    let page = m.until(&id, "whole", whole).await;
    // Two files: omp's own list of changes is not sent.
    let cached = m.cached("omp");
    assert_eq!(cached.len(), 2, "{cached:?}");
    let helper = m.tree(&id, "?agent=Readme").await;
    assert!(helper["total"].as_u64().unwrap() > 3);

    let add = |text: &str| {
        let row = json!({"type": "message", "id": text, "timestamp": "2026-12-27T18:00:00.000Z",
            "message": {"role": "user", "content": [{"type": "text", "text": text}],
                        "attribution": "user"}});
        let mut file = OpenOptions::new().append(true).open(&file).unwrap();
        writeln!(file, "{row}").unwrap();
    };
    add("a word while it is read");
    let grown = m
        .until(&id, "grown", |page| says(page, "a word while it is read"))
        .await;
    assert!(grown["total"].as_u64() > page["total"].as_u64());
    // What was read goes on: the page does not begin again.
    let since = format!("?since={}", page["revision"].as_str().unwrap());
    assert_eq!(m.tree(&id, &since).await["reset"], false);

    // The machine goes away with the connection.
    fs::write(m.laptop.path().join("away"), "").unwrap();
    let sender = format!("send\0omp\0{}", "01a2b847-a1ac-75a5-a6e7-d545f411df9f");
    let mut senders = fs::read_dir("/proc").unwrap().flatten().filter(|p| {
        // Other tests run the same binary, but for no session of this name.
        let of_it = |line: Vec<u8>| String::from_utf8_lossy(&line).contains(&sender);
        fs::read(p.path().join("cmdline")).is_ok_and(of_it)
            && fs::read_link(p.path().join("cwd"))
                .is_ok_and(|dir| dir == m.laptop.path().canonicalize().unwrap())
    });
    let pid: i32 = senders
        .next()
        .unwrap()
        .file_name()
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!(senders.next().is_none());
    let pid = rustix::process::Pid::from_raw(pid).unwrap();
    rustix::process::kill_process(pid, rustix::process::Signal::KILL).unwrap();
    let unreachable = |page: &Value| {
        page["notice"] == "Its machine cannot be reached. Showing what was read before."
    };
    let page = m.until(&id, "lost", unreachable).await;
    assert!(says(&page, "a word while it is read"));
    assert_eq!(
        page["agent"]["can"]["live"],
        "its machine sends nothing now"
    );
    add("a word from afar");

    // It comes back by itself, and sends only what is new.
    fs::remove_file(m.laptop.path().join("away")).unwrap();
    let page = m
        .until(&id, "back", |page| {
            whole(page) && says(page, "a word from afar")
        })
        .await;
    assert_eq!(
        page["total"].as_u64(),
        grown["total"].as_u64().map(|n| n + 1)
    );
    assert!(m.begun() < 10, "{}", m.begun());
}

#[tokio::test]
async fn without_a_way_there_the_last_events_show() {
    let m = Machines::start().await;
    fs::write(m.laptop.path().join("away"), "").unwrap();
    let id = m.report("3", "claude", &m.laptop.path().join(CLAUDE)).await;
    let present = "History is not available here. Showing recent observed activity.";
    let page = m.until(&id, "told", |page| page["notice"] == present).await;
    assert!(says(&page, "last words"));
    let log = m.web.wait_log("no route to laptop", 1).await;
    assert_eq!(log.matches("no route to laptop").count(), 1, "{log}");
}

#[test]
fn the_sender_takes_exactly_a_harness_and_a_session() {
    for args in [
        &["send"][..],
        &["send", "claude"],
        &["send", "claude", "a", "b"],
    ] {
        let (status, said) = common::run_to_exit(args);
        assert_eq!(status.code(), Some(2), "{args:?}");
        assert!(
            said.contains("usage: wb-web send HARNESS SESSION"),
            "{said}"
        );
    }
    // Its input is closed at once. An ID is never an option.
    for id in ["a", "-a"] {
        let (status, said) = common::run_to_exit(&["send", "claude", id]);
        assert_eq!(status.code(), Some(1), "{said}");
    }
}
