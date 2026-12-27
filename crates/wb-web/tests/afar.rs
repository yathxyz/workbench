//! A session of another machine, read through the real sender (design §3.8.3). In place of
//! ssh a shell runs the sender, with the folders of the other machine.

mod common;

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::net::{Shutdown, SocketAddr};
use std::os::fd::OwnedFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use common::{FakeHub, Req, WAIT, Web};
use serde_json::{Value, json};
use tokio::time::sleep;
use wb_proto::hub::{AcpFacts, Activity, Kind, Summary};

const EPOCH: u64 = 1_700_000_000_000;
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

/// In place of the worker's socket: each connection starts the sender with the folders of
/// `home`, as nix/worker.py does.
struct Worker {
    socket: PathBuf,
    /// The first line of each connection.
    asked: Arc<Mutex<Vec<Value>>>,
    streams: Arc<Mutex<Vec<UnixStream>>>,
}

impl Worker {
    fn start(home: &Path) -> Self {
        let socket = home.join("worker.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let asked = Arc::<Mutex<Vec<Value>>>::default();
        let streams = Arc::<Mutex<Vec<UnixStream>>>::default();
        let (told, all, home) = (asked.clone(), streams.clone(), home.to_owned());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut line = Vec::new();
                while !line.ends_with(b"\n") {
                    let mut byte = [0];
                    stream.read_exact(&mut byte).unwrap();
                    line.extend(byte);
                }
                let asked: Value = serde_json::from_slice(&line).unwrap();
                told.lock().unwrap().push(asked.clone());
                // One that does not know the request hangs up without a word.
                if home.join("old").exists() {
                    continue;
                }
                all.lock().unwrap().push(stream.try_clone().unwrap());
                let output = stream.try_clone().unwrap();
                let mut sender = Command::new(env!("CARGO_BIN_EXE_wb-web"))
                    .args([
                        "send",
                        asked["harness"].as_str().unwrap(),
                        asked["session"].as_str().unwrap(),
                    ])
                    .env("CLAUDE_CONFIG_DIR", home.join("claude"))
                    .env("CODEX_HOME", home.join("codex"))
                    .env("PI_CODING_AGENT_DIR", home.join("omp"))
                    .stdin(OwnedFd::from(stream))
                    .stdout(OwnedFd::from(output))
                    .spawn()
                    .unwrap();
                std::thread::spawn(move || sender.wait());
            }
        });
        Self {
            socket,
            asked,
            streams,
        }
    }

    fn hang_up(&self) {
        for stream in self.streams.lock().unwrap().drain(..) {
            stream.shutdown(Shutdown::Both).unwrap();
        }
    }

    fn asked(&self) -> Vec<Value> {
        self.asked.lock().unwrap().clone()
    }
}

struct Machines {
    _hub: FakeHub,
    web: Web,
    api: SocketAddr,
    /// The other machine.
    laptop: tempfile::TempDir,
    worker: Worker,
}

impl Machines {
    async fn start() -> Self {
        Self::with(Vec::new()).await
    }

    async fn with(sessions: Vec<Summary>) -> Self {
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
        hub.set_sessions(sessions);
        let worker = Worker::start(there);
        let web = Web::start_with(&hub.path, |cfg| {
            cfg["api"] = json!({"listen": "127.0.0.2:0", "clients": clients});
            cfg["readCommands"] = json!({"laptop": command});
            cfg["workerSocket"] = json!(worker.socket);
        });
        let api = web.api_addr().await;
        Self {
            _hub: hub,
            web,
            api,
            laptop,
            worker,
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

    fn cached(&self, host: &str, harness: &str) -> Vec<PathBuf> {
        fn below(dir: &Path, all: &mut Vec<PathBuf>) {
            for entry in fs::read_dir(dir).unwrap().flatten() {
                match entry.file_type().unwrap().is_dir() {
                    true => below(&entry.path(), all),
                    false => all.push(entry.path()),
                }
            }
        }
        let mut all = Vec::new();
        let dir = self
            .web
            .dir
            .path()
            .join("state/afar")
            .join(host)
            .join(harness);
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
    assert_eq!(m.cached("laptop", "claude").len(), 3);

    // It is of the other machine all the same.
    let body = json!({"node": page["nodes"][0]["key"], "revision": page["revision"],
        "text": "go on", "key": "a-key"});
    let fork = m.req("POST", &format!("/v1/observed/{far}/fork"), "1");
    let refused = fork.body(body.to_string()).send().await;
    assert_eq!(refused.status, 409);
    assert!(refused.json().to_string().contains("another machine"));
}

/// A session of the hub whose agent runs as the worker and names it `id`.
fn worker_session(sid: &str, agent: &str, id: Option<&str>) -> Summary {
    Summary {
        sid: sid.into(),
        kind: Kind::Acp,
        host: "testhost".into(),
        created_at: EPOCH,
        updated_at: EPOCH + 1,
        alive: true,
        viewers: 0,
        cwd: "/var/lib/wb-agent/work/".to_owned() + sid,
        fault: None,
        pty: None,
        acp: Some(AcpFacts {
            agent: agent.into(),
            agent_session_id: id.map(str::to_owned),
            revivable: false,
            activity: Activity::None,
            pending: Vec::new(),
            last: None,
            head_seq: 3,
            seen_seq: 0,
            title: Some("The garden".into()),
            brief: None,
            mode_id: None,
            config_options: None,
            managed_worktree: None,
            worker_clone: Some(true),
            task: None,
            policy: None,
        }),
    }
}

const CLAUDE_ID: &str = "ec634622-27da-4784-9d05-c6fe1cd141d2";
const OMP_ID: &str = "01a2b847-a1ac-75a5-a6e7-d545f411df9f";

#[tokio::test]
async fn a_session_of_the_worker_reads_by_its_sid() {
    let work = |sid| worker_session(sid, "claude", Some(CLAUDE_ID));
    let mut busy = work("busy");
    busy.acp.as_mut().unwrap().activity = Activity::Turn;
    let mut over = work("over");
    over.alive = false;
    let mut own = work("own");
    own.acp.as_mut().unwrap().worker_clone = Some(false);
    let mut old = work("old");
    old.acp.as_mut().unwrap().worker_clone = None;
    let new = worker_session("new", "claude", None);
    let like_a_record = work("o_0123456789abcdef");
    let m = Machines::with(vec![work("w"), busy, over, own, old, new, like_a_record]).await;
    m.web.wait_hub("up").await;
    // This user has a session of the same ID.
    copy(&Path::new(TOLD).join("claude"), m.web.dir.path());
    let file = CLAUDE.strip_prefix("claude/").unwrap();
    let near = m.report("2", "claude", &m.web.dir.path().join(file)).await;
    let same = m.tree(&near, "?limit=256").await;

    let page = m.until("w", "whole", whole).await;
    assert_eq!(page["total"], same["total"]);
    let agent = &page["agent"];
    assert_eq!(
        (&agent["observed"], &agent["name"], &agent["state"]),
        (&json!("w"), &json!("The garden"), &json!("idle"))
    );
    assert_eq!(
        agent["can"],
        json!({"message": true, "fork": "its agent runs as another user",
               "raw": true, "live": true})
    );
    assert_eq!(agent["lacks"], same["agent"]["lacks"]);
    let request = json!({"op": "send", "harness": "claude", "session": CLAUDE_ID});
    assert_eq!(m.worker.asked(), [request]);
    assert_eq!(m.cached("@worker", "claude").len(), 3);
    let number = agent["number"].as_str().unwrap();
    assert_eq!(m.tree(number, "").await["agent"]["observed"], "w");

    // A record that shares the number, though its agent is another one.
    let shared = json!({"harness": "claude", "wbSession": "w", "payload": {
        "session_id": "another", "hook_event_name": "UserPromptSubmit", "prompt": "x"}});
    let sent = m.req("POST", "/v1/events", "2").body(shared.to_string());
    assert_eq!(sent.send().await.status, 204);
    let list = m.req("GET", "/v1/observed", "1").send().await.json();
    let mut sessions = list["sessions"].as_array().unwrap().iter();
    let other = sessions.find(|s| s["sessionId"] == "another").unwrap();
    assert_eq!(other["number"], number);
    let path = format!("/v1/observed/{number}/tree");
    assert_eq!(m.req("GET", &path, "1").send().await.status, 404);
    assert_eq!(m.tree("w", "").await["agent"]["observed"], "w");

    // Its helpers have no record, and lead back to the session.
    assert!(!page["nodes"].to_string().contains("\"observed\""));
    let helper = m.tree("w", "?agent=a4b88a2ef366b3dad").await;
    assert!(helper["total"].as_u64().unwrap() > 3);
    let agent = &helper["agent"];
    let step = json!([{"name": "The garden", "observed": "w"}]);
    assert_eq!((&agent["trail"], &agent["state"]), (&step, &json!("done")));
    assert_eq!(agent["can"]["message"], "nothing was reported of it");
    let found = m.tree("w", "?find=readme&in=all").await;
    assert!(!found["hits"].as_array().unwrap().is_empty());

    // What the hub says of a session counts, not what its files look like.
    for (sid, state, why) in [
        ("busy", "running", "a turn is running"),
        ("over", "exited", "it has ended"),
        ("new", "idle", "it has not started yet"),
    ] {
        let agent = &m.tree(sid, "").await["agent"];
        assert_eq!(agent["state"], state, "{sid}");
        assert_eq!(agent["can"]["message"], why, "{sid}");
    }
    for id in ["own", "old", "o_0123456789abcdef", "nothing", "999"] {
        let path = format!("/v1/observed/{id}/tree");
        assert_eq!(m.req("GET", &path, "1").send().await.status, 404, "{id}");
    }
    assert_eq!(m.worker.asked().len(), 1);
    let info = m.req("GET", "/v1/info", "1").send().await.json();
    assert_eq!(info["clones"], true);
}

#[tokio::test]
async fn a_worker_that_does_not_answer_is_told_in_words() {
    let work = |sid, agent, id| worker_session(sid, agent, Some(id));
    let m = Machines::with(vec![
        work("w", "claude", CLAUDE_ID),
        work("later", "omp", OMP_ID),
        work("other", "gemini", "a"),
        work("odd", "claude", "../a"),
    ])
    .await;
    m.web.wait_hub("up").await;
    m.until("w", "whole", whole).await;

    // As a worker from before the request does.
    fs::write(m.laptop.path().join("old"), "").unwrap();
    m.worker.hang_up();
    let lost = "Its files cannot be reached. Showing what was read before.";
    let page = m.until("w", "lost", |page| page["notice"] == lost).await;
    assert!(page["total"].as_u64().unwrap() > 20);
    assert_eq!(page["agent"]["can"]["live"], "nothing is sent of it now");
    let nothing = "History is not available here. Showing recent observed activity.";
    for (sid, nothing) in [
        ("later", "Its files cannot be reached."),
        ("other", nothing),
        ("odd", nothing),
    ] {
        let page = m.until(sid, "told", |page| page["notice"] == nothing).await;
        let can = &page["agent"]["can"];
        assert_eq!(can["fork"], "its history is not available here", "{sid}");
        assert_eq!(can["message"], true, "{sid}");
    }
    let asked = m.worker.asked();
    assert!(
        !asked
            .iter()
            .any(|a| a["harness"] == "gemini" || a["session"] == "../a")
    );
}

#[tokio::test]
async fn a_codex_thread_comes_with_its_helpers() {
    let m = Machines::start().await;
    let id = m.report("3", "codex", &m.laptop.path().join(CODEX)).await;
    let page = m.until(&id, "whole", whole).await;
    assert!(page["total"].as_u64().unwrap() > 20, "{page:#}");
    assert_eq!(m.cached("laptop", "codex").len(), 2);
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
    let cached = m.cached("laptop", "omp");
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
    let present = "Its machine cannot be reached. Showing recent observed activity.";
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
