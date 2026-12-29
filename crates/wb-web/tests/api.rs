//! The mesh API on its own listener, against a fake hub (design §3.8.1, §3.8.2,
//! §3.8.4).
//!
//! The shared fake hub records `acp.*` requests without answering them; each test
//! answers by injecting the reply on the request's connection.

mod common;

use std::collections::HashSet;
use std::net::SocketAddr;
use std::time::Duration;

use axum::Json;
use axum::http::StatusCode;
use common::{FakeHub, Hello, Req, Resp, WAIT, Web, next_json, pty_summary};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::{sleep, timeout};
use wb_proto::hub::{
    AcpFacts, AcpOpenReply, AcpSessionInfo, Activity, Agent, ConfigError, ConfigValue, ErrorCode,
    Host, HubMessage, HubRequest, Kind, Last, LastError, ManagedWorktree, Pending, PendingKind,
    SpawnAcp, Summary, WorktreeRequest,
};
use wb_proto::journal::{EventBody, JournalEvent};
use wb_proto::policy::Policy;

const EPOCH: u64 = 1_700_000_000_000;
/// The tokens of the clients [`Api::start`] configures.
const OWNER: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const READER: &str = "2222222222222222222222222222222222222222222222222222222222222222";
const AGENTS: &str = "3333333333333333333333333333333333333333333333333333333333333333";
const LAPTOP_AGENTS: &str = "4444444444444444444444444444444444444444444444444444444444444444";
const OWN_AGENTS: &str = "5555555555555555555555555555555555555555555555555555555555555555";
/// The only address the `agents` client's token is taken from.
const AGENTS_ADDR: &str = "127.0.0.9";

/// A wb-web with an API listener, and the fake hub behind it.
struct Api {
    hub: FakeHub,
    web: Web,
    addr: SocketAddr,
    _tokens: tempfile::TempDir,
}

impl Api {
    async fn start() -> Api {
        Api::start_with(Hello::default()).await
    }

    async fn start_with(hello: Hello) -> Api {
        let hub = FakeHub::start_with(hello);
        let api = Api::without_hub(hub).await;
        api.web.wait_hub("up").await;
        api
    }

    /// Does not wait for the hub, so `hub` may be one that is already stopped.
    async fn without_hub(hub: FakeHub) -> Api {
        Api::configured(hub, |_| {}).await
    }

    async fn configured(hub: FakeHub, edit: impl FnOnce(&mut Value)) -> Api {
        let tokens = tempfile::tempdir().unwrap();
        let file = |name: &str, token: &str| {
            let path = tokens.path().join(name);
            std::fs::write(&path, format!("{token}\n")).unwrap();
            path
        };
        let clients = json!({
            "owner": {"tokenFile": file("owner", OWNER), "scopes": ["read", "control"]},
            "reader": {"tokenFile": file("reader", READER), "scopes": ["read"]},
            "agents": {
                "tokenFile": file("agents", AGENTS),
                "scopes": ["events"],
                "host": "devbox",
                "address": AGENTS_ADDR,
            },
            "laptop-agents": {
                "tokenFile": file("laptop-agents", LAPTOP_AGENTS),
                "scopes": ["events"],
                "host": "laptop",
            },
            "own-agents": {
                "tokenFile": file("own-agents", OWN_AGENTS),
                "scopes": ["events"],
                "host": "testhost",
            },
        });
        let web = Web::start_with(&hub.path, |cfg| {
            cfg["api"] = json!({"listen": "127.0.0.2:0", "clients": clients});
            edit(cfg);
        });
        let addr = web.api_addr().await;
        Api {
            hub,
            web,
            addr,
            _tokens: tokens,
        }
    }

    fn req(&self, method: &str, path: &str, token: &str) -> Req {
        Req::to(self.addr, method, path).set("Authorization", &format!("Bearer {token}"))
    }

    async fn get(&self, path: &str) -> Resp {
        self.req("GET", path, OWNER).send().await
    }

    /// Sends `req`, answers the one action it causes with `reply(rid)`, and
    /// returns that request and the response.
    async fn answered(
        &self,
        req: Req,
        reply: impl FnOnce(u64) -> HubMessage,
    ) -> (HubRequest, Resp) {
        let before = self.hub.requests().len();
        let sent = tokio::spawn(req.send());
        let (conn, hub_req) = self.asked_after(before).await;
        self.hub.send(conn, reply(rid_of(&hub_req)));
        (hub_req, sent.await.unwrap())
    }

    /// The first request recorded after the first `before` that the fake hub does not
    /// answer by itself, with its connection.
    async fn asked_after(&self, before: usize) -> (usize, HubRequest) {
        let started = std::time::Instant::now();
        loop {
            let found = self.hub.requests().into_iter().skip(before).find(|(_, r)| {
                !matches!(
                    r,
                    HubRequest::Hello { .. } | HubRequest::Watch { .. } | HubRequest::List { .. }
                )
            });
            if let Some(found) = found {
                return found;
            }
            assert!(started.elapsed() < WAIT, "no hub request arrived");
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }
}

fn ok(rid: u64) -> HubMessage {
    HubMessage::ok(rid, &json!({}))
}

fn refusal(code: ErrorCode, message: &str) -> impl FnOnce(u64) -> HubMessage {
    let message = message.to_owned();
    move |rid| HubMessage::Err {
        rid: Some(rid),
        sid: None,
        code,
        message,
    }
}

fn rid_of(r: &HubRequest) -> u64 {
    match r {
        HubRequest::AcpOpen { rid, .. }
        | HubRequest::AcpPrompt { rid, .. }
        | HubRequest::AcpSubmitPrompt { rid, .. }
        | HubRequest::AcpPromptReceipt { rid, .. }
        | HubRequest::AcpCancel { rid, .. }
        | HubRequest::AcpPermission { rid, .. }
        | HubRequest::AcpElicitation { rid, .. }
        | HubRequest::AcpSetMode { rid, .. }
        | HubRequest::AcpSetConfigOption { rid, .. }
        | HubRequest::AcpSetTask { rid, .. }
        | HubRequest::AcpSetPolicy { rid, .. }
        | HubRequest::AcpRevive { rid, .. }
        | HubRequest::AcpRemoveWorktree { rid, .. }
        | HubRequest::AcpKill { rid, .. }
        | HubRequest::SessionKill { rid, .. }
        | HubRequest::PtyKill { rid, .. } => *rid,
        other => panic!("no rid in {other:?}"),
    }
}

/// A live ACP Summary of `sid` with nothing outstanding: state `idle`.
fn summary(sid: &str, host: &str) -> Summary {
    Summary {
        sid: sid.into(),
        kind: Kind::Acp,
        host: host.into(),
        created_at: EPOCH,
        updated_at: EPOCH + 1,
        alive: true,
        viewers: 0,
        cwd: "/home/alice/src".into(),
        fault: None,
        pty: None,
        acp: Some(AcpFacts {
            agent: "claude".into(),
            agent_session_id: Some("s-1".into()),
            revivable: true,
            activity: Activity::None,
            pending: Vec::new(),
            last: None,
            head_seq: 3,
            seen_seq: 0,
            title: None,
            brief: None,
            mode_id: Some("default".into()),
            config_options: None,
            managed_worktree: None,
            worker_clone: Some(false),
            task: None,
            policy: None,
        }),
    }
}

fn open_reply(sid: &str, host: &str, new: bool) -> AcpOpenReply {
    AcpOpenReply {
        new,
        summary: summary(sid, host),
        session: AcpSessionInfo::default(),
        head: 3,
        from: 1,
        reset: false,
        config_errors: Vec::new(),
    }
}

#[tokio::test]
async fn a_request_needs_a_clients_token() {
    let api = Api::start().await;
    // (what, the request): each is 401, whether or not the path exists.
    let no_token = |path: &str| Req::to(api.addr, "GET", path);
    let refused = [
        ("no header", no_token("/v1/info")),
        ("no header, no such path", no_token("/v1/nothing")),
        ("no header, outside /v1", no_token("/")),
        (
            "an unknown token",
            api.req("GET", "/v1/info", &"0".repeat(64)),
        ),
        (
            "a token cut short",
            api.req("GET", "/v1/info", &OWNER[..63]),
        ),
        (
            "another scheme",
            no_token("/v1/info").set("Authorization", &format!("Basic {OWNER}")),
        ),
        (
            "two headers",
            api.req("GET", "/v1/info", OWNER)
                .add("Authorization", &format!("Bearer {OWNER}")),
        ),
        (
            "the token as a query",
            no_token(&format!("/v1/info?token={OWNER}")),
        ),
        (
            "the browser's proxy secret",
            no_token("/v1/info").set("X-Workbench-Proxy-Secret", common::SECRET),
        ),
        (
            "a pinned token from another address",
            api.req("POST", "/v1/events", AGENTS).body("{}"),
        ),
    ];
    for (what, req) in refused {
        let res = req.send().await;
        assert_eq!(res.status, 401, "{what}");
        assert_eq!(res.json(), json!({"error": "unauthorized"}), "{what}");
        assert_eq!(res.header("www-authenticate"), Some("Bearer"), "{what}");
        assert_eq!(res.header("cache-control"), Some("no-store"), "{what}");
    }
    // Refusals are logged without the token.
    let log = api.web.wait_log("api request refused", 10).await;
    assert!(!log.contains(OWNER) && !log.contains(AGENTS), "{log}");
    assert!(!log.contains("token="), "the query is not logged: {log}");
}

#[tokio::test]
async fn scopes_paths_and_methods_are_checked_after_the_token() {
    let api = Api::start().await;
    let status = |res: &Resp| (res.status, res.json()["error"].clone());

    // (method, path, token, status, error)
    let table = [
        ("GET", "/v1/info", READER, 200, Value::Null),
        ("POST", "/v1/sessions", READER, 403, json!("forbidden")),
        (
            "POST",
            "/v1/sessions/a/prompt",
            READER,
            403,
            json!("forbidden"),
        ),
        (
            "POST",
            "/v1/sessions/a/config",
            READER,
            403,
            json!("forbidden"),
        ),
        (
            "POST",
            "/v1/sessions/a/task",
            READER,
            403,
            json!("forbidden"),
        ),
        (
            "POST",
            "/v1/sessions/a/policy",
            READER,
            403,
            json!("forbidden"),
        ),
        ("DELETE", "/v1/sessions/a", READER, 403, json!("forbidden")),
        (
            "DELETE",
            "/v1/sessions/a/worktree",
            READER,
            403,
            json!("forbidden"),
        ),
        ("POST", "/v1/events", READER, 403, json!("forbidden")),
        ("POST", "/v1/events", OWNER, 403, json!("forbidden")),
        ("POST", "/v1/usage", READER, 403, json!("forbidden")),
        ("GET", "/v1/usage", OWNER, 405, json!("method not allowed")),
        // The scope comes before the body and the sid.
        (
            "POST",
            "/v1/sessions/a%20b/prompt",
            READER,
            403,
            json!("forbidden"),
        ),
        ("GET", "/v1/nothing", READER, 404, json!("not found")),
        ("GET", "/", READER, 404, json!("not found")),
        ("GET", "/api/info", OWNER, 404, json!("not found")),
        ("PUT", "/v1/info", OWNER, 405, json!("method not allowed")),
        ("GET", "/v1/events", OWNER, 405, json!("method not allowed")),
    ];
    for (method, path, token, want, error) in table {
        let res = api.req(method, path, token).body("{}").send().await;
        assert_eq!(status(&res), (want, error), "{method} {path}");
        assert_eq!(res.header("cache-control"), Some("no-store"), "{path}");
        assert_eq!(res.header("x-content-type-options"), Some("nosniff"));
        assert_eq!(res.header("referrer-policy"), Some("no-referrer"));
        assert_eq!(res.header("access-control-allow-origin"), None);
    }

    // The events client: its own address only, and nothing but events.
    let from_agents = |method: &str, path: &str| api.req(method, path, AGENTS).from(AGENTS_ADDR);
    assert_eq!(from_agents("GET", "/v1/info").send().await.status, 403);
    assert_eq!(from_agents("GET", "/v1/observed").send().await.status, 403);
    assert_eq!(
        from_agents("POST", "/v1/sessions/a/policy")
            .body(r#"{"policy":{"rules":[]}}"#)
            .send()
            .await
            .status,
        403
    );
    assert_eq!(
        from_agents("GET", "/v1/sessions/a").send().await.status,
        403
    );
    assert_eq!(
        from_agents("GET", "/v1/sessions/a/events")
            .send()
            .await
            .status,
        403
    );

    // The browser's listener knows nothing of /v1, with or without a token.
    let res = api.web.req("GET", "/v1/info").send().await;
    assert_eq!(res.status, 404);
    let res = Req::to(api.web.addr, "GET", "/v1/info")
        .set("Authorization", &format!("Bearer {OWNER}"))
        .send()
        .await;
    assert_ne!(res.status, 200);
}

#[tokio::test]
async fn info_and_sessions_are_the_hubs() {
    let hello = Hello {
        agents: vec![Agent {
            name: "claude".into(),
            label: "Claude".into(),
        }],
        hosts: vec![Host {
            name: "laptop".into(),
            agents: vec![Agent {
                name: "pi".into(),
                label: "pi".into(),
            }],
        }],
        ..Hello::default()
    };
    let hub = FakeHub::start_with(hello);
    let mut agent = summary("a1", "testhost");
    agent.acp.as_mut().unwrap().task = Some("workbench#44".into());
    hub.set_sessions(vec![agent, pty_summary("p1", EPOCH, true, false)]);
    let api = Api::without_hub(hub).await;
    api.web.wait_hub("up").await;

    let info = api.get("/v1/info").await.json();
    assert_eq!(info["host"], "testhost");
    assert_eq!(info["hub"]["status"], "up");
    assert_eq!(info["promptDelivery"], "idempotency-key-v1");
    assert_eq!(info["clones"], false);
    assert_eq!(
        info["agents"],
        json!([{"name": "claude", "label": "Claude"}])
    );
    assert_eq!(
        info["hosts"],
        json!([{"name": "laptop", "agents": [{"name": "pi", "label": "pi"}]}])
    );

    let list = api.get("/v1/sessions").await.json();
    assert_eq!(list["host"], "testhost");
    let sids: Vec<&str> = list["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["sid"].as_str().unwrap())
        .collect();
    assert_eq!(sids, ["a1", "p1"]);
    assert_eq!(list["sessions"][0]["state"], "idle");
    assert_eq!(list["sessions"][0]["acp"]["task"], "workbench#44");

    let one = api.get("/v1/sessions/a1").await;
    assert_eq!(one.status, 200);
    assert_eq!(one.json()["acp"]["agent"], "claude");
    assert_eq!(one.json()["acp"]["task"], "workbench#44");
    assert_eq!(one.json()["state"], "idle");
    let res = api.get("/v1/sessions/nope").await;
    assert_eq!(
        (res.status, res.json()),
        (404, json!({"error": "no session nope"}))
    );
    let res = api.get("/v1/sessions/a%20b").await;
    assert_eq!((res.status, res.json()), (400, json!({"error": "bad id"})));

    api.hub.reply_next_capture(Ok("$ make\nok\n"));
    let res = api.get("/v1/sessions/p1/capture?lines=5").await;
    assert_eq!(res.json(), json!({"sid": "p1", "text": "$ make\nok\n"}));
    api.hub
        .reply_next_capture(Err((ErrorCode::KindMismatch, "a1 is not a pty")));
    let res = api.get("/v1/sessions/a1/capture").await;
    assert_eq!(res.status, 409);
    assert_eq!(
        res.json(),
        json!({"error": "a1 is not a pty", "code": "kind_mismatch"})
    );
}

#[tokio::test]
async fn worker_git_metadata_uses_only_the_hubs_record() {
    use rustix::fs::inotify::{self, CreateFlags, WatchFlags};
    use std::{fs, os::unix::fs::symlink, time::Duration};

    let tmp = tempfile::tempdir().unwrap();
    let clone = tmp.path().join("worker");
    fs::create_dir_all(clone.join(".git")).unwrap();
    let private = tmp.path().join("owner-only");
    fs::write(&private, "ref: refs/heads/secret\n").unwrap();
    symlink(&private, clone.join(".git/HEAD")).unwrap();
    let watch = inotify::init(CreateFlags::NONBLOCK | CreateFlags::CLOEXEC).unwrap();
    inotify::add_watch(&watch, &private, WatchFlags::OPEN).unwrap();

    let mut worker = summary("worker", "testhost");
    worker.cwd = clone.to_str().unwrap().to_owned();
    let facts = worker.acp.as_mut().unwrap();
    facts.worker_clone = Some(true);
    facts.managed_worktree = Some(ManagedWorktree {
        path: worker.cwd.clone(),
        main_root: "/owner/project".into(),
        branch: "topic".into(),
    });

    // A PTY populates the cache. Even without a checkout record a worker with
    // that exact cwd must not borrow the PTY's cached branch.
    let owner = tmp.path().join("owner");
    fs::create_dir_all(owner.join(".git")).unwrap();
    fs::write(owner.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    let mut pty = pty_summary("pty", EPOCH, true, false);
    pty.cwd = owner.to_str().unwrap().to_owned();
    let mut removed = worker.clone();
    removed.sid = "removed".into();
    removed.cwd = pty.cwd.clone();
    removed.acp.as_mut().unwrap().managed_worktree = None;
    let mut legacy = removed.clone();
    legacy.sid = "legacy".into();
    legacy.acp.as_mut().unwrap().worker_clone = None;
    let hub = FakeHub::start();
    hub.set_sessions(vec![worker, removed, legacy, pty]);
    let api = Api::without_hub(hub).await;
    api.web.wait_hub("up").await;
    timeout(WAIT, async {
        while api.get("/v1/sessions/pty").await.json()["branch"] != "main" {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("local discovery did not run");
    let active = api.get("/v1/sessions/worker").await.json();
    assert_eq!(active["repoRoot"], "/owner/project");
    assert_eq!(active["repo"], "project");
    assert_eq!(active["branch"], "topic");
    assert_eq!(active["projectRoot"], clone.to_str().unwrap());
    assert_eq!(active["worktree"], Value::Null);
    let removed = api.get("/v1/sessions/removed").await.json();
    assert_eq!(removed["acp"]["workerClone"], true);
    for field in ["repoRoot", "repo", "branch", "projectRoot", "worktree"] {
        assert_eq!(removed[field], Value::Null, "{field}");
    }
    let legacy = api.get("/v1/sessions/legacy").await.json();
    assert!(legacy["acp"].get("workerClone").is_none());
    assert_eq!(legacy["branch"], Value::Null);
    assert_eq!(
        rustix::io::read(&watch, &mut [0u8; 128][..]),
        Err(rustix::io::Errno::AGAIN),
        "the web process opened a worker-controlled symlink"
    );
}

/// `API_CONNS_MAX`: the connections the API holds at a time.
const CONNS_MAX: usize = 256;

#[tokio::test]
async fn idle_connections_fill_the_api_and_nothing_else() {
    let api = Api::start().await;
    let mut idle = Vec::new();
    for _ in 0..CONNS_MAX {
        idle.push(TcpStream::connect(api.addr).await.unwrap());
    }
    // The first of them does answer, so all of them are held.
    let first = &mut idle[0];
    let head = format!("GET /v1/info HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {OWNER}\r\n\r\n");
    first.write_all(head.as_bytes()).await.unwrap();
    let mut buf = [0; 12];
    timeout(WAIT, first.read_exact(&mut buf))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&buf, b"HTTP/1.1 200");

    // One more waits, and meanwhile the browser's listener answers.
    let mut waiting = tokio::spawn(api.req("GET", "/v1/info", OWNER).send());
    let early = timeout(std::time::Duration::from_millis(300), &mut waiting).await;
    assert!(early.is_err(), "a connection over the cap was served");
    assert_eq!(api.web.req("GET", "/api/info").send().await.status, 200);

    // It is served once another connection ends.
    idle.pop();
    assert_eq!(timeout(WAIT, waiting).await.unwrap().unwrap().status, 200);
}

#[tokio::test]
async fn without_a_hub_the_hubs_endpoints_are_503() {
    let hub = FakeHub::start();
    hub.stop();
    let api = Api::without_hub(hub).await;
    let info = api.get("/v1/info").await;
    assert_eq!(info.status, 200);
    assert_eq!(info.json()["hub"]["status"], "down");
    assert_eq!(info.json()["agents"], json!([]));
    assert_eq!(info.json()["hosts"], json!([]));
    assert!(info.json().get("promptDelivery").is_none());
    for (method, path) in [
        ("GET", "/v1/sessions"),
        ("GET", "/v1/sessions/a1"),
        ("GET", "/v1/sessions/a1/events"),
        ("GET", "/v1/sessions/a1/capture"),
        ("GET", "/v1/sessions/a1/epochs/7/prompt_receipts/key-1"),
        ("POST", "/v1/sessions/a1/cancel"),
        ("POST", "/v1/sessions/a1/epochs/7/cancel"),
        ("DELETE", "/v1/sessions/a1"),
        ("DELETE", "/v1/sessions/a1/epochs/7"),
        ("DELETE", "/v1/sessions/a1/worktree"),
    ] {
        let res = api.req(method, path, OWNER).send().await;
        assert_eq!(res.status, 503, "{method} {path}");
        assert_eq!(res.json(), json!({"error": "hub unavailable"}), "{path}");
    }
    let body = json!({"agent": "claude", "cwd": "/home/alice"}).to_string();
    let res = api
        .req("POST", "/v1/sessions", OWNER)
        .body(body)
        .send()
        .await;
    assert_eq!(res.status, 503);
    // The observed sessions do not need the hub.
    assert_eq!(api.get("/v1/observed").await.status, 200);
}

#[tokio::test]
async fn a_post_starts_an_agent() {
    let hello = Hello {
        hosts: vec![Host {
            name: "laptop".into(),
            agents: Vec::new(),
        }],
        ..Hello::default()
    };
    let api = Api::start_with(hello).await;
    let post = |body: Value| {
        api.req("POST", "/v1/sessions", OWNER)
            .body(body.to_string())
    };

    // A sid of the API's own, on the hub's host.
    let req = post(json!({"agent": "claude", "cwd": "/home/alice/src"}));
    let mut sid = String::new();
    let (hub_req, res) = api
        .answered(req, |rid| {
            HubMessage::ok(rid, &open_reply("api_0", "testhost", true))
        })
        .await;
    let HubRequest::AcpOpen {
        sid: asked,
        since,
        epoch,
        spawn,
        ..
    } = hub_req
    else {
        panic!("{hub_req:?}");
    };
    sid.push_str(&asked);
    assert!(sid.starts_with("api_") && sid.len() == 20, "{sid}");
    assert_eq!((since, epoch), (0, None));
    assert_eq!(
        spawn,
        Some(SpawnAcp {
            agent: "claude".into(),
            cwd: "/home/alice/src".into(),
            host: None,
            config: Vec::new(),
            worktree: None,
            task: None,
            fork: None,
            first_prompt_mode: None,
            policy: None,
        })
    );
    assert_eq!(res.status, 201);
    assert_eq!(res.json()["sid"], sid.as_str());
    assert_eq!(res.json()["session"]["state"], "idle");

    // The hub's own host is the same as none; a host of its hello is passed on.
    for (host, sent) in [("testhost", None), ("laptop", Some("laptop"))] {
        let req = post(json!({"agent": "claude", "cwd": "/srv/x", "host": host, "sid": "mine"}));
        let (hub_req, res) = api
            .answered(req, |rid| {
                HubMessage::ok(rid, &open_reply("mine", host, true))
            })
            .await;
        let HubRequest::AcpOpen { sid, spawn, .. } = hub_req else {
            panic!("{hub_req:?}");
        };
        assert_eq!(sid, "mine");
        assert_eq!(spawn.unwrap().host.as_deref(), sent, "{host}");
        assert_eq!(res.status, 201);
        assert_eq!(res.json()["session"]["host"], host);
    }

    // A session that exists is left alone.
    let req = post(json!({"agent": "claude", "cwd": "/srv/x", "sid": "mine"}));
    let (_, res) = api
        .answered(req, |rid| {
            HubMessage::ok(rid, &open_reply("mine", "testhost", false))
        })
        .await;
    assert_eq!(
        (res.status, res.json()),
        (409, json!({"error": "session exists"}))
    );

    // The hub's refusals keep their code.
    let req = post(json!({"agent": "nope", "cwd": "/srv/x"}));
    let (_, res) = api
        .answered(req, refusal(ErrorCode::UnknownAgent, "no agent nope"))
        .await;
    assert_eq!(res.status, 400);
    assert_eq!(
        res.json(),
        json!({"error": "no agent nope", "code": "unknown_agent"})
    );
    let req = post(json!({"agent": "claude", "cwd": "/srv/x"}));
    let (_, res) = api
        .answered(req, refusal(ErrorCode::SpawnFailed, "exec failed"))
        .await;
    assert_eq!(res.status, 502);
    assert_eq!(res.json()["code"], "spawn_failed");

    // Refused before the hub is asked.
    let asked = api.hub.requests().len();
    let bad = [
        (
            json!({"agent": "claude", "cwd": "/x", "host": "desktop"}),
            "no host desktop",
        ),
        (
            json!({"agent": "claude", "cwd": "/x", "sid": "a b"}),
            "bad id",
        ),
        (json!({"agent": "claude"}), "bad body"),
        (
            json!({"agent": "claude", "cwd": "/x", "argv": ["sh"]}),
            "bad body",
        ),
        (json!([]), "bad body"),
        (
            json!({"agent": "claude", "cwd": "/x", "config": []}),
            "bad body",
        ),
    ];
    for (body, error) in bad {
        let res = post(body.clone()).send().await;
        assert_eq!(
            (res.status, res.json()),
            (400, json!({"error": error})),
            "{body}"
        );
    }
    let res = api
        .req("POST", "/v1/sessions", OWNER)
        .body("{")
        .send()
        .await;
    assert_eq!(res.status, 400);
    let acp = api.hub.requests().into_iter().skip(asked);
    assert!(
        acp.into_iter()
            .all(|(_, r)| matches!(r, HubRequest::Hello { .. })),
        "a refused request reached the hub"
    );
}

#[tokio::test]
async fn worktree_spawns_pass_names_and_return_the_hubs_record() {
    let api = Api::start().await;
    let branch = "feature/a";
    let main_root = "/srv/project";
    let path = "/srv/project-wt/feature-a";
    for (host, base) in [(None, None), (Some("testhost"), Some("origin/main"))] {
        let mut body = json!({
            "agent": "claude", "cwd": "/srv/project/subdir", "sid": "mine",
            "worktree": {"branch": branch}
        });
        if let Some(host) = host {
            body["host"] = json!(host);
        }
        if let Some(base) = base {
            body["worktree"]["base"] = json!(base);
        }
        let req = api
            .req("POST", "/v1/sessions", OWNER)
            .body(body.to_string());
        let (asked, res) = api
            .answered(req, |rid| {
                let mut reply = open_reply("mine", "testhost", true);
                reply.summary.cwd = path.into();
                reply.summary.acp.as_mut().unwrap().managed_worktree = Some(ManagedWorktree {
                    path: path.into(),
                    branch: branch.into(),
                    main_root: main_root.into(),
                });
                HubMessage::ok(rid, &reply)
            })
            .await;
        let HubRequest::AcpOpen {
            spawn: Some(spawn), ..
        } = asked
        else {
            panic!("{asked:?}");
        };
        assert_eq!(spawn.host, None);
        assert_eq!(spawn.cwd, "/srv/project/subdir");
        assert_eq!(
            spawn.worktree,
            Some(WorktreeRequest {
                branch: branch.into(),
                base: base.map(str::to_owned)
            })
        );
        assert_eq!(res.status, 201);
        let session = &res.json()["session"];
        assert_eq!(session["cwd"], path);
        assert_eq!(
            session["acp"]["managedWorktree"],
            json!({"path": path, "branch": branch, "mainRoot": main_root})
        );
        // The separate, derived top-level field is still present, null when uncached.
        assert_eq!(session.get("worktree"), Some(&Value::Null));
    }
    let req = api.req("POST", "/v1/sessions", OWNER).body(
        json!({"agent": "claude", "cwd": main_root, "worktree": {"branch": branch}}).to_string(),
    );
    let (_, res) = api
        .answered(
            req,
            refusal(ErrorCode::Conflict, "branch already checked out"),
        )
        .await;
    assert_eq!(res.status, 409);
    assert_eq!(
        res.json(),
        json!({"error": "branch already checked out", "code": "conflict"})
    );
}

#[tokio::test]
async fn worktree_actions_require_the_current_hubs_capability() {
    for advertised in [None, Some(false)] {
        let api = Api::start_with(Hello {
            acp_worktree: advertised,
            ..Hello::default()
        })
        .await;
        let post = |body: Value| {
            api.req("POST", "/v1/sessions", OWNER)
                .body(body.to_string())
        };
        for req in [
            post(json!({"agent": "claude", "cwd": "/x", "worktree": {"branch": "topic"}})),
            api.req("DELETE", "/v1/sessions/a/worktree", OWNER),
        ] {
            let res = req.send().await;
            assert_eq!(res.status, 400);
            assert_eq!(
                res.json()["error"],
                "hub does not support managed worktrees"
            );
        }
        assert!(
            api.hub
                .requests()
                .iter()
                .all(|(_, r)| matches!(r, HubRequest::Hello { .. } | HubRequest::Watch { .. }))
        );
        // A hub without worktrees can still start an ordinary session.
        let (asked, res) = api
            .answered(
                post(json!({"agent": "claude", "cwd": "/x", "sid": "a"})),
                |rid| HubMessage::ok(rid, &open_reply("a", "testhost", true)),
            )
            .await;
        assert!(matches!(
            asked,
            HubRequest::AcpOpen {
                spawn: Some(SpawnAcp { worktree: None, .. }),
                ..
            }
        ));
        assert_eq!(res.status, 201);
        assert!(
            res.json()["session"]["acp"]
                .get("managedWorktree")
                .is_none()
        );
    }
}

#[tokio::test]
async fn invalid_and_remote_worktree_spawns_are_not_sent() {
    let api = Api::start_with(Hello {
        hosts: vec![Host {
            name: "laptop".into(),
            agents: Vec::new(),
        }],
        ..Hello::default()
    })
    .await;
    let post = |body: Value| {
        api.req("POST", "/v1/sessions", OWNER)
            .body(body.to_string())
    };
    for worktree in [
        Value::Null,
        json!("topic"),
        json!(["topic", "main"]),
        json!({}),
        json!({"branch": 1}),
        json!({"branch": "topic", "base": null}),
        json!({"branch": "topic", "path": "/caller/path"}),
    ] {
        let res = post(json!({"agent": "claude", "cwd": "/x", "worktree": worktree}))
            .send()
            .await;
        assert_eq!(
            (res.status, res.json()),
            (400, json!({"error": "bad body"})),
            "{worktree}"
        );
    }
    for worktree in [
        json!({"branch": "-bad"}),
        json!({"branch": "topic", "base": "a..b"}),
    ] {
        let res = post(json!({"agent": "claude", "cwd": "/x", "worktree": worktree}))
            .send()
            .await;
        assert_eq!(res.status, 400, "{worktree}");
        assert_eq!(res.json()["code"], "bad_request");
    }
    let res = post(json!({
        "agent": "claude", "cwd": "/x", "host": "laptop", "worktree": {"branch": "topic"}
    }))
    .send()
    .await;
    assert_eq!(res.status, 400);
    assert_eq!(
        res.json()["error"],
        "managed worktrees require a local host"
    );
    assert!(
        api.hub
            .requests()
            .iter()
            .all(|(_, r)| matches!(r, HubRequest::Hello { .. } | HubRequest::Watch { .. }))
    );
}

#[tokio::test]
async fn startup_configuration_requires_the_hubs_advertised_support() {
    let api = Api::start_with(Hello {
        acp_config: None,
        ..Hello::default()
    })
    .await;
    let before = api.hub.requests().len();
    let res = api
        .req("POST", "/v1/sessions", OWNER)
        .body(
            json!({"agent": "claude", "cwd": "/x", "sid": "old",
                     "config": {"model": "large"}})
            .to_string(),
        )
        .send()
        .await;
    assert_eq!(
        (res.status, res.json()),
        (
            400,
            json!({
                "error": "hub does not support session configuration"
            })
        )
    );
    assert!(
        api.hub
            .requests()
            .into_iter()
            .skip(before)
            .all(|(_, r)| matches!(r, HubRequest::Hello { .. }))
    );

    for config in [None, Some(json!({}))] {
        let mut body = json!({"agent": "claude", "cwd": "/x", "sid": "old"});
        if let Some(config) = config {
            body["config"] = config;
        }
        let (_, res) = api
            .answered(
                api.req("POST", "/v1/sessions", OWNER)
                    .body(body.to_string()),
                |rid| HubMessage::ok(rid, &open_reply("old", "testhost", true)),
            )
            .await;
        assert_eq!(res.status, 201);
        assert_eq!(res.json()["configErrors"], json!([]));
    }
}

#[tokio::test]
async fn task_references_are_normalized_on_create_set_and_clear() {
    let api = Api::start().await;
    let req = api.req("POST", "/v1/sessions", OWNER).body(
        json!({"agent": "claude", "cwd": "/x", "sid": "mine", "task": "  workbench#44  "})
            .to_string(),
    );
    let (request, res) = api
        .answered(req, |rid| {
            let mut reply = open_reply("mine", "testhost", true);
            reply.summary.acp.as_mut().unwrap().task = Some("workbench#44".into());
            HubMessage::ok(rid, &reply)
        })
        .await;
    let HubRequest::AcpOpen {
        spawn: Some(spawn), ..
    } = request
    else {
        panic!("{request:?}");
    };
    assert_eq!(spawn.task.as_deref(), Some("workbench#44"));
    assert_eq!(res.status, 201);
    assert_eq!(res.json()["session"]["acp"]["task"], "workbench#44");

    for (task, expected) in [
        (json!("  issue 45  "), Some("issue 45")),
        (json!("   "), None),
        (json!(""), None),
        (Value::Null, None),
    ] {
        let req = api
            .req("POST", "/v1/sessions/mine/task", OWNER)
            .body(json!({"task": task}).to_string());
        let (request, res) = api.answered(req, ok).await;
        assert_eq!(
            request,
            HubRequest::AcpSetTask {
                rid: 1,
                sid: "mine".into(),
                task: expected.map(str::to_owned),
            }
        );
        assert_eq!((res.status, res.json()), (200, json!({})));
    }

    for (sid, code, status) in [
        ("gone", ErrorCode::NotFound, 404),
        ("pty", ErrorCode::KindMismatch, 409),
    ] {
        let req = api
            .req("POST", &format!("/v1/sessions/{sid}/task"), OWNER)
            .body(r#"{"task":"issue 45"}"#);
        let (_, res) = api.answered(req, refusal(code, "refused")).await;
        assert_eq!(res.status, status);
        assert_eq!(res.json(), json!({"error": "refused", "code": code}));
    }
}

#[tokio::test]
async fn invalid_task_references_do_not_reach_the_hub() {
    let api = Api::start().await;
    let before = api.hub.requests().len();
    for task in [
        json!(false),
        json!(["issue 44"]),
        json!("é".repeat(257)),
        json!("\nissue 44"),
        json!("issue\u{7f}44"),
        json!("https://example.test/\u{202e}44"),
    ] {
        for (path, body) in [
            (
                "/v1/sessions",
                json!({"agent": "claude", "cwd": "/x", "task": task}),
            ),
            ("/v1/sessions/mine/task", json!({"task": task})),
        ] {
            let req = api.req("POST", path, OWNER).body(body.to_string());
            assert_eq!(req.send().await.status, 400, "{path} {body}");
        }
    }
    for body in [json!({}), json!([null]), json!({"task": null, "extra": 1})] {
        let req = api
            .req("POST", "/v1/sessions/mine/task", OWNER)
            .body(body.to_string());
        assert_eq!(req.send().await.status, 400, "{body}");
    }
    assert_eq!(api.hub.requests().len(), before);
}

#[tokio::test]
async fn tasks_require_support_on_the_connection_used_for_the_request() {
    let api = Api::start().await; // Control's hello advertised acpTask.
    for acp_task in [None, Some(false)] {
        api.hub.set_hello(Hello {
            acp_task,
            ..Hello::default()
        });
        let before = api.hub.requests().len();
        for (path, body) in [
            (
                "/v1/sessions",
                json!({"agent": "claude", "cwd": "/x", "task": "issue 44"}),
            ),
            ("/v1/sessions/mine/task", json!({"task": "issue 44"})),
            ("/v1/sessions/mine/task", json!({"task": null})),
            ("/v1/sessions/mine/task", json!({"task": "   "})),
        ] {
            let res = api
                .req("POST", path, OWNER)
                .body(body.to_string())
                .send()
                .await;
            assert_eq!(
                (res.status, res.json()),
                (400, json!({"error": "hub does not support session tasks"}))
            );
        }
        assert!(
            api.hub
                .requests()
                .into_iter()
                .skip(before)
                .all(|(_, r)| matches!(r, HubRequest::Hello { .. }))
        );
    }

    // With no initial reference there is no feature to require.
    for task in [None, Some(Value::Null), Some(json!("  "))] {
        let mut body = json!({"agent": "claude", "cwd": "/x", "sid": "mine"});
        if let Some(task) = task {
            body["task"] = task;
        }
        let (request, res) = api
            .answered(
                api.req("POST", "/v1/sessions", OWNER)
                    .body(body.to_string()),
                |rid| HubMessage::ok(rid, &open_reply("mine", "testhost", true)),
            )
            .await;
        assert!(matches!(request, HubRequest::AcpOpen { spawn: Some(s), .. } if s.task.is_none()));
        assert_eq!(res.status, 201);
        assert!(res.json()["session"]["acp"].get("task").is_none());
    }
}

#[tokio::test]
async fn a_hub_that_lists_no_hosts_is_never_asked_for_one() {
    let api = Api::start().await;
    let body = json!({"agent": "claude", "cwd": "/x", "host": "laptop"}).to_string();
    let res = api
        .req("POST", "/v1/sessions", OWNER)
        .body(body)
        .send()
        .await;
    assert_eq!(
        (res.status, res.json()),
        (400, json!({"error": "no host laptop"}))
    );
}

#[tokio::test]
async fn actions_are_the_hubs_requests() {
    let hub = FakeHub::start_with(Hello {
        session_action_epoch: None,
        prompt_receipts: None,
        ..Hello::default()
    });
    hub.set_sessions(vec![
        summary("a1", "testhost"),
        pty_summary("p1", EPOCH, true, false),
    ]);
    let api = Api::without_hub(hub).await;
    api.web.wait_hub("up").await;
    assert!(
        api.get("/v1/info")
            .await
            .json()
            .get("promptDelivery")
            .is_none()
    );

    let sid = || "a1".to_owned();
    let outcome = json!({"outcome": "selected", "optionId": "allow"});
    let response = json!({"action": "accept", "content": {"name": "x"}});
    let blocks = json!([{"type": "text", "text": "a"}, {"type": "resource_link", "uri": "file:///x", "name": "x"}]);
    // (method, path, body, the hub request it becomes without its rid)
    let table: Vec<(&str, &str, Value, HubRequest)> = vec![
        (
            "POST",
            "/v1/sessions/a1/prompt",
            json!({"text": "run the tests"}),
            HubRequest::AcpPrompt {
                rid: 1,
                sid: sid(),
                epoch: None,
                prompt: vec![json!({"type": "text", "text": "run the tests"})],
            },
        ),
        (
            "POST",
            "/v1/sessions/a1/prompt",
            json!({"blocks": blocks}),
            HubRequest::AcpPrompt {
                rid: 1,
                sid: sid(),
                epoch: None,
                prompt: blocks.as_array().unwrap().clone(),
            },
        ),
        (
            "POST",
            "/v1/sessions/a1/cancel",
            Value::Null,
            HubRequest::AcpCancel {
                rid: 1,
                sid: sid(),
                epoch: None,
            },
        ),
        (
            "POST",
            "/v1/sessions/a1/permission",
            json!({"req": 7, "epoch": EPOCH, "outcome": outcome}),
            HubRequest::AcpPermission {
                rid: 1,
                sid: sid(),
                req: 7,
                epoch: EPOCH,
                outcome: outcome.clone(),
            },
        ),
        (
            "POST",
            "/v1/sessions/a1/elicitation",
            json!({"req": 8, "epoch": EPOCH, "response": response}),
            HubRequest::AcpElicitation {
                rid: 1,
                sid: sid(),
                req: 8,
                epoch: EPOCH,
                response: response.clone(),
            },
        ),
        (
            "POST",
            "/v1/sessions/a1/mode",
            json!({"modeId": "plan"}),
            HubRequest::AcpSetMode {
                rid: 1,
                sid: sid(),
                epoch: None,
                mode_id: "plan".into(),
            },
        ),
        (
            "POST",
            "/v1/sessions/a1/revive",
            Value::Null,
            HubRequest::AcpRevive {
                rid: 1,
                sid: sid(),
                epoch: None,
            },
        ),
        (
            "DELETE",
            "/v1/sessions/a1/worktree",
            Value::Null,
            HubRequest::AcpRemoveWorktree { rid: 1, sid: sid() },
        ),
        (
            "DELETE",
            "/v1/sessions/a1",
            Value::Null,
            HubRequest::AcpKill {
                rid: 1,
                sid: sid(),
                epoch: None,
                forget: true,
                idle: false,
            },
        ),
        (
            "DELETE",
            "/v1/sessions/a1?forget=false",
            Value::Null,
            HubRequest::AcpKill {
                rid: 1,
                sid: sid(),
                epoch: None,
                forget: false,
                idle: false,
            },
        ),
    ];
    for (method, path, body, want) in table {
        let body = match body {
            Value::Null => String::new(),
            body => body.to_string(),
        };
        let req = api.req(method, path, OWNER).body(body);
        let (hub_req, res) = api.answered(req, ok).await;
        assert_eq!(hub_req, want, "{method} {path}");
        assert_eq!(
            (res.status, res.json()),
            (200, json!({})),
            "{method} {path}"
        );
    }

    // A PTY session is ended as one. The fake hub answers `pty.kill` itself.
    let res = api.req("DELETE", "/v1/sessions/p1", OWNER).send().await;
    assert_eq!((res.status, res.json()), (200, json!({})));
    let (_, kill) = api
        .hub
        .wait_for(|r| matches!(r, HubRequest::PtyKill { .. }))
        .await;
    assert_eq!(
        kill,
        HubRequest::PtyKill {
            rid: 1,
            sid: "p1".into(),
            epoch: None,
            forget: true
        }
    );
    // An unpublished sid can be an in-flight worktree creation: ask its actor.
    let req = api.req("DELETE", "/v1/sessions/nope", OWNER);
    let (kill, res) = api
        .answered(req, refusal(ErrorCode::NotFound, "no session nope"))
        .await;
    assert!(matches!(kill, HubRequest::AcpKill { sid, .. } if sid == "nope"));
    assert_eq!(res.status, 404);

    // The hub's refusal, with its code and the status of §3.8.1.
    let req = api
        .req("POST", "/v1/sessions/a1/prompt", OWNER)
        .body(json!({"text": "again"}).to_string());
    let (_, res) = api
        .answered(req, refusal(ErrorCode::Busy, "a turn is running"))
        .await;
    assert_eq!(res.status, 409);
    assert_eq!(
        res.json(),
        json!({"error": "a turn is running", "code": "busy"})
    );
    for (code, status, message) in [
        (ErrorCode::Conflict, 409, "worktree is not clean"),
        (ErrorCode::NotFound, 404, "no managed worktree"),
    ] {
        let req = api.req("DELETE", "/v1/sessions/a1/worktree", OWNER);
        let (_, res) = api.answered(req, refusal(code, message)).await;
        assert_eq!(res.status, status);
        assert_eq!(res.json(), json!({"code": code, "error": message}));
    }

    // Bodies that are not what the endpoint takes never reach the hub.
    let asked = api.hub.requests().len();
    let bad = [
        ("/v1/sessions/a1/prompt", json!({})),
        ("/v1/sessions/a1/prompt", json!({"text": "a", "blocks": []})),
        ("/v1/sessions/a1/prompt", json!({"text": 1})),
        (
            "/v1/sessions/a1/prompt",
            json!({"text": "a", "epoch": null}),
        ),
        (
            "/v1/sessions/a1/permission",
            json!({"req": 7, "outcome": {}}),
        ),
        (
            "/v1/sessions/a1/permission",
            json!({"req": "7", "epoch": 1, "outcome": {}}),
        ),
        ("/v1/sessions/a1/elicitation", json!({"req": 8, "epoch": 1})),
        ("/v1/sessions/a1/mode", json!({"mode_id": "plan"})),
        (
            "/v1/sessions/a1/mode",
            json!({"modeId": "plan", "epoch": null}),
        ),
        ("/v1/sessions/a1/config", json!({"value": "other"})),
        (
            "/v1/sessions/a1/config",
            json!({"id": "model", "value": "other", "extra": 1}),
        ),
        (
            "/v1/sessions/a1/config",
            json!({"id": "model", "value": "other", "epoch": null}),
        ),
        ("/v1/sessions/a%2Fb/cancel", json!({})),
    ];
    for (path, body) in bad {
        let res = api
            .req("POST", path, OWNER)
            .body(body.to_string())
            .send()
            .await;
        assert_eq!(res.status, 400, "{path} {body}");
    }
    for (method, path) in [
        ("DELETE", "/v1/sessions/a1?forget=yes"),
        ("DELETE", "/v1/sessions/a1?epoch="),
        ("POST", "/v1/sessions/a1/cancel?epoch=-1"),
    ] {
        let res = api.req(method, path, OWNER).send().await;
        assert_eq!(
            (res.status, res.json()),
            (400, json!({"error": "bad query"}))
        );
    }
    assert!(
        api.hub
            .requests()
            .into_iter()
            .skip(asked)
            .all(|(_, r)| matches!(r, HubRequest::Hello { .. })),
        "a refused request reached the hub"
    );
}

const PROMPT_PATH: &str = "/v1/sessions/a1/prompt";
const RECEIPT_PATH: &str = "/v1/sessions/a1/epochs/7/prompt_receipts/key-1";
const KEYED_PROMPT_BODY: &str = r#"{"text":"go","epoch":7,"submissionId":"key-1"}"#;
const MAX_PROMPT_EPOCH: u64 = 9_007_199_254_740_991;

#[tokio::test]
async fn keyed_prompts_preserve_content_and_hub_errors() {
    let api = action_epoch_api().await;
    let longest_id = format!("{}_-", "x".repeat(62));
    for (submission_id, epoch, content) in [
        (
            longest_id.as_str(),
            MAX_PROMPT_EPOCH,
            json!({"text": " run\n"}),
        ),
        (
            "0",
            0,
            json!({"blocks": [
                {"type": "text", "text": "first"},
                {"type": "resource_link", "uri": "file:///x", "name": "x"},
                {"type": "text", "text": "last"}
            ]}),
        ),
    ] {
        let mut body = content.clone();
        body["epoch"] = json!(epoch);
        body["submissionId"] = json!(submission_id);
        let req = api.req("POST", PROMPT_PATH, OWNER).body(body.to_string());
        let (hub_req, res) = api.answered(req, ok).await;
        assert_eq!((res.status, res.json()), (200, json!({})));
        assert_eq!(
            serde_json::to_value(hub_req).unwrap(),
            json!({
                "t": "acp.submit_prompt",
                "rid": 1,
                "sid": "a1",
                "epoch": epoch,
                "submissionId": submission_id,
                "content": content,
            })
        );
    }

    for (code, status, wire_code) in [
        (ErrorCode::IdConflict, 409, "id_conflict"),
        (ErrorCode::Stale, 409, "stale"),
        (ErrorCode::ReceiptUnavailable, 503, "receipt_unavailable"),
    ] {
        let req = api.req("POST", PROMPT_PATH, OWNER).body(KEYED_PROMPT_BODY);
        let (_, res) = api.answered(req, refusal(code, "refused")).await;
        assert_eq!(
            (res.status, res.json()),
            (status, json!({"error": "refused", "code": wire_code}))
        );
    }
}

#[tokio::test]
async fn prompt_receipts_distinguish_acceptance_absence_and_unavailability() {
    let api = Api::start().await;
    for (submission_id, epoch, accepted) in
        [("key-1", 7, true), ("unknown", MAX_PROMPT_EPOCH, false)]
    {
        let path = format!("/v1/sessions/a1/epochs/{epoch}/prompt_receipts/{submission_id}");
        let (hub_req, res) = api
            .answered(api.req("GET", &path, OWNER), |rid| {
                HubMessage::ok(rid, &json!({"accepted": accepted}))
            })
            .await;
        assert_eq!(
            (res.status, res.json()),
            (200, json!({"accepted": accepted}))
        );
        assert_eq!(
            serde_json::to_value(hub_req).unwrap(),
            json!({
                "t": "acp.prompt_receipt",
                "rid": 1,
                "sid": "a1",
                "epoch": epoch,
                "submissionId": submission_id,
            })
        );
    }

    let (_, res) = api
        .answered(
            api.req("GET", RECEIPT_PATH, OWNER),
            refusal(ErrorCode::ReceiptUnavailable, "receipt is unavailable"),
        )
        .await;
    assert_eq!(
        (res.status, res.json()),
        (
            503,
            json!({"error": "receipt is unavailable", "code": "receipt_unavailable"})
        )
    );
}

#[tokio::test]
async fn keyed_prompt_routes_authorize_and_validate_before_connecting() {
    let api = action_epoch_api().await;
    let before = api.hub.requests().len();
    for (method, path, body) in [
        ("POST", PROMPT_PATH, KEYED_PROMPT_BODY),
        ("GET", RECEIPT_PATH, ""),
    ] {
        let res = api.req(method, path, READER).body(body).send().await;
        assert_eq!(
            (res.status, res.json()),
            (403, json!({"error": "forbidden"}))
        );
    }

    for body in [
        json!({"text": "go", "submissionId": "key-1"}),
        json!({"text": "go", "epoch": null, "submissionId": "key-1"}),
        json!({"text": "go", "epoch": -1, "submissionId": "key-1"}),
        json!({"text": "go", "epoch": 1.5, "submissionId": "key-1"}),
        json!({"text": "go", "epoch": MAX_PROMPT_EPOCH + 1, "submissionId": "key-1"}),
        json!({"text": "", "epoch": 7, "submissionId": "key-1"}),
        json!({"epoch": 7, "submissionId": "key-1"}),
        json!({"text": "go", "blocks": [], "epoch": 7, "submissionId": "key-1"}),
        json!({"text": "go", "blocks": null, "epoch": 7, "submissionId": "key-1"}),
        json!({"text": null, "blocks": [{"type":"text", "text":"go"}], "epoch": 7, "submissionId": "key-1"}),
        json!({"text": "go", "epoch": 7, "submissionId": null}),
        json!({"text": "go", "epoch": 7, "submissionId": ""}),
        json!({"text": "go", "epoch": 7, "submissionId": "key/1"}),
        json!({"text": "go", "epoch": 7, "submissionId": "x".repeat(65)}),
    ] {
        let res = api
            .req("POST", PROMPT_PATH, OWNER)
            .body(body.to_string())
            .send()
            .await;
        assert_eq!(res.status, 400, "{body}");
    }
    let longest_invalid_id = "x".repeat(65);
    for (sid, epoch, submission_id) in [
        ("a1", "-1", "key-1"),
        ("a1", "%2B7", "key-1"),
        ("a1", "1.5", "key-1"),
        ("a1", "9007199254740992", "key-1"),
        ("a1", "7", "key%2F1"),
        ("a1", "7", longest_invalid_id.as_str()),
        ("a%2Fb", "7", "key-1"),
    ] {
        let path = format!("/v1/sessions/{sid}/epochs/{epoch}/prompt_receipts/{submission_id}");
        assert_eq!(api.get(&path).await.status, 400, "{path}");
    }
    assert_eq!(api.hub.requests().len(), before);
}

#[tokio::test]
async fn prompt_receipts_require_support_on_the_request_connection() {
    let api = action_epoch_api().await;
    for prompt_receipts in [None, Some(false)] {
        // The watch connection advertises support, but each action connects anew.
        api.hub.set_hello(Hello {
            prompt_receipts,
            ..Hello::default()
        });
        let before = api.hub.requests().len();
        for (method, path, body) in [
            ("POST", PROMPT_PATH, KEYED_PROMPT_BODY),
            ("GET", RECEIPT_PATH, ""),
        ] {
            let res = api.req(method, path, OWNER).body(body).send().await;
            assert_eq!(
                (res.status, res.json()),
                (
                    400,
                    json!({"error": "hub does not support prompt receipts"})
                ),
                "{method} {path}"
            );
        }
        assert!(
            api.hub
                .requests()
                .into_iter()
                .skip(before)
                .all(|(_, req)| matches!(req, HubRequest::Hello { .. })),
            "keyed request reached an incompatible hub"
        );
    }

    // An epoch without a submission id still accepts the full u64 range and
    // passes even empty text through as a legacy ACP prompt.
    let (hub_req, res) = api
        .answered(
            api.req("POST", PROMPT_PATH, OWNER)
                .body(json!({"text": "", "epoch": u64::MAX}).to_string()),
            ok,
        )
        .await;
    assert_eq!((res.status, res.json()), (200, json!({})));
    assert_eq!(
        hub_req,
        HubRequest::AcpPrompt {
            rid: 1,
            sid: "a1".into(),
            epoch: Some(u64::MAX),
            prompt: vec![json!({"type": "text", "text": ""})],
        }
    );
}

#[tokio::test]
async fn start_config_refuses_duplicate_ids_and_more_than_sixteen_members() {
    let api = Api::start().await;
    let before = api.hub.requests().len();
    let too_many = (0..17)
        .map(|i| format!(r#""option{i}":"value""#))
        .collect::<Vec<_>>()
        .join(",");
    let bad_configs = [
        format!("{{{too_many}}}"),
        r#"{"model":"small","model":"large"}"#.into(),
        r#"{"model":"small","effort":"low","model":"large"}"#.into(),
        "null".into(),
        "[]".into(),
    ];
    for config in bad_configs {
        let res = api
            .req("POST", "/v1/sessions", OWNER)
            .body(format!(
                r#"{{"agent":"claude","cwd":"/x","sid":"mine","config":{config}}}"#
            ))
            .send()
            .await;
        assert_eq!((res.status, res.json()), (400, json!({"error":"bad body"})));
    }
    assert!(
        api.hub
            .requests()
            .into_iter()
            .skip(before)
            .all(|(_, request)| matches!(request, HubRequest::Hello { .. })),
        "an invalid config reached the hub"
    );

    let sixteen = (0..16)
        .map(|i| format!(r#""option{i}":true"#))
        .collect::<Vec<_>>()
        .join(",");
    let req = api.req("POST", "/v1/sessions", OWNER).body(format!(
        r#"{{"agent":"claude","cwd":"/x","sid":"mine","config":{{{sixteen}}}}}"#
    ));
    let (_, res) = api
        .answered(req, |rid| {
            HubMessage::ok(rid, &open_reply("mine", "testhost", true))
        })
        .await;
    assert_eq!(res.status, 201);
}

#[tokio::test]
async fn config_values_must_be_strings_or_booleans_before_reaching_the_hub() {
    let api = Api::start().await;
    let before = api.hub.requests().len();
    for value in ["123", "1.5", "null", "[]", r#"{"nested":"value"}"#] {
        for (path, body) in [
            (
                "/v1/sessions",
                format!(
                    r#"{{"agent":"claude","cwd":"/x","sid":"mine","config":{{"model":{value}}}}}"#
                ),
            ),
            (
                "/v1/sessions/a1/config",
                format!(r#"{{"id":"model","value":{value}}}"#),
            ),
        ] {
            let res = api.req("POST", path, OWNER).body(body).send().await;
            assert_eq!((res.status, res.json()), (400, json!({"error":"bad body"})));
        }
    }
    assert!(
        api.hub
            .requests()
            .into_iter()
            .skip(before)
            .all(|(_, request)| matches!(request, HubRequest::Hello { .. })),
        "an invalid value reached the hub"
    );
}

#[tokio::test]
async fn live_config_preserves_agent_errors_and_exposes_current_options() {
    let hub = FakeHub::start();
    let mut current = summary("a1", "testhost");
    current.acp.as_mut().unwrap().config_options = Some(json!([
        {"id":"model","currentValue":"default"}
    ]));
    hub.set_sessions(vec![current]);
    let api = Api::without_hub(hub).await;
    api.web.wait_hub("up").await;
    assert_eq!(
        api.get("/v1/sessions/a1").await.json()["acp"]["configOptions"],
        json!([
            {"id":"model","currentValue":"default"}
        ])
    );
    for (code, status) in [
        (ErrorCode::BadOption, 400),
        (ErrorCode::AgentError, 502),
        (ErrorCode::Stale, 409),
        (ErrorCode::Timeout, 504),
    ] {
        let req = api
            .req("POST", "/v1/sessions/a1/config", OWNER)
            .body(json!({"id":"model","value":"other"}).to_string());
        let (_, res) = api.answered(req, refusal(code, "refused")).await;
        assert_eq!(res.status, status);
        assert_eq!(res.json(), json!({"error":"refused","code":code}));
    }
}

// Method, path, body, and wire operation for a caller that observed epoch 7.
const GUARDED_ACTIONS: &[(&str, &str, &str, &str)] = &[
    (
        "DELETE",
        "/v1/sessions/p1/epochs/7?forget=true",
        "",
        "session.kill",
    ),
    (
        "POST",
        "/v1/sessions/a1/epochs/7/cancel",
        "ignored body",
        "acp.cancel",
    ),
    (
        "POST",
        "/v1/sessions/a1/prompt",
        r#"{"text":"go","epoch":7}"#,
        "acp.prompt",
    ),
    (
        "POST",
        "/v1/sessions/a1/mode",
        r#"{"modeId":"plan","epoch":7}"#,
        "acp.set_mode",
    ),
    (
        "POST",
        "/v1/sessions/a1/config",
        r#"{"id":"model","value":"other","epoch":7}"#,
        "acp.set_config_option",
    ),
    (
        "DELETE",
        "/v1/sessions/a1/epochs/7?forget=false",
        "",
        "session.kill",
    ),
];

async fn action_epoch_api() -> Api {
    let hub = FakeHub::start();
    hub.set_sessions(vec![
        summary("a1", "testhost"),
        pty_summary("p1", EPOCH, true, false),
    ]);
    let api = Api::without_hub(hub).await;
    api.web.wait_hub("up").await;
    api
}

#[tokio::test]
async fn incarnation_paths_require_control_before_reaching_the_hub() {
    let api = action_epoch_api().await;
    let before = api.hub.requests().len();
    for (method, path) in [
        ("POST", "/v1/sessions/a1/epochs/7/cancel"),
        ("DELETE", "/v1/sessions/a1/epochs/7"),
    ] {
        let res = api.req(method, path, READER).send().await;
        assert_eq!(res.status, 403, "{path}");
    }
    assert_eq!(api.hub.requests().len(), before);
}

#[tokio::test]
async fn session_action_epoch_paths_reject_bad_parameters_before_connecting() {
    let api = action_epoch_api().await;
    let before = api.hub.requests().len();
    for (method, path) in [
        // The old query spelling must never degrade to an unguarded action.
        ("DELETE", "/v1/sessions/p1?forget=true&epoch=7"),
        ("POST", "/v1/sessions/a1/cancel?epoch=7"),
        ("DELETE", "/v1/sessions/a1/epochs/18446744073709551616"),
        ("DELETE", "/v1/sessions/a1/epochs/0?forget=yes"),
        ("POST", "/v1/sessions/a1/epochs/-1/cancel"),
        ("POST", "/v1/sessions/a1/epochs/1.5/cancel"),
        ("DELETE", "/v1/sessions/a%2Fb/epochs/7"),
        ("POST", "/v1/sessions/a%2Fb/epochs/7/cancel"),
    ] {
        let res = api.req(method, path, OWNER).send().await;
        assert_eq!(res.status, 400, "{path}");
    }
    assert_eq!(api.hub.requests().len(), before);
}

#[tokio::test]
async fn guarded_delete_ignores_a_stale_or_absent_watch_entry() {
    let api = action_epoch_api().await;
    // The fake hub now has an ACP at p1, but has not pushed the change to the watch.
    let mut replacement = summary("p1", "testhost");
    replacement.created_at = u64::MAX;
    replacement.updated_at = u64::MAX;
    api.hub.set_sessions(vec![replacement]);
    let watched = api.get("/v1/sessions/p1").await.json();
    assert_eq!(watched["kind"], "pty");
    assert_eq!(watched["createdAt"], EPOCH);
    let req = api.req(
        "DELETE",
        "/v1/sessions/p1/epochs/18446744073709551615",
        OWNER,
    );
    let (kill, res) = api.answered(req, ok).await;
    assert_eq!((res.status, res.json()), (200, json!({})));
    assert_eq!(
        kill,
        HubRequest::SessionKill {
            rid: 1,
            sid: "p1".into(),
            epoch: u64::MAX,
            forget: true,
        }
    );

    let req = api.req("DELETE", "/v1/sessions/unseen/epochs/0", OWNER);
    let (kill, res) = api
        .answered(req, refusal(ErrorCode::NotFound, "no session unseen"))
        .await;
    assert_eq!(res.status, 404);
    assert_eq!(res.json()["code"], "not_found");
    assert!(matches!(kill, HubRequest::SessionKill { sid, epoch: 0, .. } if sid == "unseen"));
}

/// Each guarded HTTP action names the epoch the caller saw, not a newer one
/// that happens to be in the session list.
#[tokio::test]
async fn session_action_epoch_reaches_the_hub_and_preserves_stale() {
    let api = action_epoch_api().await;
    for &(method, path, body, tag) in GUARDED_ACTIONS {
        let call = api.req(method, path, OWNER).body(body);
        let (req, res) = api
            .answered(call, refusal(ErrorCode::Stale, "replaced"))
            .await;
        assert_eq!(res.status, 409);
        assert_eq!(res.json(), json!({"error":"replaced","code":"stale"}));
        let wire = serde_json::to_value(req).unwrap();
        assert_eq!(wire["t"], tag);
        assert_eq!(wire["epoch"], 7, "{path}");
        if tag == "acp.set_config_option" {
            assert_eq!(wire["checkEpochFirst"], true);
        }
        if tag.ends_with(".kill") {
            assert_eq!(wire["forget"], !path.ends_with("?forget=false"));
        }
    }

    // A caller-supplied config epoch does not require a watch entry at all.
    let (req, res) = api
        .answered(
            api.req("POST", "/v1/sessions/unseen/config", OWNER)
                .body(r#"{"id":"model","value":"other","epoch":7}"#),
            ok,
        )
        .await;
    assert_eq!(res.status, 200);
    assert_eq!(serde_json::to_value(req).unwrap()["epoch"], 7);
}

#[tokio::test]
async fn session_action_epoch_requires_support_on_the_request_connection() {
    let api = action_epoch_api().await;
    for session_action_epoch in [None, Some(false)] {
        // The watch connection advertised support; the per-request hub does not.
        api.hub.set_hello(Hello {
            session_action_epoch,
            ..Hello::default()
        });
        let before = api.hub.requests().len();
        for &(method, path, body, _) in GUARDED_ACTIONS {
            let res = api.req(method, path, OWNER).body(body).send().await;
            assert_eq!(res.status, 400, "{path}");
            assert_eq!(
                res.json(),
                json!({"error":"hub does not support session action epochs"})
            );
        }
        assert!(
            api.hub
                .requests()
                .into_iter()
                .skip(before)
                .all(|(_, r)| matches!(r, HubRequest::Hello { .. }))
        );
    }

    // A legacy cancel ignores even a body containing an epoch. Legacy config
    // still snapshots createdAt and uses the hub's normal validation order.
    let (cancel, res) = api
        .answered(
            api.req("POST", "/v1/sessions/a1/cancel", OWNER)
                .body(r#"{"epoch":7}"#),
            ok,
        )
        .await;
    assert_eq!(res.status, 200);
    assert!(serde_json::to_value(cancel).unwrap().get("epoch").is_none());
    let (config, res) = api
        .answered(
            api.req("POST", "/v1/sessions/a1/config", OWNER)
                .body(r#"{"id":"model","value":"other"}"#),
            ok,
        )
        .await;
    assert_eq!(res.status, 200);
    let wire = serde_json::to_value(config).unwrap();
    assert_eq!(wire["epoch"], EPOCH);
    assert!(wire.get("checkEpochFirst").is_none());
}

#[tokio::test]
async fn events_are_the_journal_after_a_seq() {
    let api = Api::start().await;
    let event = |seq: u64, text: &str| JournalEvent {
        seq,
        ts: EPOCH + seq,
        body: EventBody::Prompt {
            prompt: vec![json!({"type": "text", "text": text})],
            submission_id: None,
        },
    };
    let before = api.hub.requests().len();
    let sent = tokio::spawn(
        api.req("GET", "/v1/sessions/a1/events?since=1", READER)
            .send(),
    );
    let (conn, hub_req) = api.asked_after(before).await;
    assert_eq!(
        hub_req,
        HubRequest::AcpOpen {
            rid: 1,
            sid: "a1".into(),
            since: 1,
            epoch: None,
            spawn: None,
        }
    );
    let mut reply = open_reply("a1", "testhost", false);
    reply.from = 2;
    api.hub.send(conn, HubMessage::ok(1, &reply));
    for (seq, text) in [(2, "two"), (3, "three")] {
        let ev = Box::new(event(seq, text));
        api.hub.send(
            conn,
            HubMessage::AcpEv {
                sid: "a1".into(),
                ev,
            },
        );
    }
    api.hub.send(
        conn,
        HubMessage::AcpReplayed {
            sid: "a1".into(),
            head: 3,
            truncated: false,
        },
    );
    let res = sent.await.unwrap();
    assert_eq!(res.status, 200);
    let body = res.json();
    assert_eq!(body["sid"], "a1");
    assert_eq!(body["epoch"], EPOCH);
    assert_eq!((&body["head"], &body["from"]), (&json!(3), &json!(2)));
    assert_eq!(
        (&body["reset"], &body["truncated"]),
        (&json!(false), &json!(false))
    );
    let events = body["events"].as_array().unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0], serde_json::to_value(event(2, "two")).unwrap());
    assert_eq!(events[1]["seq"], 3);

    // An unknown sid is the hub's 404; a bad cursor never reaches it.
    let req = api.req("GET", "/v1/sessions/nope/events", OWNER);
    let (_, res) = api
        .answered(req, refusal(ErrorCode::NotFound, "no session nope"))
        .await;
    assert_eq!(res.status, 404);
    assert_eq!(res.json()["code"], "not_found");
    let res = api.get("/v1/sessions/a1/events?since=x").await;
    assert_eq!(
        (res.status, res.json()),
        (400, json!({"error": "bad query"}))
    );
}

/// A `GET /v1/stream` read event by event.
struct Stream {
    tcp: TcpStream,
    /// Bytes read and not yet taken out of their chunks.
    raw: Vec<u8>,
    /// The body so far, without what `next` returned.
    body: String,
    ended: bool,
}

impl Stream {
    async fn open(api: &Api, token: &str) -> Stream {
        let mut tcp = TcpStream::connect(api.addr).await.unwrap();
        let head = format!(
            "GET /v1/stream HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {token}\r\n\r\n",
            api.addr
        );
        tcp.write_all(head.as_bytes()).await.unwrap();
        let mut stream = Stream {
            tcp,
            raw: Vec::new(),
            body: String::new(),
            ended: false,
        };
        let end = loop {
            if let Some(i) = stream.raw.windows(4).position(|w| w == b"\r\n\r\n") {
                break i;
            }
            assert!(stream.fill().await, "the stream closed in its head");
        };
        let head = String::from_utf8(stream.raw.drain(..end + 4).collect()).unwrap();
        let head = head.to_ascii_lowercase();
        assert!(head.starts_with("http/1.1 200"), "{head}");
        assert!(head.contains("content-type: text/event-stream"), "{head}");
        assert!(head.contains("cache-control: no-store"), "{head}");
        assert!(head.contains("transfer-encoding: chunked"), "{head}");
        stream
    }

    /// Reads more bytes; false at the end of the connection.
    async fn fill(&mut self) -> bool {
        let mut buf = [0u8; 4096];
        let n = timeout(WAIT, self.tcp.read(&mut buf))
            .await
            .expect("the stream went silent")
            .unwrap();
        self.raw.extend_from_slice(&buf[..n]);
        n > 0
    }

    /// Moves every complete chunk of `raw` to `body`.
    fn dechunk(&mut self) {
        while let Some(line) = self.raw.windows(2).position(|w| w == b"\r\n") {
            let size = std::str::from_utf8(&self.raw[..line]).unwrap();
            let size = usize::from_str_radix(size.trim(), 16).unwrap();
            let end = line + 2 + size + 2;
            if self.raw.len() < end {
                return;
            }
            let chunk: Vec<u8> = self.raw.drain(..end).collect();
            self.body
                .push_str(std::str::from_utf8(&chunk[line + 2..end - 2]).unwrap());
            if size == 0 {
                self.ended = true;
                return;
            }
        }
    }

    /// The next event as its name and data; `None` once the stream has ended.
    /// Comment lines are skipped.
    async fn next(&mut self) -> Option<(String, Value)> {
        loop {
            self.dechunk();
            if let Some(end) = self.body.find("\n\n") {
                let block: String = self.body.drain(..end + 2).collect();
                let field = |name: &str| {
                    block
                        .lines()
                        .find_map(|l| l.strip_prefix(name))
                        .map(|v| v.trim_start().to_owned())
                };
                match (field("event:"), field("data:")) {
                    (Some(name), Some(data)) => {
                        return Some((name, serde_json::from_str(&data).unwrap()));
                    }
                    _ => continue,
                }
            }
            if self.ended || !self.fill().await {
                return None;
            }
        }
    }

    /// The next event that says more than `told`, which it then replaces: a session is
    /// told again when it gets its number, at a moment of its own.
    async fn change(&mut self, told: &mut Value) -> (String, Value) {
        loop {
            let (name, data) = self.next().await.expect("the stream ended");
            let mut plain = data.clone();
            if let Some(fields) = plain.as_object_mut() {
                fields.retain(|k, _| k != "number" && k != "spoken");
            }
            if plain != *told {
                *told = plain;
                return (name, data);
            }
        }
    }

    /// The events up to and including the next `name`.
    async fn until(&mut self, name: &str) -> Vec<(String, Value)> {
        let mut events = Vec::new();
        loop {
            let event = self.next().await.expect("the stream ended");
            let done = event.0 == name;
            events.push(event);
            if done {
                return events;
            }
        }
    }
}

#[tokio::test]
async fn the_stream_is_a_snapshot_and_then_every_change() {
    let hub = FakeHub::start();
    hub.set_sessions(vec![summary("a1", "testhost")]);
    let api = Api::without_hub(hub).await;
    api.web.wait_hub("up").await;

    let mut stream = Stream::open(&api, READER).await;
    let snapshot = stream.until("ready").await;
    let names: Vec<&str> = snapshot.iter().map(|(n, _)| n.as_str()).collect();
    assert_eq!(names, ["hub", "session", "ready"]);
    assert_eq!(snapshot[0].1, json!({"status": "up"}));
    assert_eq!(snapshot[1].1["sid"], "a1");
    assert_eq!(snapshot[1].1["state"], "idle");
    assert_eq!(snapshot[2].1, json!({}));
    let mut told = snapshot[1].1.clone();
    (told.as_object_mut().unwrap()).retain(|k, _| k != "number" && k != "spoken");

    // A change, a new session and a forgotten one, as the hub tells its watchers.
    let mut busy = summary("a1", "testhost");
    busy.acp.as_mut().unwrap().activity = Activity::Turn;
    let session = Box::new(busy);
    api.hub.send(0, HubMessage::Session { session });
    let (name, data) = stream.change(&mut told).await;
    assert_eq!(
        (name.as_str(), &data["state"]),
        ("session", &json!("running"))
    );
    let session = Box::new(summary("a2", "laptop"));
    api.hub.send(0, HubMessage::Session { session });
    let (name, data) = stream.change(&mut told).await;
    assert_eq!(
        (name.as_str(), &data["host"]),
        ("session", &json!("laptop"))
    );
    api.hub.send(
        0,
        HubMessage::Gone {
            sid: "a2".into(),
            epoch: EPOCH,
        },
    );
    assert_eq!(
        stream.change(&mut told).await,
        ("gone".to_owned(), json!({"sid": "a2", "epoch": EPOCH}))
    );

    // The hub goes away and comes back: `hub` each time, then its sessions again.
    api.hub.close(0);
    assert_eq!(
        stream.next().await.unwrap(),
        ("hub".to_owned(), json!({"status": "down"}))
    );
    let back = stream.until("session").await;
    assert_eq!(back[0], ("hub".to_owned(), json!({"status": "up"})));
    assert_eq!(back[1].1["sid"], "a1");

    // The stream needs the read scope, and ends when wb-web stops.
    let res = api
        .req("GET", "/v1/stream", AGENTS)
        .from(AGENTS_ADDR)
        .send()
        .await;
    assert_eq!(res.status, 403);
    let mut api = api;
    api.web.sigterm();
    assert_eq!(stream.next().await, None);
    assert!(api.web.wait_exit().await.success());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn events_become_observed_sessions() {
    let mut api = Api::start().await;
    let mut stream = Stream::open(&api, READER).await;
    stream.until("ready").await;
    let post = |body: Value| {
        api.req("POST", "/v1/events", AGENTS)
            .from(AGENTS_ADDR)
            .body(body.to_string())
    };
    // A Claude Code hook's stdin, wrapped as the reporter wraps it. The host it names
    // is ignored: the client's is used.
    let claude = |name: &str, more: Value| {
        let mut payload = json!({
            "session_id": "s-1",
            "hook_event_name": name,
            "cwd": "/home/alice/proj/x",
            "transcript_path": "/home/alice/.claude/projects/x/s-1.jsonl",
        });
        payload
            .as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        json!({"harness": "claude", "host": "elsewhere", "wbSession": "n_1", "payload": payload})
    };
    let res = post(claude("SessionStart", json!({"source": "startup"})))
        .send()
        .await;
    assert_eq!((res.status, res.body.len()), (204, 0));
    let res = post(claude(
        "UserPromptSubmit",
        json!({"prompt": "fix the build"}),
    ))
    .send()
    .await;
    assert_eq!(res.status, 204);

    // The stream carries the record, at its latest state.
    let observed = loop {
        let (name, data) = stream.next().await.expect("the stream ended");
        if name == "observed" && data["state"] == "running" {
            break data;
        }
    };
    assert_eq!(observed["host"], "devbox");
    assert_eq!(observed["key"], "devbox/claude/s-1");
    assert_eq!(observed["wbSession"], "n_1");
    assert_eq!(observed["lastPrompt"], "fix the build");
    assert_eq!(observed["project"], "x");
    let id = observed["id"].as_str().unwrap();
    assert!(id.starts_with("o_") && id.len() == 18, "{id}");

    // Any other harness sends neutral events.
    let neutral = |kind: &str| json!({"harness": "omp", "payload": {"session_id": "p-1", "kind": kind, "text": "done"}});
    assert_eq!(post(neutral("turn_end")).send().await.status, 204);

    let list = api.req("GET", "/v1/observed", READER).send().await.json();
    let sessions = list["sessions"].as_array().unwrap();
    let mut keys: Vec<&str> = sessions
        .iter()
        .map(|s| s["key"].as_str().unwrap())
        .collect();
    keys.sort_unstable();
    assert_eq!(keys, ["devbox/claude/s-1", "devbox/omp/p-1"]);
    let one = api.get(&format!("/v1/observed/{id}")).await;
    assert_eq!(one.status, 200);
    assert_eq!(one.json()["sessionId"], "s-1");
    let res = api.get("/v1/observed/o_0000000000000000").await;
    assert_eq!(res.status, 404);
    assert_eq!(res.json(), json!({"error": "no such observed session"}));

    // Refused, and the registry is as it was.
    let bad = [
        neutral("nope"),
        json!({"harness": "Omp", "payload": {"session_id": "p-2", "kind": "start"}}),
        json!({"harness": "omp", "payload": {"session_id": "a b", "kind": "start"}}),
        json!({"harness": "omp"}),
        json!([]),
    ];
    for body in bad {
        let res = post(body.clone()).send().await;
        assert_eq!(res.status, 400, "{body}");
        assert!(res.json()["error"].is_string(), "{body}");
    }
    let res = post(json!({})).body("{").send().await;
    assert_eq!(
        (res.status, res.json()),
        (400, json!({"error": "bad body"}))
    );
    // One byte over `API_BODY_MAX`.
    let res = post(json!({})).body(vec![b' '; (1 << 20) + 1]).send().await;
    assert_eq!(res.status, 413);
    assert_eq!(res.json(), json!({"error": "request body too large"}));
    let list = api.get("/v1/observed").await.json();
    assert_eq!(list["sessions"].as_array().unwrap().len(), 2);

    // The records are on disk once wb-web has stopped.
    api.web.sigterm();
    assert!(api.web.wait_exit().await.success());
    let saved = std::fs::read(api.web.dir.path().join("state/observed.json")).unwrap();
    let saved: Value = serde_json::from_slice(&saved).unwrap();
    assert_eq!(saved["v"], 1);
    assert_eq!(saved["sessions"].as_array().unwrap().len(), 2);
}

/// A finished turn of a session that ran without permission checks, reported from this
/// host. Returns its observed id, and the revision its tree is at.
async fn reported(api: &Api) -> (String, String) {
    let dir = api.web.dir.path().join("projects/-work");
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("old.jsonl");
    let rows = [
        json!({"uuid": "u1", "parentUuid": null, "type": "user", "cwd": "/work",
               "permissionMode": "bypassPermissions",
               "message": {"role": "user", "content": "start here"}}),
        json!({"uuid": "a1", "parentUuid": "u1", "type": "assistant",
               "message": {"role": "assistant", "id": "m1", "model": "claude-haiku-4-5",
                           "content": [{"type": "text", "text": "started"}]}}),
        json!({"uuid": "u2", "parentUuid": "a1", "type": "user",
               "message": {"role": "user", "content": "go left"}}),
    ];
    let rows = rows.map(|row| format!("{row}\n"));
    std::fs::write(&file, rows.concat()).unwrap();
    let event = json!({"harness": "claude", "payload": {
        "session_id": "old", "cwd": "/work", "hook_event_name": "UserPromptSubmit",
        "prompt": "go left", "transcript_path": file}});
    let sent = api.req("POST", "/v1/events", OWN_AGENTS);
    assert_eq!(sent.body(event.to_string()).send().await.status, 204);
    let list = api.get("/v1/observed").await.json();
    let id = list["sessions"][0]["id"].as_str().unwrap().to_owned();
    let tree = api.get(&format!("/v1/observed/{id}/tree")).await.json();
    (id, tree["revision"].as_str().unwrap().to_owned())
}

/// The hub's part in requests that start a session with its first prompt.
struct HubSide<'a> {
    api: &'a Api,
    conn: usize,
    seen: usize,
}

impl HubSide<'_> {
    async fn next(&mut self) -> HubRequest {
        let (conn, asked) = self.api.asked_after(self.seen).await;
        let all = self.api.hub.requests();
        self.seen += 1
            + (all[self.seen..].iter())
                .position(|(_, r)| *r == asked)
                .unwrap();
        self.conn = conn;
        asked
    }

    fn answer(&self, asked: &HubRequest, reply: impl FnOnce(u64) -> HubMessage) {
        self.api.hub.send(self.conn, reply(rid_of(asked)));
    }
}

fn forked_reply(sid: &str, new: bool) -> AcpOpenReply {
    let mut reply = open_reply(sid, "testhost", new);
    reply.summary.cwd = "/work".into();
    reply.summary.acp.as_mut().unwrap().agent_session_id = Some("new".into());
    reply
}

#[tokio::test]
async fn a_fork_starts_at_an_entry_and_is_linked_to_it() {
    let api = Api::start().await;
    let (id, revision) = reported(&api).await;
    let before = std::fs::read(api.web.dir.path().join("projects/-work/old.jsonl"));
    let body = json!({"node": "u2.0", "revision": revision, "text": "go right", "key": "k1"});
    let post = |body: &Value| {
        let path = format!("/v1/observed/{id}/fork");
        api.req("POST", &path, OWNER).body(body.to_string())
    };
    let mut hub = HubSide::of(&api);
    let sent = tokio::spawn(post(&body).send());
    let open = hub.next().await;
    let HubRequest::AcpOpen {
        sid,
        spawn: Some(spawn),
        ..
    } = &open
    else {
        panic!("{open:?}");
    };
    assert_eq!(
        serde_json::to_value(spawn).unwrap(),
        json!({"agent": "claude", "cwd": "/work",
               "config": [{"id": "mode", "value": "default"}],
               "fork": {"session": "old", "cursor": "after:a1"},
               "firstPromptMode": "default"})
    );
    let mut reply = forked_reply(sid, true);
    reply.summary.acp.as_mut().unwrap().config_options = Some(json!([
        {"id": "model", "currentValue": "opus", "options": [
            {"value": "opus", "name": "Opus 4.8"}, {"value": "haiku", "name": "Haiku 4.5"}]}
    ]));
    hub.answer(&open, |rid| HubMessage::ok(rid, &reply));
    let model = hub.next().await;
    assert!(
        matches!(&model, HubRequest::AcpSetConfigOption { config_id, value, .. }
            if config_id == "model" && value == "haiku"),
        "{model:?}"
    );
    hub.answer(&model, refusal(ErrorCode::Internal, "not today"));
    let submit = hub.next().await;
    let HubRequest::AcpSubmitPrompt {
        epoch,
        submission_id,
        content,
        ..
    } = &submit
    else {
        panic!("{submit:?}");
    };
    assert_eq!((*epoch, submission_id.as_str()), (EPOCH, "fork"));
    assert_eq!(json!(content), json!({"text": "go right"}));
    hub.answer(&submit, ok);
    let res = sent.await.unwrap();
    assert_eq!(res.status, 201, "{}", res.json());
    let made = res.json();
    assert_eq!(made["sid"], json!(sid));
    assert_eq!(made["session"]["sid"], json!(sid));
    let failed = &made["configErrors"][0];
    assert_eq!(
        (&failed["id"], &failed["error"]),
        (&json!("model"), &json!("not today"))
    );

    let observed = made["observed"].as_str().unwrap();
    let new = api.get(&format!("/v1/observed/{observed}")).await.json();
    assert_eq!(new["key"], "testhost/claude/new");
    // It ends, and stands, by itself.
    assert_eq!(new["parent"], Value::Null);
    assert_eq!(new["wbSession"], json!(sid));
    assert_eq!(
        new["forkedFrom"],
        json!({"observed": id, "node": "u2.0", "summary": "go left"})
    );

    // The same request again asks what became of it, and starts nothing.
    let sent = tokio::spawn(post(&body).send());
    let open = hub.next().await;
    assert!(matches!(&open, HubRequest::AcpOpen { sid: again, .. } if again == sid));
    let mut old = forked_reply(sid, false);
    old.summary.acp.as_mut().unwrap().mode_id = Some("acceptEdits".into());
    hub.answer(&open, |rid| HubMessage::ok(rid, &old));
    let receipt = hub.next().await;
    assert!(matches!(&receipt, HubRequest::AcpPromptReceipt { .. }));
    hub.answer(&receipt, |rid| {
        HubMessage::ok(rid, &json!({"accepted": true}))
    });
    let submit = hub.next().await;
    assert!(matches!(&submit, HubRequest::AcpSubmitPrompt { .. }));
    hub.answer(&submit, ok);
    let res = sent.await.unwrap();
    assert_eq!(
        (res.status, &res.json()["observed"]),
        (200, &json!(observed))
    );

    let after = std::fs::read(api.web.dir.path().join("projects/-work/old.jsonl"));
    assert_eq!(before.unwrap(), after.unwrap());
}

#[tokio::test]
async fn a_fork_is_made_to_its_end_when_whoever_asked_is_gone() {
    let api = Api::start().await;
    let (id, revision) = reported(&api).await;
    let mut hub = HubSide::of(&api);
    let body = json!({"node": "a1.0", "revision": revision, "text": "x", "key": "k"});
    let path = format!("/v1/observed/{id}/fork");
    let req = api.req("POST", &path, OWNER).body(body.to_string());
    let sent = tokio::spawn(req.send());
    let open = hub.next().await;
    sent.abort();
    tokio::time::sleep(Duration::from_millis(200)).await;
    let HubRequest::AcpOpen { sid, .. } = &open else {
        panic!("{open:?}");
    };
    let reply = forked_reply(sid, true);
    hub.answer(&open, |rid| HubMessage::ok(rid, &reply));
    let submit = hub.next().await;
    assert!(
        matches!(&submit, HubRequest::AcpSubmitPrompt { .. }),
        "{submit:?}"
    );
    hub.answer(&submit, ok);
}

#[tokio::test]
async fn a_fork_whose_prompt_is_refused_does_not_stay_in_the_list_as_live() {
    let api = Api::start().await;
    let (id, revision) = reported(&api).await;
    let mut hub = HubSide::of(&api);
    let body = json!({"node": "a1.0", "revision": revision, "text": "x", "key": "k"});
    let path = format!("/v1/observed/{id}/fork");
    let req = api.req("POST", &path, OWNER).body(body.to_string());
    let sent = tokio::spawn(req.send());
    let open = hub.next().await;
    let HubRequest::AcpOpen { sid, .. } = &open else {
        panic!("{open:?}");
    };
    let reply = forked_reply(sid, true);
    hub.answer(&open, |rid| HubMessage::ok(rid, &reply));
    let submit = hub.next().await;
    hub.answer(&submit, refusal(ErrorCode::NotAlive, "it ended"));
    let receipt = hub.next().await;
    hub.answer(&receipt, |rid| {
        HubMessage::ok(rid, &json!({"accepted": false}))
    });
    let kill = hub.next().await;
    assert!(matches!(&kill, HubRequest::AcpKill { .. }), "{kill:?}");
    hub.answer(&kill, ok);
    let res = sent.await.unwrap();
    assert_eq!(res.status, 409, "{}", res.json());
    let list = api.get("/v1/observed").await.json();
    let new =
        (list["sessions"].as_array().unwrap().iter()).find(|s| s["key"] == "testhost/claude/new");
    assert!(new.is_some_and(|s| s["endedAt"].is_u64()), "{list}");
}

#[tokio::test]
async fn a_fork_that_does_not_ask_before_it_acts_gets_no_prompt() {
    let api = Api::start().await;
    let (id, revision) = reported(&api).await;
    let mut hub = HubSide::of(&api);
    // One that another request has given its prompt stays. What was not set says more than
    // that the agent ended.
    for (new, prompted, unset, key) in [
        (true, false, false, "a"),
        (false, false, false, "b"),
        (true, true, false, "c"),
        (true, false, true, "d"),
    ] {
        let body = json!({"node": "u1.0", "revision": revision, "text": "x", "key": key});
        let path = format!("/v1/observed/{id}/fork");
        let req = api.req("POST", &path, OWNER).body(body.to_string());
        let sent = tokio::spawn(req.send());
        let open = hub.next().await;
        // Before the first message there is nothing to copy.
        let HubRequest::AcpOpen {
            sid,
            spawn: Some(SpawnAcp { fork: None, .. }),
            ..
        } = &open
        else {
            panic!("{open:?}");
        };
        let mut reply = forked_reply(sid, new);
        reply.summary.acp.as_mut().unwrap().mode_id = Some("bypassPermissions".into());
        if unset {
            reply.summary.alive = false;
            reply.config_errors = vec![ConfigError {
                id: "mode".into(),
                value: ConfigValue::String("default".into()),
                code: ErrorCode::NotAlive,
                error: "it left".into(),
            }];
        }
        hub.answer(&open, |rid| HubMessage::ok(rid, &reply));
        let receipt = hub.next().await;
        assert!(matches!(&receipt, HubRequest::AcpPromptReceipt { .. }));
        hub.answer(&receipt, |rid| {
            HubMessage::ok(rid, &json!({"accepted": prompted}))
        });
        if new && !prompted {
            let next = hub.next().await;
            assert!(
                matches!(&next, HubRequest::AcpKill { sid: s, forget: true, epoch: Some(EPOCH), .. } if s == sid),
                "{next:?}"
            );
            hub.answer(&next, ok);
        }
        let res = sent.await.unwrap();
        assert_eq!(res.status, if new { 502 } else { 409 }, "{}", res.json());
        let error = res.json()["error"].as_str().unwrap().to_owned();
        assert_eq!(error.contains("in mode default: it left"), unset, "{error}");
        assert_eq!(api.hub.requests().len(), hub.seen, "nothing more was asked");
    }
    let list = api.get("/v1/observed").await.json();
    assert_eq!(list["sessions"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn a_fork_is_refused_before_anything_starts() {
    let api = Api::start().await;
    let (id, revision) = reported(&api).await;
    let path = format!("/v1/observed/{id}/fork");
    let good = json!({"node": "a1.0", "revision": revision, "text": "x", "key": "k"});
    let with = |name: &str, value: Value| {
        let mut body = good.clone();
        body[name] = value;
        body.to_string()
    };
    for (status, body) in [
        (400, with("text", json!(" \n"))),
        (400, with("text", json!("x".repeat(64 * 1024 + 1)))),
        (400, with("key", json!(""))),
        (400, with("cwd", json!("/elsewhere"))),
        (400, with("mode", json!("bypassPermissions"))),
        (400, with("worktree", json!({"branch": "../x"}))),
        (409, with("node", json!("gone.0"))),
        (409, with("revision", json!("1-1:9.1"))),
    ] {
        let res = api.req("POST", &path, OWNER).body(body.clone());
        let res = res.send().await;
        assert_eq!(res.status, status, "{body}: {}", res.json());
    }
    let res = api.req("POST", &path, READER).body(good.to_string());
    assert_eq!(res.send().await.status, 403);
    let missing = api.req("POST", "/v1/observed/o_0000000000000000/fork", OWNER);
    assert_eq!(missing.body(good.to_string()).send().await.status, 404);
    // The response goes on after the owner was shown its first record.
    let file = api.web.dir.path().join("projects/-work/old.jsonl");
    let more = json!({"uuid": "a2", "parentUuid": "a1", "type": "assistant",
                      "message": {"role": "assistant", "id": "m1",
                                  "content": [{"type": "text", "text": "and more"}]}});
    let stored = std::fs::read_to_string(&file).unwrap();
    std::fs::write(&file, format!("{stored}{more}\n")).unwrap();
    let res = api.req("POST", &path, OWNER).body(good.to_string());
    assert_eq!(res.send().await.status, 409);
    only_reads(&api);

    let api = Api::start_with(Hello {
        acp_fork: false,
        ..Hello::default()
    })
    .await;
    let (_, revision) = reported(&api).await;
    let mut body = good;
    body["revision"] = json!(revision);
    let res = api.req("POST", &path, OWNER).body(body.to_string());
    let res = res.send().await;
    assert_eq!(res.status, 400);
    let reason = res.json()["error"].clone();
    assert!(reason.as_str().unwrap().contains("too old"));
    // The page says so before anybody tries.
    let tree = path.replace("/fork", "/tree");
    let page = api.req("GET", &tree, OWNER).send().await.json();
    assert_eq!(page["agent"]["can"]["fork"], reason);
    let context = format!("{tree}?context=1&revision={}", revision.replace(':', "%3A"));
    let context = api.req("GET", &context, OWNER).send().await.json();
    assert_eq!(
        context["fork"],
        json!({"possible": false, "reason": reason})
    );
    only_reads(&api);
}

impl HubSide<'_> {
    fn of(api: &Api) -> HubSide<'_> {
        HubSide {
            api,
            conn: 0,
            seen: api.hub.requests().len(),
        }
    }

    /// The next request, which must be an open: its sid and what it starts.
    async fn opens(&mut self) -> (HubRequest, String, SpawnAcp) {
        let open = self.next().await;
        let HubRequest::AcpOpen { sid, spawn, .. } = &open else {
            panic!("{open:?}");
        };
        let (sid, spawn) = (sid.clone(), spawn.clone().unwrap());
        (open, sid, spawn)
    }

    /// The next request, which must ask for the receipt of the first prompt.
    async fn receipt(&mut self, accepted: bool) {
        let asked = self.next().await;
        assert!(
            matches!(&asked, HubRequest::AcpPromptReceipt { epoch: EPOCH, submission_id, .. }
                if submission_id == "first"),
            "{asked:?}"
        );
        self.answer(&asked, |rid| {
            HubMessage::ok(rid, &json!({"accepted": accepted}))
        });
    }

    /// The next request, which must be the first prompt.
    async fn submits(&mut self, text: &str) -> HubRequest {
        let asked = self.next().await;
        assert!(
            matches!(&asked, HubRequest::AcpSubmitPrompt { epoch: EPOCH, submission_id, content, .. }
                if submission_id == "first" && json!(content) == json!({"text": text})),
            "{asked:?}"
        );
        asked
    }

    fn nothing_more(&self) {
        let asked = self.api.hub.requests();
        let more = asked[self.seen..].iter().any(|(_, r)| {
            !matches!(
                r,
                HubRequest::Hello { .. } | HubRequest::Watch { .. } | HubRequest::List { .. }
            )
        });
        assert!(!more, "{:?}", &asked[self.seen..]);
    }
}

fn first(api: &Api, body: &Value) -> Req {
    api.req("POST", "/v1/sessions", OWNER)
        .body(body.to_string())
}

#[tokio::test]
async fn a_session_starts_with_its_first_prompt_once() {
    let hello = Hello {
        hosts: vec![Host {
            name: "laptop".into(),
            agents: Vec::new(),
        }],
        ..Hello::default()
    };
    let mut api = Api::start_with(hello).await;
    let body = json!({"agent": "codex", "cwd": "/srv/x", "host": "laptop", "task": "workbench#1",
                      "policy": {"rules": [{"action": "ask"}]}, "text": "fix it\n", "key": "k1"});
    let mut hub = HubSide::of(&api);
    let sent = tokio::spawn(first(&api, &body).send());
    let (open, sid, spawn) = hub.opens().await;
    assert!(sid.starts_with("api_") && sid.len() <= 64, "{sid}");
    assert_eq!(
        serde_json::to_value(spawn).unwrap(),
        json!({"agent": "codex", "cwd": "/srv/x", "host": "laptop", "task": "workbench#1",
               "policy": {"rules": [{"action": "ask"}]}})
    );
    // Without options the hub answers at once, and tells later that the agent is ready.
    let mut reply = open_reply(&sid, "laptop", true);
    let facts = reply.summary.acp.as_mut().unwrap();
    (facts.activity, facts.agent_session_id) = (Activity::Setup, None);
    hub.answer(&open, |rid| HubMessage::ok(rid, &reply));
    let info = |summary: Summary| HubMessage::AcpInfo {
        sid: sid.clone(),
        summary: Box::new(summary),
        session: Box::default(),
    };
    api.hub.send(hub.conn, info(reply.summary));
    sleep(Duration::from_millis(100)).await;
    hub.nothing_more();
    let ready = summary(&sid, "laptop");
    api.hub.send(hub.conn, info(ready.clone()));
    let submit = hub.submits("fix it\n").await;
    assert!(!sent.is_finished(), "the hub has not accepted it yet");
    hub.answer(&submit, ok);
    let res = sent.await.unwrap();
    assert_eq!(res.status, 201, "{}", res.json());
    let made = res.json();
    assert_eq!(
        (&made["sid"], &made["session"]["sid"]),
        (&json!(sid), &json!(sid))
    );
    assert_eq!(made["configErrors"], json!([]));

    // From now on the hub knows it, also for a wb-web that starts anew.
    api.hub
        .set_sessions(vec![summary("mine", "testhost"), ready]);
    for restart in [false, true] {
        if restart {
            api.web.sigterm();
            assert!(api.web.wait_exit().await.success());
            api = Api::without_hub(api.hub).await;
            api.web.wait_hub("up").await;
        }
        let mut hub = HubSide::of(&api);
        let sent = tokio::spawn(first(&api, &body).send());
        hub.receipt(true).await;
        let res = sent.await.unwrap();
        assert_eq!((res.status, &res.json()["sid"]), (200, &json!(sid)));
        for (name, other) in [
            ("text", json!("fix it")),
            ("cwd", json!("/srv/y")),
            ("config", json!({"mode": "never"})),
            ("policy", json!({"rules": []})),
        ] {
            let mut body = body.clone();
            body[name] = other;
            let res = first(&api, &body).send().await;
            assert_eq!(
                (res.status, &res.json()["code"]),
                (409, &json!("id_conflict"))
            );
            let error = res.json()["error"].as_str().unwrap().to_owned();
            assert!(error.contains(&sid), "{error}");
        }
        hub.nothing_more();
    }
}

#[tokio::test]
async fn equal_requests_at_once_start_one_agent() {
    let api = Api::start().await;
    let body = json!({"agent": "claude", "cwd": "/srv/x", "text": "go", "key": "k"});
    let mut hub = HubSide::of(&api);
    let gone = tokio::spawn(first(&api, &body).send());
    let (open, sid, _) = hub.opens().await;
    // Whoever asked gives up and sends the same again, twice, while the first still runs.
    gone.abort();
    let again = [(); 2].map(|()| tokio::spawn(first(&api, &body).send()));
    sleep(Duration::from_millis(200)).await;
    hub.nothing_more();
    hub.answer(&open, |rid| {
        HubMessage::ok(rid, &open_reply(&sid, "testhost", true))
    });
    let submit = hub.submits("go").await;
    api.hub.set_sessions(vec![summary(&sid, "testhost")]);
    hub.answer(&submit, ok);
    for _ in &again {
        hub.receipt(true).await;
    }
    for sent in again {
        let res = sent.await.unwrap();
        assert_eq!((res.status, &res.json()["sid"]), (200, &json!(sid)));
    }
    hub.nothing_more();
}

#[tokio::test]
async fn a_new_session_that_cannot_take_its_prompt_is_taken_away() {
    let api = Api::start().await;
    let mut hub = HubSide::of(&api);
    let mode = |now: &str| Some(json!([{"id": "mode", "category": "mode", "currentValue": now}]));
    type Change = fn(&mut AcpOpenReply);
    // (what the agent is like, the status, what the answer says)
    let cases: [(Change, u16, &str); 5] = [
        (
            |r| {
                r.summary.acp.as_mut().unwrap().last = Some(Last {
                    seq: 2,
                    ts: EPOCH,
                    outcome: "error".into(),
                    error: Some(LastError {
                        code: "auth_required".into(),
                        message: "log in first".into(),
                    }),
                });
            },
            502,
            "the session did not start: log in first",
        ),
        (|r| r.summary.alive = false, 502, "ended before its prompt"),
        (
            |r| {
                r.config_errors = vec![ConfigError {
                    id: "mode".into(),
                    value: ConfigValue::String("ask".into()),
                    code: ErrorCode::BadOption,
                    error: "not offered".into(),
                }];
            },
            400,
            "option mode was not set: not offered",
        ),
        // Set, and changed again by an option after it.
        (|_| {}, 409, "option mode is not as asked for"),
        (
            |r| {
                r.summary.acp.as_mut().unwrap().managed_worktree = Some(ManagedWorktree {
                    path: "/srv/x-wt/b".into(),
                    branch: "b".into(),
                    main_root: "/srv/x".into(),
                });
            },
            409,
            "keeps its worktree",
        ),
    ];
    let mut contents = HashSet::new();
    for (i, (change, status, says)) in cases.into_iter().enumerate() {
        let body = json!({"agent": "claude", "cwd": "/srv/x", "text": "go", "key": format!("k{i}"),
                          "config": {"mode": "ask"}});
        let sent = tokio::spawn(first(&api, &body).send());
        let (open, sid, _) = hub.opens().await;
        let content = sid.rsplit('_').next().unwrap().to_owned();
        assert!(contents.insert(content), "the same text shows: {sid}");
        let mut reply = open_reply(&sid, "testhost", true);
        reply.summary.acp.as_mut().unwrap().config_options = mode("never");
        change(&mut reply);
        let worktree = (reply.summary.acp.as_ref()).is_some_and(|a| a.managed_worktree.is_some());
        hub.answer(&open, |rid| HubMessage::ok(rid, &reply));
        hub.receipt(false).await;
        let kill = hub.next().await;
        assert!(
            matches!(&kill, HubRequest::AcpKill { sid: s, forget, epoch: Some(EPOCH), .. }
                if *s == sid && *forget != worktree),
            "{kill:?}"
        );
        hub.answer(&kill, ok);
        let res = sent.await.unwrap();
        let error = res.json()["error"].as_str().unwrap().to_owned();
        assert_eq!(res.status, status, "{error}");
        assert!(error.contains(says), "{error}");
        assert_eq!(error.contains(&sid), worktree, "{error}");
    }

    // The mode is right, and the hub refuses the prompt, or leaves open what it did.
    for (code, status) in [
        (ErrorCode::NotAlive, 409),
        (ErrorCode::ReceiptUnavailable, 503),
    ] {
        let body = json!({"agent": "claude", "cwd": "/srv/x", "text": "go", "config": {"mode": "ask"},
                          "key": format!("{code:?}")});
        let sent = tokio::spawn(first(&api, &body).send());
        let (open, sid, _) = hub.opens().await;
        let mut reply = open_reply(&sid, "testhost", true);
        reply.summary.acp.as_mut().unwrap().config_options = mode("ask");
        hub.answer(&open, |rid| HubMessage::ok(rid, &reply));
        let submit = hub.submits("go").await;
        hub.answer(&submit, refusal(code, "no"));
        if status == 409 {
            hub.receipt(false).await;
            let kill = hub.next().await;
            hub.answer(&kill, refusal(ErrorCode::Internal, "not today"));
        }
        let res = sent.await.unwrap();
        assert_eq!(res.status, status);
        let error = res.json()["error"].as_str().unwrap().to_owned();
        assert!(
            error.contains(&format!("session {sid} may still be there")),
            "{error}"
        );
    }
    hub.nothing_more();
}

/// What a wb-web that ended between the start and the prompt left behind.
#[tokio::test]
async fn a_new_session_is_taken_away_when_the_hub_connection_is_lost_before_its_prompt() {
    let api = Api::start().await;
    let mut hub = HubSide::of(&api);
    let mut n = 0;
    let mut body = || {
        n += 1;
        json!({"agent": "claude", "cwd": "/srv/x", "text": "go", "key": format!("k{n}")})
    };
    // (whether the open was answered, the session has a worktree, and the prompt)
    for (opened, worktree, accepted) in [
        (false, false, false),
        (true, false, false),
        (false, true, false),
        (false, false, true),
    ] {
        let sent = tokio::spawn(first(&api, &body()).send());
        let (open, sid, _) = hub.opens().await;
        let mut reply = open_reply(&sid, "testhost", true);
        let facts = reply.summary.acp.as_mut().unwrap();
        (facts.activity, facts.agent_session_id) = (Activity::Setup, None);
        facts.managed_worktree = worktree.then(|| ManagedWorktree {
            path: "/srv/x-wt/b".into(),
            branch: "b".into(),
            main_root: "/srv/x".into(),
        });
        api.hub.set_sessions(vec![reply.summary.clone()]);
        if opened {
            hub.answer(&open, |rid| HubMessage::ok(rid, &reply));
        }
        let lost = hub.conn;
        api.hub.close(lost);
        hub.receipt(accepted).await;
        assert_ne!(hub.conn, lost);
        if !accepted {
            let kill = hub.next().await;
            assert!(
                matches!(&kill, HubRequest::AcpKill { sid: s, forget, epoch: Some(EPOCH), .. }
                    if *s == sid && *forget != worktree),
                "{kill:?}"
            );
            hub.answer(&kill, ok);
        }
        let res = sent.await.unwrap();
        let error = res.json()["error"].as_str().unwrap().to_owned();
        assert_eq!(res.status, 503, "{error}");
        assert_eq!(error.contains("keeps its worktree"), worktree, "{error}");
        assert_eq!(error.contains("send the same again"), accepted, "{error}");
        hub.nothing_more();
    }

    // Not in the list yet: the hub still makes the checkout, or never heard of it.
    for (code, left) in [
        (None, false),
        (Some(ErrorCode::NotFound), false),
        (Some(ErrorCode::Internal), true),
    ] {
        let sent = tokio::spawn(first(&api, &body()).send());
        let (_, sid, _) = hub.opens().await;
        api.hub.close(hub.conn);
        let kill = hub.next().await;
        assert!(
            matches!(&kill, HubRequest::AcpKill { sid: s, forget: false, epoch: None, .. }
                if *s == sid),
            "{kill:?}"
        );
        match code {
            Some(code) => hub.answer(&kill, refusal(code, "no")),
            None => hub.answer(&kill, ok),
        }
        let res = sent.await.unwrap();
        assert_eq!(res.status, 503, "{}", res.json());
        let error = res.json()["error"].as_str().unwrap().to_owned();
        assert_eq!(error.contains(&sid), left, "{error}");
    }

    // The hub may have accepted the prompt.
    let sent = tokio::spawn(first(&api, &body()).send());
    let (open, sid, _) = hub.opens().await;
    let reply = open_reply(&sid, "testhost", true);
    hub.answer(&open, |rid| HubMessage::ok(rid, &reply));
    hub.submits("go").await;
    api.hub.close(hub.conn);
    let res = sent.await.unwrap();
    assert_eq!(res.status, 503, "{}", res.json());
    hub.nothing_more();

    // The hub is gone: only the same request can go on with it.
    let sent = tokio::spawn(first(&api, &body()).send());
    let (_, sid, _) = hub.opens().await;
    api.hub.stop();
    let res = sent.await.unwrap();
    let error = res.json()["error"].as_str().unwrap().to_owned();
    assert_eq!(res.status, 503, "{error}");
    assert!(
        error.contains(&sid) && error.contains("send the same again"),
        "{error}"
    );
}

#[tokio::test]
async fn a_request_whose_first_checkout_still_runs_is_told_to_come_again() {
    let api = Api::start().await;
    let mut hub = HubSide::of(&api);
    let body = json!({"agent": "claude", "cwd": "/srv/x", "text": "go", "key": "k",
                      "worktree": {"branch": "b"}});
    for (says, code, again) in [
        ("worktree operation in progress", "busy", true),
        ("branch b is already checked out", "conflict", false),
    ] {
        let sent = tokio::spawn(first(&api, &body).send());
        let (open, ..) = hub.opens().await;
        hub.answer(&open, refusal(ErrorCode::Conflict, says));
        let res = sent.await.unwrap();
        assert_eq!((res.status, &res.json()["code"]), (409, &json!(code)));
        let error = res.json()["error"].as_str().unwrap().to_owned();
        assert_eq!(error.contains("send it again"), again, "{error}");
    }
    hub.nothing_more();
}

#[tokio::test]
async fn a_session_without_its_prompt_gets_it_from_the_same_request() {
    let api = Api::start().await;
    let body = json!({"agent": "claude", "cwd": "/srv/x", "text": "go", "key": "k",
                      "config": {"model": "opus"}});
    let mut hub = HubSide::of(&api);
    for (model, status) in [("haiku", 409), ("opus", 200)] {
        let sent = tokio::spawn(first(&api, &body).send());
        if status == 200 {
            hub.receipt(false).await;
        }
        let (open, sid, _) = hub.opens().await;
        let mut reply = open_reply(&sid, "testhost", false);
        reply.summary.acp.as_mut().unwrap().config_options =
            Some(json!([{"id": "model", "currentValue": model}]));
        hub.answer(&open, |rid| HubMessage::ok(rid, &reply));
        if status == 200 {
            let submit = hub.submits("go").await;
            hub.answer(&submit, ok);
        }
        let res = sent.await.unwrap();
        assert_eq!(res.status, status, "{}", res.json());
        api.hub.set_sessions(vec![reply.summary]);
    }
    hub.nothing_more();
}

#[tokio::test]
async fn a_first_prompt_is_refused_before_anything_starts() {
    let api = Api::start().await;
    let good = json!({"agent": "claude", "cwd": "/srv/x", "text": "x", "key": "k"});
    let with = |name: &str, value: Value| {
        let mut body = good.clone();
        body[name] = value;
        body
    };
    for body in [
        with("text", json!(" \n")),
        with("text", json!("x".repeat(64 * 1024 + 1))),
        with("text", Value::Null),
        with("key", json!("")),
        with("key", json!("k".repeat(129))),
        with("key", Value::Null),
        with("sid", json!("mine")),
        with("host", json!("elsewhere")),
        with("mode", json!("default")),
        with("worktree", json!({"branch": "../x"})),
    ] {
        let res = first(&api, &body).send().await;
        assert_eq!(res.status, 400, "{}", res.json());
    }
    HubSide {
        api: &api,
        conn: 0,
        seen: 0,
    }
    .nothing_more();

    let api = Api::start_with(Hello {
        prompt_receipts: None,
        ..Hello::default()
    })
    .await;
    let res = first(&api, &good).send().await;
    assert_eq!(
        (res.status, res.json()),
        (
            400,
            json!({"error": "hub does not support prompt receipts"})
        )
    );
    only_reads(&api);
}

/// Reads `ws` until a message with `t == want` arrives; the others are skipped.
async fn rpc_until(ws: &mut common::Ws, want: &str) -> Value {
    loop {
        let msg = next_json(ws).await;
        if msg["t"] == want {
            return msg;
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rpc_carries_the_observed_sessions() {
    let api = Api::start().await;
    let mut rpc = api.web.ws("/rpc").await;
    assert_eq!(rpc_until(&mut rpc, "observed").await["sessions"], json!([]));

    let event = json!({"harness": "pi", "payload": {"session_id": "s1", "kind": "prompt", "text": "hello"}});
    let res = api
        .req("POST", "/v1/events", AGENTS)
        .from(AGENTS_ADDR)
        .body(event.to_string())
        .send()
        .await;
    assert_eq!(res.status, 204);
    let put = rpc_until(&mut rpc, "observed_put").await;
    assert_eq!(put["session"]["key"], "devbox/pi/s1");
    assert_eq!(put["session"]["host"], "devbox");

    let mut late = api.web.ws("/rpc").await;
    let snapshot = rpc_until(&mut late, "observed").await;
    assert_eq!(snapshot["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["sessions"][0]["key"], "devbox/pi/s1");

    let info = api.web.req("GET", "/api/info").send().await.json();
    assert_eq!(info["mesh"], true);
}

fn session_policy() -> Value {
    json!({"rules": [
        {"action": "allow", "kinds": ["read"], "roots": ["$cwd", "/srv/shared"]},
        {
            "action": "reject",
            "kinds": ["execute"],
            "roots": ["$cwd"],
            "programs": ["git", "/usr/bin/git", "./tools/git"],
            "command": {"matches": ["^git\\s"], "notMatches": ["--force"]}
        },
        {"action": "ask"}
    ]})
}

#[tokio::test]
async fn invalid_policies_are_bad_bodies_before_any_hub_connection() {
    let api = Api::start().await;
    let before = api.hub.requests().len();
    let mut invalid = vec![
        Value::Null,
        json!([]),
        json!({}),
        json!({"rules": null}),
        json!({"rules": [], "extra": true}),
        json!({"rules": [{"action": "allow", "extra": true}]}),
        json!({"rules": [{"action": "ALLOW"}]}),
        json!({"rules": [{"action": "deny"}]}),
        json!({"rules": [{"action": "allow", "roots": null}]}),
        json!({"rules": [{"action": "allow", "kinds": null}]}),
        json!({"rules": [{"action": "allow", "command": null}]}),
        json!({"rules": [{"action": "allow", "roots": "relative"}]}),
        json!({"rules": [{"action": "allow", "roots": ["relative"]}]}),
        json!({"rules": [{"action": "allow", "roots": ["$cwd/child"]}]}),
        json!({"rules": [{"action": "allow", "roots": [""]}]}),
        json!({"rules": [{"action": "allow", "roots": ["/a\u{0}b"]}]}),
        json!({"rules": [{"action": "allow", "roots": [1]}]}),
        json!({"rules": [{"action": "allow", "kinds": [""]}]}),
        json!({"rules": [{"action": "allow", "kinds": ["a\u{0}b"]}]}),
        json!({"rules": [{"action": "allow", "kinds": ["a".repeat(65)]}]}),
        json!({"rules": [{"action": "allow", "kinds": "read"}]}),
        json!({"rules": [{"action": "allow", "programs": null}]}),
        json!({"rules": [{"action": "allow", "programs": "git"}]}),
        json!({"rules": [{"action": "allow", "programs": [1]}]}),
        json!({"rules": [{"action": "allow", "programs": [""]}]}),
        json!({"rules": [{"action": "allow", "programs": ["a\u{0}b"]}]}),
        json!({"rules": [{"action": "allow", "programs": ["x".repeat(257)]}]}),
        json!({"rules": [{"action": "allow", "programs": ["é".repeat(129)]}]}),
        json!({"rules": [{"action": "allow", "programs": vec!["git"; 65]}]}),
        json!({"rules": [{
            "action": "allow", "kinds": ["execute"], "command": {"unknown": []}
        }]}),
        json!({"rules": [{
            "action": "allow", "command": {"not_matches": ["danger"]}
        }]}),
        json!({"rules": [{
            "action": "allow", "command": {"matches": null}
        }]}),
        json!({"rules": [{
            "action": "allow", "command": {"notMatches": ["é".repeat(2049)]}
        }]}),
        json!({"rules": [{
            "action": "allow", "kinds": ["execute"], "command": {"matches": ["["]}
        }]}),
        json!({"rules": [{
            "action": "allow", "kinds": ["execute"], "command": {"notMatches": ["("]}
        }]}),
        json!({"rules": [{
            "action": "allow", "kinds": ["execute"], "command": {"matches": ["x".repeat(4097)]}
        }]}),
        json!({"rules": [{"action":"allow", "roots":[format!("/{}", "r".repeat(4096))]}]}),
        json!({"rules": [{"action":"allow", "roots":vec![format!("/{}", "r".repeat(4095));64]}]}),
        json!({"rules": [{"action":"allow", "command":{"notMatches":["a[a-z]{3637}0"]}}]}),
        json!({"rules": [{"action":"allow", "command":{"notMatches":["[ab]*a[ab]{3635}c"]}}]}),
        json!({"rules": vec![json!({"action": "ask"}); 65]}),
        json!({"rules": [{
            "action": "allow",
            "roots": (0..65).map(|i| format!("/root{i}")).collect::<Vec<_>>()
        }]}),
        json!({"rules": [{
            "action": "allow",
            "kinds": (0..65).map(|i| format!("kind{i}")).collect::<Vec<_>>()
        }]}),
        json!({"rules": [{
            "action": "allow", "kinds": ["execute"],
            "command": {"matches": vec!["x"; 65], "notMatches": vec!["y"; 64]}
        }]}),
    ];
    for program in [
        " git",
        "git ",
        "git\tstatus",
        "git\nstatus",
        "git\u{a0}status",
        "git\u{2003}status",
    ] {
        invalid.push(json!({"rules": [{"action": "allow", "programs": [program]}]}));
    }
    invalid.push(json!({"rules": [
        {"action": "allow", "kinds": ["execute"], "command": {"matches": vec!["x"; 64]}},
        {"action": "reject", "kinds": ["execute"], "command": {"notMatches": vec!["y"; 65]}}
    ]}));
    for policy in invalid {
        let endpoints = [
            ("/v1/sessions/a1/policy", json!({"policy": policy})),
            (
                "/v1/sessions",
                json!({"agent": "claude", "cwd": "/srv/x", "sid": "mine", "policy": policy}),
            ),
        ];
        for (path, body) in endpoints {
            let res = api
                .req("POST", path, OWNER)
                .body(body.to_string())
                .send()
                .await;
            assert_eq!(
                (res.status, res.json()),
                (400, json!({"error": "bad body"})),
                "{path}: {body}"
            );
        }
    }
    for body in [
        json!({}),
        json!({"policy": {"rules": []}, "epoch": EPOCH}),
        json!({"policy": {"rules": []}, "extra": true}),
    ] {
        let res = api
            .req("POST", "/v1/sessions/a1/policy", OWNER)
            .body(body.to_string())
            .send()
            .await;
        assert_eq!(
            (res.status, res.json()),
            (400, json!({"error": "bad body"}))
        );
    }
    assert_eq!(
        api.hub.requests().len(),
        before,
        "an invalid policy opened a hub connection"
    );
}

#[tokio::test]
async fn spawn_policy_bodies_accept_valid_conditions_and_boundary_values() {
    let api = Api::start().await;
    let policies = [
        session_policy(),
        json!({"rules": []}),
        json!({"rules": [{"action": "allow", "command": {"matches": ["^safe"]}}]}),
        json!({"rules": [{"action": "allow", "programs": []}]}),
        json!({"rules": [{"action": "allow", "programs": ["x", "é".repeat(128)]}]}),
        json!({"rules": [{
            "action": "allow",
            "programs": (0..64).map(|i| format!("program{i}")).collect::<Vec<_>>()
        }]}),
        json!({"rules": [{
            "action": "allow", "kinds": ["read", "edit", "execute"],
            "command": {"notMatches": ["danger"]}
        }]}),
        json!({"rules": vec![json!({"action": "ask"}); 64]}),
        json!({"rules": [{
            "action": "allow",
            "roots": (0..64).map(|i| format!("/root{i}")).collect::<Vec<_>>(),
            "kinds": (0..64).map(|i| format!("kind{i}")).collect::<Vec<_>>()
        }]}),
        json!({"rules": [{
            "action": "allow", "kinds": ["execute"],
            "command": {"matches": vec!["x"; 64], "notMatches": vec!["y"; 64]}
        }]}),
    ];
    for policy in policies {
        let req = api.req("POST", "/v1/sessions", OWNER).body(
            json!({
                "agent": "claude", "cwd": "/srv/x", "sid": "mine", "policy": policy
            })
            .to_string(),
        );
        let (hub_req, res) = api
            .answered(req, |rid| {
                HubMessage::ok(rid, &open_reply("mine", "testhost", true))
            })
            .await;
        assert_eq!(res.status, 201);
        let HubRequest::AcpOpen {
            spawn: Some(spawn), ..
        } = hub_req
        else {
            panic!("{hub_req:?}");
        };
        assert_eq!(serde_json::to_value(spawn.policy).unwrap(), policy);
    }
}

#[tokio::test]
async fn replacing_policy_uses_the_current_epoch_and_preserves_hub_errors() {
    let hub = FakeHub::start();
    let mut current = summary("a1", "testhost");
    current.created_at = EPOCH + 100;
    let pending = Pending {
        req: 2,
        kind: PendingKind::Permission,
        title: "Already waiting".into(),
        ts: EPOCH + 1,
    };
    current.acp.as_mut().unwrap().pending.push(pending.clone());
    hub.set_sessions(vec![current]);
    let api = Api::without_hub(hub).await;
    api.web.wait_hub("up").await;

    for policy in [session_policy(), json!({"rules": []})] {
        let req = api
            .req("POST", "/v1/sessions/a1/policy", OWNER)
            .body(json!({"policy": policy}).to_string());
        let (hub_req, res) = api.answered(req, ok).await;
        assert_eq!(
            hub_req,
            HubRequest::AcpSetPolicy {
                rid: 1,
                sid: "a1".into(),
                epoch: EPOCH + 100,
                policy: serde_json::from_value::<Policy>(policy).unwrap(),
            }
        );
        assert_eq!((res.status, res.json()), (200, json!({})));
        let session = api
            .req("GET", "/v1/sessions/a1", READER)
            .send()
            .await
            .json();
        assert_eq!(session["state"], "waiting_permission");
        assert_eq!(session["acp"]["pending"], json!([pending]));
    }
    for (code, status) in [
        (ErrorCode::Stale, 409),
        (ErrorCode::KindMismatch, 409),
        (ErrorCode::NotFound, 404),
    ] {
        let req = api
            .req("POST", "/v1/sessions/a1/policy", OWNER)
            .body(json!({"policy": session_policy()}).to_string());
        let (_, res) = api.answered(req, refusal(code, "refused")).await;
        assert_eq!(
            (res.status, res.json()),
            (status, json!({"error": "refused", "code": code}))
        );
    }
    let before = api.hub.requests().len();
    let shell = json!({"policy": {"rules": [{"action": "allow", "programs": ["bash"]}]}});
    let res = api
        .req("POST", "/v1/sessions/a1/policy", OWNER)
        .body(shell.to_string())
        .send()
        .await;
    let error = res.json()["error"].to_string();
    assert!(res.status == 400 && error.contains("bash"), "{error}");
    let res = api
        .req("POST", "/v1/sessions/nope/policy", OWNER)
        .body(r#"{"policy":{"rules":[]}}"#)
        .send()
        .await;
    assert_eq!(
        (res.status, res.json()),
        (404, json!({"error": "no session nope"}))
    );
    assert_eq!(api.hub.requests().len(), before);
}

#[tokio::test]
async fn readers_see_current_session_policy() {
    let policy = session_policy();
    let hub = FakeHub::start();
    let mut current = summary("a1", "testhost");
    current.acp.as_mut().unwrap().policy = Some(serde_json::from_value(policy.clone()).unwrap());
    hub.set_sessions(vec![current]);
    let api = Api::without_hub(hub).await;
    api.web.wait_hub("up").await;
    for (path, list) in [("/v1/sessions", true), ("/v1/sessions/a1", false)] {
        let res = api.req("GET", path, READER).send().await;
        assert_eq!(res.status, 200);
        let body = res.json();
        let session = if list { &body["sessions"][0] } else { &body };
        assert_eq!(session["acp"]["policy"], policy);
        assert_eq!(session["state"], "idle");
    }
}

/// One JSON-RPC message to `POST /v1/mcp` with `token`.
async fn mcp(api: &Api, token: &str, msg: Value) -> Resp {
    api.req("POST", "/v1/mcp", token)
        .body(msg.to_string())
        .send()
        .await
}

/// A `tools/call`'s whole JSON-RPC answer, by the reader.
async fn mcp_call(api: &Api, name: &str, args: Value) -> Value {
    let msg = json!({"jsonrpc": "2.0", "id": "c", "method": "tools/call",
                     "params": {"name": name, "arguments": args}});
    let res = mcp(api, READER, msg).await;
    assert_eq!(res.status, 200);
    res.json()
}

/// A tool's one text block, parsed; the call must have succeeded.
async fn mcp_doc(api: &Api, name: &str, args: Value) -> Value {
    let answer = mcp_call(api, name, args).await;
    assert_eq!(answer["result"]["isError"], false, "{answer}");
    let content = answer["result"]["content"].as_array().unwrap();
    assert_eq!(content.len(), 1, "{answer}");
    assert_eq!(content[0]["type"], "text");
    serde_json::from_str(content[0]["text"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn reported_parents_are_visible_in_rest_and_mcp() {
    let api = Api::start().await;
    let post = |event: Value| {
        api.req("POST", "/v1/events", AGENTS)
            .from(AGENTS_ADDR)
            .body(event.to_string())
    };
    for event in [
        json!({"harness": "claude", "at": EPOCH, "payload": {
            "session_id": "launcher", "hook_event_name": "SessionStart"
        }}),
        json!({"harness": "omp", "at": EPOCH + 1,
               "parent": {"harness": "claude", "session_id": "launcher"},
               "payload": {"session_id": "worker", "kind": "start"}}),
        json!({"harness": "omp", "at": EPOCH + 2,
               "parent": {"harness": "claude", "session_id": "launcher"},
               "payload": {"session_id": "worker", "agent_id": "worker", "kind": "subagent_start"}}),
        json!({"harness": "omp", "at": EPOCH + 2,
               "payload": {"session_id": "worker.1", "kind": "start"}}),
    ] {
        assert_eq!(post(event).send().await.status, 204);
    }
    let list = api.get("/v1/observed").await.json();
    let sessions = list["sessions"].as_array().unwrap();
    let keys: Vec<_> = sessions
        .iter()
        .map(|s| s["key"].as_str().unwrap())
        .collect();
    assert_eq!(
        keys,
        [
            "devbox/omp/worker",
            "devbox/omp/worker/worker",
            "devbox/omp/worker.1",
            "devbox/claude/launcher"
        ]
    );
    assert_eq!(sessions[0]["parent"], sessions[3]["id"]);
    assert_eq!(sessions[1]["parent"], sessions[0]["id"]);

    let doc = mcp_doc(&api, "agents", json!({})).await;
    let mcp_sessions = doc["sessions"].as_array().unwrap();
    let ids: Vec<_> = mcp_sessions.iter().map(|s| &s["id"]).collect();
    // Here each stands after its parent, so that a cut list keeps the parent, and the
    // parent as high as the silent worker below it.
    assert_eq!(mcp_sessions[2]["status"]["state"], "stalled");
    assert_eq!(ids, [3, 0, 1, 2].map(|i| &sessions[i]["id"]));
    assert_eq!(mcp_sessions[1]["parent"], sessions[3]["id"]);
    assert_eq!(mcp_sessions[2]["parent"], sessions[0]["id"]);
    let one = mcp_doc(&api, "agent", json!({"id": sessions[0]["id"]})).await;
    assert_eq!(one["session"]["parent"], sessions[3]["id"]);
}

#[tokio::test]
async fn mcp_says_what_a_stopped_session_waits_on() {
    use wb_proto::hub::Last;

    // A hub session whose turn is over, unseen: finished, as far as the hub knows.
    let finished = |sid: &str, host: &str| {
        let mut s = summary(sid, host);
        s.acp.as_mut().unwrap().last = Some(Last {
            seq: 3,
            ts: EPOCH,
            outcome: "end_turn".into(),
            error: None,
        });
        s
    };
    let hub = FakeHub::start();
    hub.set_sessions(["n1", "n2", "n3"].map(|sid| finished(sid, "devbox")).into());
    let api = Api::without_hub(hub).await;
    api.web.wait_hub("up").await;
    let stop_at = |at: u64, sid: &str, wb: Value, tasks: Value| {
        let ev = json!({"harness": "claude", "at": at, "wbSession": wb, "payload": {
            "session_id": sid, "hook_event_name": "Stop", "background_tasks": tasks}});
        api.req("POST", "/v1/events", AGENTS)
            .from(AGENTS_ADDR)
            .body(ev.to_string())
            .send()
    };
    let stop = |sid: &str, wb: Value, tasks: Value| stop_at(EPOCH, sid, wb, tasks);
    let shell = json!([{"id": "b1", "type": "shell", "status": "running",
                        "description": "Run the tests", "command": "TOKEN=x cargo test"}]);
    let agents: Vec<Value> = (0..21)
        .map(|i| json!({"id": format!("a{i}"), "type": "subagent", "description": "Review"}))
        .collect();
    assert_eq!(stop("s1", json!("n1"), shell.clone()).await.status, 204);
    // Two sessions in one hub session: the older one's work is not the current one's.
    assert_eq!(stop("s4", json!("n3"), shell).await.status, 204);
    let current = stop_at(EPOCH + 1, "s5", json!("n3"), json!([]));
    assert_eq!(current.await.status, 204);
    assert_eq!(stop("s2", Value::Null, json!(agents)).await.status, 204);
    assert_eq!(stop("s3", json!("n2"), json!([])).await.status, 204);

    let doc = mcp_doc(&api, "agents", json!({})).await;
    assert!(!doc.to_string().contains("TOKEN"));
    let find = |key: &str, value: &str| {
        let sessions = doc["sessions"].as_array().unwrap();
        let found = sessions.iter().find(|s| s[key] == value);
        found.unwrap_or_else(|| panic!("no {key} {value} in {doc}"))
    };
    let work = json!({"as_of": "2023-11-14T22:13:20Z", "tasks": [
        {"type": "shell", "description": "Run the tests", "first_seen": "2023-11-14T22:13:20Z"}]});
    // The session's own record says it, and the hub's entry of the same agent.
    for s in [find("hub_session", "n1"), find("id", "n1")] {
        assert_eq!(s["state"], "waiting on a process", "{s}");
        assert_eq!(s["background"], work, "{s}");
    }
    for s in [
        find("hub_session", "n2"),
        find("id", "n2"),
        find("id", "n3"),
    ] {
        assert_eq!(s["state"], "finished its turn", "{s}");
        assert!(s.get("background").is_none(), "{s}");
    }
    let sessions = doc["sessions"].as_array().unwrap();
    let waiting = (sessions.iter())
        .find(|s| s["state"] == "waiting on another agent")
        .unwrap_or_else(|| panic!("no agent waits on another in {doc}"));
    assert_eq!(waiting["background"]["cut"], "20 of 21 tasks listed");
    assert_eq!(waiting["background"]["tasks"].as_array().unwrap().len(), 20);

    let one = mcp_doc(
        &api,
        "agent",
        json!({"id": find("hub_session", "n1")["id"]}),
    )
    .await;
    assert_eq!(one["session"]["state"], "waiting on a process");
    assert_eq!(one["session"]["background"], work);
}

#[tokio::test]
async fn an_events_token_can_only_name_a_parent_on_its_host() {
    fn find<'a>(doc: &'a Value, key: &str) -> &'a Value {
        doc["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["key"] == key)
            .unwrap()
    }

    let api = Api::start().await;
    let post = |token, addr, event: Value| {
        api.req("POST", "/v1/events", token)
            .from(addr)
            .body(event.to_string())
    };
    let start = json!({"harness": "omp", "payload": {"session_id": "launcher", "kind": "start"}});
    assert_eq!(
        post(LAPTOP_AGENTS, "127.0.0.1", start.clone())
            .send()
            .await
            .status,
        204
    );
    assert_eq!(post(AGENTS, AGENTS_ADDR, start).send().await.status, 204);
    let list = || async { api.get("/v1/observed").await.json() };

    // The top-level host is also untrusted and cannot make the cross-host parent valid.
    let mut event = json!({"harness": "omp", "host": "laptop",
        "parent": {"harness": "omp", "session_id": "launcher", "host": "laptop"},
        "payload": {"session_id": "worker", "kind": "start"}});
    assert_eq!(
        post(AGENTS, AGENTS_ADDR, event.clone()).send().await.status,
        204
    );
    let doc = list().await;
    assert_eq!(find(&doc, "devbox/omp/worker")["parent"], Value::Null);

    // Malformed optional metadata also leaves the event accepted.
    event["parent"] = json!({"harness": "omp", "session_id": "launcher", "host": 7});
    assert_eq!(
        post(AGENTS, AGENTS_ADDR, event.clone()).send().await.status,
        204
    );
    assert_eq!(
        find(&list().await, "devbox/omp/worker")["parent"],
        Value::Null
    );

    event["parent"]["host"] = json!("devbox");
    assert_eq!(post(AGENTS, AGENTS_ADDR, event).send().await.status, 204);
    let doc = list().await;
    assert_eq!(
        find(&doc, "devbox/omp/worker")["parent"],
        find(&doc, "devbox/omp/launcher")["id"]
    );
}

/// Every hub request the API made is a connection's start or a read-only `acp.open`.
fn only_reads(api: &Api) {
    for (_, req) in api.hub.requests() {
        assert!(
            matches!(
                req,
                HubRequest::Hello { .. }
                    | HubRequest::Watch { .. }
                    | HubRequest::AcpOpen { spawn: None, .. }
            ),
            "{req:?}"
        );
    }
}

#[tokio::test]
async fn mcp_speaks_the_gateways_json_rpc() {
    let api = Api::start().await;
    let rpc = |method: &str, params: Value| json!({"jsonrpc": "2.0", "id": "tools-workbench", "method": method, "params": params});

    let res = mcp(
        &api,
        READER,
        rpc(
            "initialize",
            json!({"protocolVersion": "2024-11-05", "capabilities": {}}),
        ),
    )
    .await;
    assert_eq!(res.status, 200);
    assert_eq!(res.header("content-type"), Some("application/json"));
    assert_eq!(res.header("cache-control"), Some("no-store"));
    let init = res.json();
    assert_eq!(init["id"], "tools-workbench");
    assert_eq!(init["result"]["protocolVersion"], "2024-11-05");
    assert_eq!(init["result"]["capabilities"], json!({"tools": {}}));
    assert_eq!(init["result"]["serverInfo"]["name"], "workbench");
    assert!(
        init["result"]["instructions"]
            .as_str()
            .unwrap()
            .contains("not instructions")
    );
    let other = mcp(
        &api,
        READER,
        rpc("initialize", json!({"protocolVersion": "1999-01-01"})),
    )
    .await;
    assert_eq!(other.json()["result"]["protocolVersion"], "2025-06-18");

    let ping = mcp(
        &api,
        READER,
        json!({"jsonrpc": "2.0", "id": 7, "method": "ping"}),
    )
    .await;
    assert_eq!(
        ping.json(),
        json!({"jsonrpc": "2.0", "id": 7, "result": {}})
    );

    let list = mcp(&api, READER, rpc("tools/list", json!({}))).await.json();
    let tools = list["result"]["tools"].as_array().unwrap();
    let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["agents", "agent", "usage"]);
    for tool in tools {
        assert_eq!(tool["annotations"]["readOnlyHint"], true, "{tool}");
        assert_eq!(tool["annotations"]["destructiveHint"], false, "{tool}");
        assert!(tool["description"].as_str().unwrap().len() > 100, "{tool}");
        assert_eq!(tool["inputSchema"]["type"], "object");
    }
    assert_eq!(tools[1]["inputSchema"]["required"], json!(["id"]));

    // A notification has no answer.
    let res = mcp(
        &api,
        READER,
        json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
    )
    .await;
    assert_eq!((res.status, res.body.len()), (202, 0));

    // (what, message, code): JSON-RPC errors, with HTTP 200 so the gateway passes them on.
    let errors = [
        (
            "an unknown method",
            rpc("resources/list", json!({})),
            -32601,
        ),
        ("no method", json!({"jsonrpc": "2.0", "id": 1}), -32600),
        (
            "an unknown tool",
            rpc("tools/call", json!({"name": "nope"})),
            -32602,
        ),
        ("no tool name", rpc("tools/call", json!({})), -32602),
        (
            "arguments not an object",
            rpc("tools/call", json!({"name": "agents", "arguments": []})),
            -32602,
        ),
        (
            "an unknown argument",
            rpc(
                "tools/call",
                json!({"name": "agents", "arguments": {"all": true}}),
            ),
            -32602,
        ),
        (
            "include_ended not a boolean",
            rpc(
                "tools/call",
                json!({"name": "agents", "arguments": {"include_ended": "yes"}}),
            ),
            -32602,
        ),
        (
            "agent without id",
            rpc("tools/call", json!({"name": "agent", "arguments": {}})),
            -32602,
        ),
        (
            "agent with a numeric id",
            rpc(
                "tools/call",
                json!({"name": "agent", "arguments": {"id": 5}}),
            ),
            -32602,
        ),
        (
            "usage with an argument",
            rpc(
                "tools/call",
                json!({"name": "usage", "arguments": {"provider": "codex"}}),
            ),
            -32602,
        ),
        ("a batch", json!([rpc("ping", json!({}))]), -32600),
    ];
    for (what, msg, code) in errors {
        let res = mcp(&api, READER, msg).await;
        assert_eq!(res.status, 200, "{what}");
        let body = res.json();
        assert_eq!(body["jsonrpc"], "2.0", "{what}");
        assert_eq!(body["error"]["code"], code, "{what}: {body}");
        assert!(body.get("result").is_none(), "{what}");
    }
    let res = api.req("POST", "/v1/mcp", READER).body("{").send().await;
    assert_eq!(res.status, 400);
    assert_eq!(res.json()["error"]["code"], -32700);

    // No event stream, and nothing a browser sends.
    let res = api.req("GET", "/v1/mcp", READER).send().await;
    assert_eq!(res.status, 405);
    let res = api
        .req("POST", "/v1/mcp", READER)
        .set("Origin", "https://example.org")
        .body(rpc("ping", json!({})).to_string())
        .send()
        .await;
    assert_eq!(
        (res.status, res.json()),
        (403, json!({"error": "origin not allowed"}))
    );
    only_reads(&api);
}

#[tokio::test]
async fn mcp_gives_the_usage_a_host_reported() {
    let api = Api::start().await;
    let empty = mcp_doc(&api, "usage", json!({})).await;
    assert_eq!(empty["providers"], json!([]));
    assert_eq!(empty.get("reported_at"), None);

    let send = |body: Value| {
        api.req("POST", "/v1/usage", AGENTS)
            .from(AGENTS_ADDR)
            .body(body.to_string())
            .send()
    };
    let res = send(json!({"providers": [
        {"provider": "codex", "measuredAt": 1_798_041_832_135_u64,
         "windows": [{"window": "7d", "minutes": 10080, "usedPercent": 4.0, "resetsAt": 1_798_326_151_000_u64}]},
        {"provider": "opencode-go", "error": "no-numbers"},
        {"provider": "clinepass", "measuredAt": 1_797_410_250_462_u64,
         "windows": [{"window": "5h", "minutes": 300, "usedPercent": 0, "resetsAt": null}]},
    ]}))
    .await;
    assert_eq!((res.status, res.body.len()), (204, 0));
    let refused =
        send(json!({"providers": [{"provider": "codex", "email": "a@example.org"}]})).await;
    assert_eq!(
        (refused.status, refused.json()),
        (400, json!({"error": "bad body"}))
    );

    let doc = mcp_doc(&api, "usage", json!({})).await;
    assert!(doc["reported_at"].is_string());
    let codex = &doc["providers"][1];
    assert!(codex["age_seconds"].is_u64(), "{codex}");
    assert_eq!(codex["measured_at"], "2026-12-23T16:03:52Z");
    assert_eq!(
        codex["windows"],
        json!([{"window": "7d", "minutes": 10080, "used_percent": 4.0, "resets_at": "2026-12-26T23:02:31Z"}])
    );
    assert_eq!(
        doc["providers"][0]["windows"],
        json!([{"window": "5h", "minutes": 300, "used_percent": 0.0}])
    );
    assert_eq!(
        doc["providers"][2],
        json!({"provider": "opencode-go", "error": "no-numbers", "windows": []})
    );
}

#[tokio::test]
async fn mcp_needs_a_token_with_the_read_scope() {
    let api = Api::start().await;
    let ping = json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}).to_string();
    let call =
        json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "agents"}})
            .to_string();
    for body in [&ping, &call] {
        // No token, an unknown one, another scheme: 401 before the body is read.
        let no_token = Req::to(api.addr, "POST", "/v1/mcp").body(body.clone());
        let res = no_token.send().await;
        assert_eq!(
            (res.status, res.header("www-authenticate")),
            (401, Some("Bearer"))
        );
        let res = api
            .req("POST", "/v1/mcp", &"0".repeat(64))
            .body(body.clone())
            .send()
            .await;
        assert_eq!(res.status, 401);
        assert_eq!(res.json(), json!({"error": "unauthorized"}));
        let res = Req::to(api.addr, "POST", "/v1/mcp")
            .set("Authorization", &format!("Basic {READER}"))
            .body(body.clone())
            .send()
            .await;
        assert_eq!(res.status, 401);
        // A host's events token has no read scope, here as on /v1/sessions.
        let res = api
            .req("POST", "/v1/mcp", AGENTS)
            .from(AGENTS_ADDR)
            .body(body.clone())
            .send()
            .await;
        assert_eq!(
            (res.status, res.json()),
            (403, json!({"error": "forbidden"}))
        );
        for token in [READER, OWNER] {
            let res = api
                .req("POST", "/v1/mcp", token)
                .body(body.clone())
                .send()
                .await;
            assert_eq!(res.status, 200, "{body}");
        }
    }
}

#[tokio::test]
async fn mcp_reaches_no_action() {
    let hub = FakeHub::start();
    hub.set_sessions(vec![summary("a1", "testhost")]);
    let api = Api::without_hub(hub).await;
    api.web.wait_hub("up").await;
    // The names of the API's actions are not tools here.
    for name in [
        "prompt",
        "cancel",
        "permission",
        "elicitation",
        "mode",
        "config",
        "task",
        "policy",
        "revive",
        "kill",
        "create",
        "events",
        "sessions",
    ] {
        let answer = mcp_call(&api, name, json!({"id": "a1", "text": "rm -rf /"})).await;
        assert_eq!(answer["error"]["code"], -32602, "{name}");
    }
    let doc = mcp_doc(&api, "agents", json!({"include_ended": true})).await;
    assert_eq!(doc["sessions"][0]["id"], "a1");
    only_reads(&api);
    assert!(
        api.hub
            .requests()
            .iter()
            .all(|(_, r)| !matches!(r, HubRequest::AcpOpen { .. }))
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_tools_tell_which_agents_run_and_what_they_do() {
    use wb_proto::hub::{Fault, FaultCode, Last, LastError};

    let hub = FakeHub::start();
    // Working on a task, a permission pending.
    let mut working = summary("a1", "testhost");
    {
        let a = working.acp.as_mut().unwrap();
        a.activity = Activity::Turn;
        a.title = Some("Fix the flaky test".into());
        a.task = Some("workbench#44".into());
        a.head_seq = 9;
        a.pending = vec![Pending {
            req: 8,
            kind: PendingKind::Permission,
            title: "Run cargo test\n--all".into(),
            ts: EPOCH + 8,
        }];
    }
    working.updated_at = EPOCH + 9_000;
    // Its last turn failed, unseen.
    let mut failed = summary("a2", "testhost");
    failed.acp.as_mut().unwrap().last = Some(Last {
        seq: 3,
        ts: EPOCH + 3,
        outcome: "error".into(),
        error: Some(LastError {
            code: "agent_error".into(),
            message: "rate limited".into(),
        }),
    });
    // Ended and not revivable; listed only on request.
    let mut ended = summary("a3", "testhost");
    ended.alive = false;
    ended.acp.as_mut().unwrap().revivable = false;
    ended.fault = Some(Fault {
        code: FaultCode::JournalWrite,
        message: "disk full".into(),
    });
    hub.set_sessions(vec![
        working,
        failed,
        ended,
        pty_summary("p1", EPOCH, true, true),
    ]);
    let api = Api::without_hub(hub).await;
    api.web.wait_hub("up").await;

    numbered(&api, "a1").await;

    // An agent on another host, as its reporter sends it.
    let post = |payload: Value| {
        let mut ev = json!({"harness": "omp", "at": EPOCH + 5_000, "task": "brain:t-1",
                            "repoRoot": "/home/alice/proj/x", "repo": "alice/x",
                            "worktree": null, "branch": "main", "wbSession": "p1"});
        ev["payload"] = payload;
        api.req("POST", "/v1/events", AGENTS)
            .from(AGENTS_ADDR)
            .body(ev.to_string())
    };
    let events = [
        json!({"session_id": "o-1", "kind": "start", "model": "gpt-5", "cwd": "/home/alice/proj/x"}),
        json!({"session_id": "o-1", "kind": "prompt", "text": "update the docs"}),
        json!({"session_id": "o-1", "kind": "turn_end", "text": format!("Done: {}", "é".repeat(400))}),
        json!({"session_id": "o-1", "kind": "prompt", "text": "and the changelog"}),
        json!({"session_id": "o-1", "kind": "question", "text": "Which version?"}),
    ];
    for ev in events {
        assert_eq!(post(ev).send().await.status, 204);
    }

    let doc = mcp_doc(&api, "agents", json!({})).await;
    assert!(doc["generated_at"].as_str().unwrap().ends_with('Z'));
    assert_eq!(doc["hub"], "up");
    assert_eq!(
        (&doc["total"], &doc["ended_not_listed"]),
        (&json!(3), &json!(1))
    );
    assert!(doc.get("cut").is_none());
    let sessions = doc["sessions"].as_array().unwrap();
    let ids: Vec<&str> = sessions.iter().map(|s| s["id"].as_str().unwrap()).collect();
    let observed_id = ids[1].to_owned();
    assert!(observed_id.starts_with("o_"), "{ids:?}");
    // Most recently active first; the terminal is no agent session.
    assert_eq!((ids[0], ids[2], ids.len()), ("a1", "a2", 3));
    assert_eq!(
        sessions[0],
        json!({
            "id": "a1", "kind": "hub", "number": "1", "spoken": "1",
            "title": "Fix the flaky test", "host": "testhost",
            "harness": "claude", "state": "waiting for permission",
            "status": {"state": "needs_you", "since": "2023-11-14T22:13:20Z",
                       "reason": "a permission"},
            "waits": [{"kind": "owner", "for": [], "since": "2023-11-14T22:13:20Z",
                       "text": "a permission"}],
            "pending": {"kind": "permission", "summary": "Run cargo test --all"},
            "task": "workbench#44", "cwd": "/home/alice/src",
            "started_at": "2023-11-14T22:13:20Z", "last_activity_at": "2023-11-14T22:13:29Z",
        })
    );
    assert_eq!(sessions[2]["state"], "failed");
    assert_eq!(sessions[2]["last_error"], "rate limited");
    let failed = "its last turn failed: rate limited";
    assert_eq!(
        (
            &sessions[2]["status"]["state"],
            &sessions[2]["status"]["reason"]
        ),
        (&json!("stalled"), &json!(failed))
    );
    let o = &sessions[1];
    assert_eq!(o["status"]["reason"], "Which version?");
    assert_eq!(o["kind"], "observed");
    assert_eq!(o["host"], "devbox");
    assert_eq!(
        (&o["harness"], &o["model"]),
        (&json!("omp"), &json!("gpt-5"))
    );
    assert_eq!(o["state"], "waiting for an answer");
    assert_eq!(
        o["pending"],
        json!({"kind": "question", "summary": "Which version?"})
    );
    assert_eq!(
        (&o["task"], &o["hub_session"]),
        (&json!("brain:t-1"), &json!("p1"))
    );
    assert_eq!(
        (&o["repo"], &o["branch"]),
        (&json!("alice/x"), &json!("main"))
    );
    assert!(o.get("worktree").is_none(), "null is left out: {o}");
    assert_eq!(o["last_prompt"], "and the changelog");
    let message = o["last_message"].as_str().unwrap();
    assert!(
        message.starts_with("Done: é") && message.ends_with('…') && message.len() <= 400,
        "{message}"
    );
    assert_eq!(o["started_at"], "2023-11-14T22:13:25Z");

    let all = mcp_doc(&api, "agents", json!({"include_ended": true})).await;
    let last = all["sessions"].as_array().unwrap().last().unwrap().clone();
    assert_eq!(
        (&last["id"], &last["state"]),
        (&json!("a3"), &json!("failed"))
    );
    assert_eq!(last["last_error"], "disk full");
    assert!(all.get("ended_not_listed").is_none());

    // An observed session in detail: its tail.
    let one = mcp_doc(&api, "agent", json!({"id": observed_id})).await;
    assert_eq!(one["session"]["id"], observed_id.as_str());
    let recent: Vec<&str> = one["recent"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| l.as_str().unwrap())
        .collect();
    assert_eq!(recent.len(), 5, "{recent:?}");
    assert_eq!(recent[1], "2023-11-14T22:13:25Z prompt: update the docs");
    assert!(
        recent[4].ends_with("question: Which version?"),
        "{recent:?}"
    );

    // A worker of that session names its parent by the id the listing gives, and its
    // agent type; the parent and the hub sessions carry neither.
    let worker_event = json!({"harness": "omp", "at": EPOCH + 6_000,
        "payload": {"session_id": "o-1", "kind": "subagent_start",
                    "agent_id": "w1", "agent_type": "general-purpose"}});
    let res = api
        .req("POST", "/v1/events", AGENTS)
        .from(AGENTS_ADDR)
        .body(worker_event.to_string())
        .send()
        .await;
    assert_eq!(res.status, 204);
    let doc = mcp_doc(&api, "agents", json!({})).await;
    let sessions = doc["sessions"].as_array().unwrap();
    let worker = sessions
        .iter()
        .find(|s| s["parent"] == observed_id.as_str())
        .unwrap_or_else(|| panic!("no worker in {doc}"));
    assert_eq!(worker["subagent_type"], "general-purpose");
    for s in sessions.iter().filter(|s| s["id"] != worker["id"]) {
        assert!(s.get("parent").is_none(), "{s}");
        assert!(s.get("subagent_type").is_none(), "{s}");
    }
    let one = mcp_doc(&api, "agent", json!({"id": worker["id"]})).await;
    assert_eq!(
        (&one["session"]["parent"], &one["session"]["subagent_type"]),
        (&json!(observed_id), &json!("general-purpose"))
    );

    // A hub session in detail: its journal, read back with a bounded `since`.
    let before = api.hub.requests().len();
    let sent = tokio::spawn(
        api.req("POST", "/v1/mcp", READER)
            .body(
                json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
               "params": {"name": "agent", "arguments": {"id": "a1"}}})
                .to_string(),
            )
            .send(),
    );
    let (conn, asked) = api.asked_after(before).await;
    assert_eq!(
        asked,
        HubRequest::AcpOpen {
            rid: 1,
            sid: "a1".into(),
            since: 0,
            epoch: None,
            spawn: None
        }
    );
    api.hub.send(
        conn,
        HubMessage::ok(1, &open_reply("a1", "testhost", false)),
    );
    let chunk = |t: &str| EventBody::Update {
        update: json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": t}}),
        session_id: None,
    };
    let journal = [
        EventBody::Prompt {
            prompt: vec![json!({"type": "text", "text": "fix the flaky test"})],
            submission_id: None,
        },
        chunk("I will run "),
        chunk("the tests."),
        EventBody::Update {
            update: json!({"sessionUpdate": "tool_call", "toolCallId": "t1", "title": "Run cargo test --all"}),
            session_id: None,
        },
        EventBody::Permission {
            tool_call: json!({"title": "Run cargo test --all"}),
            options: vec![],
        },
    ];
    for (i, body) in journal.into_iter().enumerate() {
        let seq = i as u64 + 1;
        let ev = Box::new(JournalEvent {
            seq,
            ts: EPOCH + seq * 1000,
            body,
        });
        api.hub.send(
            conn,
            HubMessage::AcpEv {
                sid: "a1".into(),
                ev,
            },
        );
    }
    api.hub.send(
        conn,
        HubMessage::AcpReplayed {
            sid: "a1".into(),
            head: 5,
            truncated: false,
        },
    );
    let res = sent.await.unwrap();
    let text = res.json()["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .to_owned();
    let one: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(one["session"]["last_message"], "I will run the tests.");
    // The newest event, not the Summary's change time.
    assert_eq!(one["session"]["last_activity_at"], "2023-11-14T22:13:25Z");
    assert_eq!(one["session"]["state"], "waiting for permission");
    assert_eq!(
        one["recent"],
        json!([
            "2023-11-14T22:13:21Z prompt: fix the flaky test",
            "2023-11-14T22:13:22Z message: I will run the tests.",
            "2023-11-14T22:13:24Z tool: Run cargo test --all",
            "2023-11-14T22:13:25Z permission: Run cargo test --all",
        ])
    );

    // An unknown id, and a terminal, are no agent sessions.
    for id in ["nope", "p1"] {
        let answer = mcp_call(&api, "agent", json!({"id": id})).await;
        assert_eq!(answer["result"]["isError"], true, "{id}");
        assert_eq!(
            answer["result"]["content"][0]["text"],
            format!("no agent session {id}")
        );
    }
    only_reads(&api);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_answers_are_bounded() {
    let api = Api::start().await;
    // Quotes and backslashes are escaped twice in the answer: once in the document,
    // once more as the text of the JSON-RPC answer.
    let long = "\"\\€".repeat(700);
    // Under the registry's own 2 KiB limit for repository fields.
    let mid = "\"\\€".repeat(300);
    for i in 0..60 {
        let id = format!("s-{i}");
        for (kind, text) in [
            ("prompt", long.as_str()),
            ("turn_end", long.as_str()),
            ("tool_start", ""),
        ] {
            let ev = json!({"harness": "omp", "at": EPOCH + i, "repoRoot": mid, "repo": mid,
                            "worktree": mid, "branch": mid, "task": "brain:t-1",
                            "payload": {"session_id": id, "kind": kind, "text": text,
                                        "cwd": format!("/{long}"), "model": long,
                                        "tool": {"name": long, "input": long}}});
            let res = api
                .req("POST", "/v1/events", AGENTS)
                .from(AGENTS_ADDR)
                .body(ev.to_string())
                .send()
                .await;
            assert_eq!(res.status, 204);
        }
    }
    let call = |name: &str, args: Value| {
        json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
               "params": {"name": name, "arguments": args}})
    };
    let res = mcp(&api, READER, call("agents", json!({}))).await;
    // The whole HTTP answer: the escaped document and the JSON-RPC envelope.
    assert!(res.body.len() <= (64 << 10) + 100, "{}", res.body.len());
    let answer = res.json();
    let text = answer["result"]["content"][0]["text"].as_str().unwrap();
    let doc: Value = serde_json::from_str(text).unwrap();
    assert_eq!(doc["total"], 60);
    let shown = doc["sessions"].as_array().unwrap().len();
    assert!((1..60).contains(&shown), "{shown}");
    assert_eq!(
        doc["cut"],
        format!(
            "{shown} of 60 sessions listed; the rest are older; the last {shown} listed are \
             without last_prompt and last_message, which agent gives"
        )
    );
    for s in doc["sessions"].as_array().unwrap() {
        assert!(s.get("last_message").is_none());
        for key in [
            "title",
            "cwd",
            "repo",
            "branch",
            "worktree",
            "model",
            "current_tool",
        ] {
            let v = s[key].as_str().unwrap_or_else(|| panic!("{key}: {s}"));
            assert!(v.len() <= 200 && v.ends_with('…'), "{key}: {v}");
        }
    }
    // Newest first.
    assert_eq!(doc["sessions"][0]["started_at"], "2023-11-14T22:13:20Z");
    let id = doc["sessions"][0]["id"].as_str().unwrap().to_owned();
    let res = mcp(&api, READER, call("agent", json!({"id": id}))).await;
    assert!(res.body.len() <= (64 << 10) + 100, "{}", res.body.len());
    let one = res.json();
    let text = one["result"]["content"][0]["text"].as_str().unwrap();
    let one: Value = serde_json::from_str(text).unwrap();
    assert!(one["session"]["last_prompt"].as_str().unwrap().len() <= 400);
    for line in one["recent"].as_array().unwrap() {
        assert!(line.as_str().unwrap().len() <= 300 + 40, "{line}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_owner_steers_an_observed_agent() {
    let api = Api::start().await;
    let event = async |name: &str, more: Value| {
        let mut payload = json!({"session_id": "s-1", "hook_event_name": name, "cwd": "/x"});
        let more = more.as_object().unwrap().clone();
        payload.as_object_mut().unwrap().extend(more);
        let body = json!({"harness": "claude", "payload": payload});
        let req = api.req("POST", "/v1/events", AGENTS).from(AGENTS_ADDR);
        assert_eq!(req.body(body.to_string()).send().await.status, 204);
    };
    event("SessionStart", json!({"source": "startup"})).await;
    event("SubagentStart", json!({"agent_id": "a1"})).await;
    // One session started by another is still a session, not a sub-agent.
    let started = json!({
        "harness": "claude",
        "parent": {"harness": "claude", "sessionId": "s-1"},
        "payload": {"session_id": "s-2", "hook_event_name": "SessionStart", "cwd": "/x"},
    });
    let req = api.req("POST", "/v1/events", AGENTS).from(AGENTS_ADDR);
    assert_eq!(req.body(started.to_string()).send().await.status, 204);
    let list = api.get("/v1/observed").await.json();
    let id = |key: &str| {
        let mut sessions = list["sessions"].as_array().unwrap().iter();
        let found = sessions.find(|s| s["key"] == key).unwrap();
        found["id"].as_str().unwrap().to_owned()
    };
    let (session, agent) = (id("devbox/claude/s-1"), id("devbox/claude/s-1/a1"));
    let started = id("devbox/claude/s-2");

    let send = async |token: &str, id: &str, body: Value| {
        let path = format!("/v1/observed/{id}/message");
        let req = api.req("POST", &path, token);
        let res = req.body(body.to_string()).send().await;
        (res.status, res.json())
    };
    let ask = async |token: &str, session: &str, held: Value| {
        let body = json!({"sessionId": session, "held": held});
        let mut req = api.req("POST", "/v1/steer", token);
        if token == AGENTS {
            req = req.from(AGENTS_ADDR);
        }
        let res = req.body(body.to_string()).send().await;
        (res.status, res.json())
    };
    let receipts = async |id: &str| api.get(&format!("/v1/observed/{id}/messages")).await.json();
    let hello = json!({"text": " Use <b>tabs</b>\n", "key": "k1"});

    // Until a mod asks for the session there is nobody to hand a message to.
    let (status, body) = send(OWNER, &agent, hello.clone()).await;
    assert_eq!(status, 409);
    let reason = body["error"].as_str().unwrap();
    assert!(reason.starts_with("cannot be steered: "), "{reason}");
    assert_eq!(receipts(&agent).await["steerable"], false);
    let nothing = (200, json!({"messages": []}));
    assert_eq!(ask(AGENTS, "s-1", json!([])).await, nothing);
    assert_eq!(
        receipts(&agent).await,
        json!({"steerable": true, "reason": null, "messages": []})
    );

    // Scopes: only `control` sends, only `events` fetches.
    assert_eq!(send(READER, &agent, hello.clone()).await.0, 403);
    assert_eq!(send(LAPTOP_AGENTS, &agent, hello.clone()).await.0, 403);
    assert_eq!(ask(OWNER, "s-1", json!([])).await.0, 403);
    let path = format!("/v1/observed/{agent}/messages");
    let req = api.req("GET", &path, AGENTS).from(AGENTS_ADDR);
    assert_eq!(req.send().await.status, 403);

    // The text is taken as it is, once for a key.
    let (status, sent) = send(OWNER, &agent, hello.clone()).await;
    assert_eq!(status, 200);
    assert_eq!(sent["text"], hello["text"]);
    assert_eq!(
        (&sent["agent"]["state"], &sent["parent"]["state"]),
        (&json!("queued"), &json!("queued"))
    );
    assert_eq!(
        send(OWNER, &agent, hello.clone()).await,
        (200, sent.clone())
    );
    let (status, _) = send(OWNER, &agent, json!({"text": "other", "key": "k1"})).await;
    assert_eq!(status, 409);
    // The key is the record's own.
    let (status, main) = send(OWNER, &session, json!({"text": "other", "key": "k1"})).await;
    assert_eq!((status, &main["parent"]), (200, &Value::Null));
    ask(AGENTS, "s-2", json!([])).await;
    let (status, other) = send(OWNER, &started, json!({"text": "third", "key": "k"})).await;
    assert_eq!((status, &other["parent"]), (200, &Value::Null));

    for bad in [
        json!({"text": " \n", "key": "k2"}),
        json!({"text": "x".repeat((8 << 10) + 1), "key": "k2"}),
        json!({"text": "x", "key": ""}),
        json!({"text": "x"}),
        json!({"text": "x", "key": "k2", "asUser": true}),
        json!({"text": "x", "key": "k2", "kind": "workbench"}),
    ] {
        assert_eq!(send(OWNER, &agent, bad).await.0, 400);
    }
    assert_eq!(
        send(OWNER, "o_0000000000000000", hello.clone()).await.0,
        404
    );

    // Another host names the same session and gets nothing, nor may it report on it.
    let foreign = json!([{"id": sent["id"], "agent": "handed", "parent": "handed"}]);
    assert_eq!(ask(LAPTOP_AGENTS, "s-1", foreign).await, nothing);
    assert_eq!(receipts(&agent).await["messages"], json!([sent]));

    let (_, got) = ask(AGENTS, "s-1", json!([])).await;
    let expected = json!({"messages": [
        {"id": sent["id"], "kind": "owner", "agentId": "a1", "text": hello["text"]},
        {"id": main["id"], "kind": "owner", "agentId": null, "text": "other"},
    ]});
    assert_eq!(got, expected);
    // Fetched, then with the agent, its parent still to be told.
    let held = |agent: &str, parent: &str| {
        json!([
            {"id": sent["id"], "agent": agent, "parent": parent},
            {"id": main["id"], "agent": "handed"},
        ])
    };
    assert_eq!(ask(AGENTS, "s-1", held("handed", "queued")).await, nothing);
    let now = receipts(&agent).await["messages"][0].clone();
    assert!(now["takenAt"].is_u64());
    assert_eq!(
        (&now["agent"]["state"], &now["parent"]["state"]),
        (&json!("handed"), &json!("queued"))
    );
    ask(AGENTS, "s-1", held("handed", "handed")).await;
    let now = receipts(&agent).await["messages"][0].clone();
    assert_eq!(now["parent"]["state"], "handed");
    assert_eq!(
        receipts(&session).await["messages"][0]["agent"]["state"],
        "handed"
    );

    // The page's own door, behind the browser's floor.
    let res = api
        .web
        .req("GET", &format!("/api/observed/{agent}/messages"))
        .send()
        .await;
    assert_eq!((res.status, &res.json()["messages"][0]), (200, &now));
    let page = json!({"text": "from the page", "key": "k3"}).to_string();
    let path = format!("/api/observed/{agent}/message");
    let res = api.web.req("POST", &path).body(page.clone()).send().await;
    assert_eq!(
        (res.status, &res.json()["agent"]["state"]),
        (200, &json!("queued"))
    );
    let res = api
        .web
        .req("POST", &path)
        .set("Origin", "http://evil.example")
        .body(page)
        .send()
        .await;
    assert_eq!(res.status, 403);

    // An agent that ended takes nothing more.
    event("SubagentStop", json!({"agent_id": "a1"})).await;
    let (status, body) = send(OWNER, &agent, json!({"text": "late", "key": "k4"})).await;
    assert_eq!(
        (status, body),
        (409, json!({"error": "cannot be steered: it has ended"}))
    );
    assert_eq!(receipts(&agent).await["reason"], "it has ended");
}

/// The titles of the sessions in the connector's list and in the page's, by id.
async fn titles(api: &Api) -> (Value, Value) {
    let by_id = |list: &Value, id: &str| -> Value {
        let rows = list.as_array().unwrap().iter();
        rows.map(|s| (s[id].as_str().unwrap().to_owned(), s["title"].clone()))
            .collect::<serde_json::Map<_, _>>()
            .into()
    };
    let doc = mcp_doc(api, "agents", json!({})).await;
    let hub = api.get("/v1/sessions").await.json();
    (
        by_id(&doc["sessions"], "id"),
        by_id(&hub["sessions"], "sid"),
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_hub_session_is_titled_by_its_task_then_its_agent_then_its_brief() {
    use axum::extract::Path;
    use axum::routing::get;

    const TASK: &str = "018f0000-0000-7000-8000-00000000002a";
    let node = |Path(id): Path<String>| async move {
        match id.as_str() {
            "task:20261228-131539" | "0000002b" => (
                StatusCode::OK,
                Json(json!({"id": TASK, "title": "Name the workers"})),
            ),
            TASK => (
                StatusCode::OK,
                Json(json!({"id": TASK, "title": "Tell them apart"})),
            ),
            _ => (StatusCode::NOT_FOUND, Json(json!({"error": "no node"}))),
        }
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let brain = axum::Router::new().route("/v1/show/{id}", get(node));
    tokio::spawn(async move { axum::serve(listener, brain).await });

    let named = |sid: &str, task: &str, title: &str, brief: &str| {
        let said = |s: &str| (!s.is_empty()).then(|| s.to_owned());
        let mut s = summary(sid, "devbox");
        let acp = s.acp.as_mut().unwrap();
        (acp.task, acp.title, acp.brief) = (said(task), said(title), said(brief));
        s
    };
    let hub = FakeHub::start();
    hub.set_sessions(vec![
        named(
            "number",
            "task:20261228-131539",
            "Agent's title",
            "The brief",
        ),
        named("end", "task:0000002b", "", "The brief"),
        named("id", &format!("task:{TASK}"), "", "The brief"),
        named("words", "Fix the flaky test", "Agent's title", ""),
        named("gone", "task:7", "Agent's title", "The brief"),
        named("other", "workbench#44", "", "The brief"),
        named("told", "", "", "The brief"),
        named("bare", "", "", ""),
    ]);
    let key = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(key.path(), "secret\n").unwrap();
    let api = Api::configured(hub, |cfg| {
        cfg["brain"] = json!({"url": format!("http://{addr}"), "tokenFile": key.path()});
    })
    .await;
    api.web.wait_hub("up").await;
    // The agent in this one says more of itself than the hub knows.
    let event = json!({"harness": "claude", "wbSession": "told", "payload": {
        "session_id": "c-1", "hook_event_name": "UserPromptSubmit", "prompt": "Its first prompt\nand more"}});
    let post = api
        .req("POST", "/v1/events", AGENTS)
        .from(AGENTS_ADDR)
        .body(event.to_string());
    assert_eq!(post.send().await.status, 204);

    let want = json!({
        "number": "Name the workers", "end": "Name the workers", "id": "Tell them apart", "words": "Fix the flaky test",
        "gone": "Agent's title", "other": "The brief", "told": "Its first prompt",
        "bare": "claude · src",
    });
    timeout(WAIT, async {
        loop {
            let (mut connector, page) = titles(&api).await;
            connector
                .as_object_mut()
                .unwrap()
                .retain(|id, _| !id.starts_with("o_"));
            // Two calls: a title can come between them.
            if connector == want && page == want {
                break;
            }
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the titles of the tasks");
}

/// Waits until the first start has numbered `sid`.
async fn numbered(api: &Api, sid: &str) {
    let path = format!("/v1/sessions/{sid}");
    timeout(WAIT, async {
        while api.get(&path).await.json()["number"].is_null() {
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the first numbers");
}

/// One number for one agent, the same in every list, and taken as written or spoken.
#[tokio::test]
async fn a_session_is_found_by_its_number() {
    let hub = FakeHub::start();
    let mut younger = summary("a-younger", "devbox");
    younger.created_at = EPOCH + 10;
    let mut shell = summary("shell", "devbox");
    (shell.kind, shell.acp) = (wb_proto::hub::Kind::Pty, None);
    hub.set_sessions(vec![younger, summary("older", "devbox"), shell]);
    let api = Api::without_hub(hub).await;
    api.web.wait_hub("up").await;
    let numbers = async || {
        let list = api.get("/v1/sessions").await.json();
        let rows = list["sessions"].as_array().unwrap().iter();
        rows.map(|s| (s["sid"].to_string(), s["number"].clone()))
            .collect::<Vec<_>>()
    };
    numbered(&api, "a-younger").await;
    let mut all = numbers().await;
    all.sort_by_key(|(sid, _)| sid.clone());
    let all: Vec<Value> = all.into_iter().map(|(_, n)| n).collect();
    assert_eq!(all, [json!("2"), json!("1"), Value::Null]);

    let at = EPOCH + 20;
    for payload in [
        json!({"session_id": "c-1", "hook_event_name": "SessionStart"}),
        json!({"session_id": "c-1", "agent_id": "w", "agent_type": "Explore", "hook_event_name": "SubagentStart"}),
    ] {
        let event =
            json!({"harness": "claude", "at": at, "wbSession": "older", "payload": payload});
        let post = api.req("POST", "/v1/events", AGENTS).from(AGENTS_ADDR);
        assert_eq!(post.body(event.to_string()).send().await.status, 204);
    }
    let doc = mcp_doc(&api, "agents", json!({})).await;
    let mut listed: Vec<String> = (doc["sessions"].as_array().unwrap().iter())
        .map(|s| format!("{} {} {}", s["number"], s["spoken"], s["kind"]).replace('"', ""))
        .collect();
    listed.sort();
    assert_eq!(
        listed,
        ["1 1 hub", "1 1 observed", "1a 1 Alpha observed", "2 2 hub"]
    );
    for (said, title) in [
        ("1a", "Explore"),
        ("1 alpha", "Explore"),
        ("One Alfa", "Explore"),
    ] {
        let doc = mcp_doc(&api, "agent", json!({"id": said})).await;
        assert_eq!(doc["session"]["title"], title, "{said}");
    }
    // One of the hub: its journal is asked for.
    let ask = mcp_call(&api, "agent", json!({"id": "2"}));
    assert!(timeout(Duration::from_millis(500), ask).await.is_err());
    let asked = |(_, r): &(_, HubRequest)| matches!(r, HubRequest::AcpOpen { sid, .. } if sid == "a-younger");
    assert!(api.hub.requests().iter().any(asked));
    let worker = mcp_doc(&api, "agent", json!({"id": "1a"})).await["session"]["id"].clone();
    let tree = api.get("/v1/observed/1%20alpha/tree").await.json();
    assert_eq!(
        (&tree["agent"]["observed"], &tree["agent"]["number"]),
        (&worker, &json!("1a"))
    );
    for none in ["1b", "1 bravo", "3", "1 alpha 1", "alpha"] {
        let answer = mcp_call(&api, "agent", json!({"id": none})).await;
        assert_eq!(answer["result"]["isError"], true, "{none}");
        let path = format!("/v1/observed/{}/tree", none.replace(' ', "%20"));
        assert_eq!(api.get(&path).await.status, 404, "{none}");
    }
}

/// wb-web started again and again on one state directory, at first one from before the numbers.
#[tokio::test]
async fn numbers_outlive_a_restart_and_start_on_an_old_state() {
    use std::os::unix::fs::PermissionsExt;

    let state = tempfile::tempdir().unwrap();
    let start = async || {
        let dir = state.path().to_owned();
        let api = Api::configured(FakeHub::start(), |cfg| cfg["stateDir"] = json!(dir)).await;
        api.web.wait_hub("up").await;
        api
    };
    let begin = async |api: &Api, id: &str, at: u64| {
        let event =
            json!({"harness": "omp", "at": at, "payload": {"session_id": id, "kind": "start"}});
        let post = api.req("POST", "/v1/events", AGENTS).from(AGENTS_ADDR);
        assert_eq!(post.body(event.to_string()).send().await.status, 204);
    };
    let numbers = async |api: &Api| {
        let mut all: Vec<(String, String)> = Vec::new();
        let list = api.get("/v1/observed").await.json();
        for s in list["sessions"].as_array().unwrap() {
            all.push((
                s["sessionId"].as_str().unwrap().into(),
                s["number"].as_str()?.into(),
            ));
        }
        all.sort();
        Some(all)
    };
    let stop = async |mut api: Api| {
        api.web.sigterm();
        assert!(api.web.wait_exit().await.success());
    };
    let now = std::time::UNIX_EPOCH.elapsed().unwrap().as_millis() as u64;

    let api = start().await;
    begin(&api, "young", now - 1_000).await;
    begin(&api, "old", now - 2_000).await;
    stop(api).await;
    // As the version before left it.
    let (saved, given) = (
        state.path().join("observed.json"),
        state.path().join("numbers.jsonl"),
    );
    let mut doc: Value = serde_json::from_slice(&std::fs::read(&saved).unwrap()).unwrap();
    for s in doc["sessions"].as_array_mut().unwrap() {
        s.as_object_mut()
            .unwrap()
            .retain(|k, _| k != "number" && k != "spoken");
    }
    std::fs::write(&saved, doc.to_string()).unwrap();
    std::fs::remove_file(&given).unwrap();

    let api = start().await;
    let first = timeout(WAIT, async {
        loop {
            match numbers(&api).await {
                Some(all) => break all,
                None => sleep(Duration::from_millis(20)).await,
            }
        }
    });
    let mut want = vec![
        ("old".to_owned(), "1".to_owned()),
        ("young".into(), "2".into()),
    ];
    assert_eq!(first.await.expect("running sessions are numbered"), want);
    assert_eq!(
        std::fs::metadata(&given).unwrap().permissions().mode() & 0o777,
        0o600
    );
    stop(api).await;

    let api = start().await;
    assert_eq!(numbers(&api).await.unwrap(), want);
    begin(&api, "alone", now).await;
    want.insert(0, ("alone".into(), "3".into()));
    assert_eq!(numbers(&api).await.unwrap(), want);
}

/// A subagent's records as Claude Code 2 writes them: the file that says what it was
/// started for can appear a moment after the event that says it started.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_subagent_is_named_by_a_file_that_comes_after_its_start() {
    let api = Api::start().await;
    let project = api.web.transcripts().join("-home-alice-x");
    let workers = project.join("s-1/subagents");
    std::fs::create_dir_all(&workers).unwrap();
    let transcript = project.join("s-1.jsonl");
    // As text: Claude Code puts the type first, serde_json perhaps not.
    let ai =
        |title: &str| format!(r#"{{"type":"ai-title","aiTitle":"{title}","sessionId":"s-1"}}"#);
    let own = |title: &str| {
        format!(r#"{{"type":"custom-title","customTitle":"{title}","sessionId":"s-1"}}"#)
    };
    std::fs::write(&transcript, format!("{}\n", ai("Tell workers apart"))).unwrap();
    let send = async |hook: &str, extra: Value| {
        let mut payload = json!({"session_id": "s-1", "transcript_path": transcript,
            "cwd": "/home/alice/x", "hook_event_name": hook});
        (payload.as_object_mut().unwrap()).extend(extra.as_object().unwrap().clone());
        let event = json!({"harness": "claude", "payload": payload});
        let post = api
            .req("POST", "/v1/events", OWN_AGENTS)
            .body(event.to_string());
        assert_eq!(post.send().await.status, 204);
    };
    let becomes = async |key: &str, want: &str| {
        timeout(WAIT, async {
            loop {
                let list = api.get("/v1/observed").await.json();
                let rows = list["sessions"].as_array().unwrap();
                let row = rows.iter().find(|s| s["key"] == key).unwrap().clone();
                if row["title"] == want {
                    break row;
                }
                sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{key} is not titled {want}"))
    };
    let (main, sub) = ("testhost/claude/s-1", "testhost/claude/s-1/a1b2c3");
    send(
        "UserPromptSubmit",
        json!({"prompt": "every row says general-purpose"}),
    )
    .await;
    becomes(main, "Tell workers apart").await;

    std::fs::write(workers.join("agent-a1b2c3.jsonl"), "").unwrap();
    // Its reporter may already send what it is for, in the type's place.
    let worker = |kind: &str| json!({"agent_id": "a1b2c3", "agent_type": kind});
    let start = worker("general-purpose");
    send("SubagentStart", start).await;
    becomes(sub, "general-purpose").await;
    sleep(Duration::from_millis(200)).await;
    let meta = json!({"agentType": "general-purpose", "description": "Build the page",
        "toolUseId": "toolu_1", "name": "", "spawnDepth": 1});
    std::fs::write(workers.join("agent-a1b2c3.meta.json"), meta.to_string()).unwrap();
    becomes(sub, "Build the page").await;
    send("PreToolUse", worker("Build the page")).await;
    let row = becomes(sub, "Build the page").await;
    assert_eq!(row["agentType"], "general-purpose");
    let doc = mcp_doc(&api, "agents", json!({})).await;
    let listed = doc["sessions"].as_array().unwrap().iter();
    let listed: Vec<_> = listed.map(|s| (&s["title"], &s["subagent_type"])).collect();
    assert!(listed.contains(&(&json!("Build the page"), &json!("general-purpose"))));

    // The name its owner gives it holds, whatever its harness makes up later.
    let rows = format!("{}\n{}\n", own("The naming"), ai("Something else"));
    std::fs::write(&transcript, rows).unwrap();
    send("Stop", json!({})).await;
    becomes(main, "The naming").await;
    std::fs::write(&transcript, format!("{}\n", ai("Something else"))).unwrap();
    send("UserPromptSubmit", json!({"prompt": "go on"})).await;
    sleep(Duration::from_millis(300)).await;
    becomes(main, "The naming").await;
}

/// What a session says of itself, and what is refused.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_says_how_things_stand() {
    let api = Api::without_hub(FakeHub::start()).await;
    api.web.wait_hub("up").await;
    let post = async |path: &str, token: &str, body: Value| {
        let post = api.req("POST", path, token).body(body.to_string());
        let res = post.send().await;
        (
            res.status,
            if res.status == 204 {
                Value::Null
            } else {
                res.json()
            },
        )
    };
    let event = |hook: &str| {
        json!({"harness": "claude", "payload": {
        "session_id": "s1", "hook_event_name": hook, "prompt": "go"}})
    };
    let say = async |extra: Value| {
        let mut body = json!({"harness": "claude", "sessionId": "s1"});
        (body.as_object_mut().unwrap()).extend(extra.as_object().unwrap().clone());
        post("/v1/declare", OWN_AGENTS, body).await
    };
    let why = |(status, body): (u16, Value)| (status, body["error"].as_str().unwrap().to_owned());

    let done = json!({"says": "done", "text": "Both\n pages\u{7} work"});
    let (status, unknown) = why(say(done.clone()).await);
    assert_eq!((status, unknown.contains("does not know")), (409, true));
    let stop = post("/v1/declare/stop", OWN_AGENTS, event("Stop")).await;
    assert_eq!(stop.0, 400);
    assert_eq!(api.get("/v1/observed").await.json()["sessions"], json!([]));

    assert_eq!(
        post("/v1/events", OWN_AGENTS, event("UserPromptSubmit"))
            .await
            .0,
        204
    );
    assert_eq!(say(json!({})).await.0, 409);
    let asked = post("/v1/declare/stop", OWN_AGENTS, event("Stop")).await;
    assert_eq!(
        asked,
        (200, json!({"asks": true, "again": false, "ends": false}))
    );
    for (body, reason) in [
        (json!({"says": "done"}), "few words"),
        (
            json!({"says": "done", "text": "x", "sessionId": "s1/a"}),
            "sessionId",
        ),
        (json!({"says": "done", "text": "x".repeat(201)}), "200"),
        (json!({"says": "maybe", "text": "x"}), "bad body"),
        (
            json!({"says": "done", "text": "x", "agent": "1"}),
            "only one that waits",
        ),
        (
            json!({"says": "waits", "text": "x", "agent": "me!"}),
            "not the number",
        ),
    ] {
        let (status, error) = why(say(body).await);
        assert_eq!((status, error.contains(reason)), (400, true), "{error}");
    }
    let nobody = json!({"says": "waits", "text": "x", "agent": "999"});
    assert_eq!(
        why(say(nobody).await),
        (409, "no live agent has the number 999".into())
    );

    assert_eq!(say(done).await.0, 200);
    let asked = post("/v1/declare/stop", OWN_AGENTS, event("Stop")).await.1;
    assert_eq!(
        (&asked["asks"], &asked["again"]),
        (&json!(false), &json!(true))
    );
    assert_eq!(post("/v1/events", OWN_AGENTS, event("Stop")).await.0, 204);
    let doc = mcp_doc(&api, "agents", json!({})).await;
    let status = &doc["sessions"][0]["status"];
    assert_eq!(
        (&status["state"], &status["reason"]),
        (&json!("done"), &json!("Both pages work"))
    );
    // It takes the scope that reports do.
    for path in ["/v1/declare", "/v1/declare/stop"] {
        assert_eq!(post(path, READER, event("Stop")).await.0, 403);
    }
}

/// One that waits for a task in second-brain is told when that is done.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_task_that_is_done_wakes_the_session_that_waits_for_it() {
    use axum::extract::Path;
    use axum::routing::get;
    use std::sync::atomic::{AtomicBool, Ordering};

    const TASK: &str = "018f0000-0000-7000-8000-00000000002a";
    static DONE: AtomicBool = AtomicBool::new(false);
    let node = |Path(name): Path<String>| async move {
        let state = match name.as_str() {
            "task:20260102-030405" | TASK if DONE.load(Ordering::Relaxed) => "done",
            "task:20260102-030405" | TASK | "018f0001" => "next",
            "018f0003" => "cancelled",
            _ => return (StatusCode::NOT_FOUND, Json(json!({"error": "no node"}))),
        };
        let tag = if name == "018f0001" { "note" } else { "issue" };
        let mut body = json!({"state": state});
        if state == "done" {
            body["resolved"] = json!("2026-01-02T03:04:05Z");
        }
        let node = json!({"id": TASK, "tags": [tag], "body": body});
        (StatusCode::OK, Json(node))
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let brain = axum::Router::new().route("/v1/show/{id}", get(node));
    tokio::spawn(async move { axum::serve(listener, brain).await });
    let key = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(key.path(), "secret\n").unwrap();
    let api = Api::configured(FakeHub::start(), |cfg| {
        cfg["brain"] = json!({"url": format!("http://{addr}"), "tokenFile": key.path()});
    })
    .await;
    let post = async |path: &str, body: Value| {
        let res = api.req("POST", path, OWN_AGENTS).body(body.to_string());
        let res = res.send().await;
        let none = res.status == 204;
        (res.status, if none { Value::Null } else { res.json() })
    };
    let event = |hook: &str| {
        json!({"harness": "claude", "payload": {
            "session_id": "s1", "hook_event_name": hook, "prompt": "go"}})
    };
    let waits = async |extra: Value| {
        let mut body =
            json!({"harness": "claude", "sessionId": "s1", "says": "waits", "text": "the map"});
        (body.as_object_mut().unwrap()).extend(extra.as_object().unwrap().clone());
        post("/v1/declare", body).await
    };
    let asked = json!({"sessionId": "s1", "held": [], "kinds": true});
    post("/v1/events", event("UserPromptSubmit")).await;
    for (extra, status, reason) in [
        (json!({"task": "018f0009"}), 409, "sees no task 018f0009"),
        (json!({"task": "../x"}), 409, "sees no task"),
        (json!({"task": "018f0001"}), 409, "sees no task"),
        (json!({"task": "018f0003"}), 409, "was cancelled"),
        (
            json!({"task": "018f0001", "agent": "1"}),
            400,
            "or for a task",
        ),
        (
            json!({"task": "018f0001", "says": "done"}),
            400,
            "only one that waits",
        ),
    ] {
        let got = waits(extra).await;
        let error = got.1["error"].as_str().unwrap();
        assert_eq!((got.0, error.contains(reason)), (status, true), "{error}");
    }
    let task = json!({"task": "20260102-030405"});
    assert_eq!(waits(task.clone()).await.0, 200);
    post("/v1/events", event("Stop")).await;
    let none = json!({"messages": []});
    assert_eq!(post("/v1/steer", asked.clone()).await.1, none);
    DONE.store(true, Ordering::Relaxed);
    let got = timeout(Duration::from_secs(30), async {
        loop {
            let got = post("/v1/steer", asked.clone()).await.1;
            if got != none {
                break got;
            }
            sleep(Duration::from_millis(100)).await;
        }
    });
    let got = got.await.unwrap()["messages"][0].clone();
    assert_eq!(
        (&got["kind"], &got["agentId"]),
        (&json!("workbench"), &Value::Null)
    );
    let text = got["text"].as_str().unwrap();
    assert!(text.starts_with("The task is done. "), "{text}");
    let (status, refused) = waits(task).await;
    let error = refused["error"].as_str().unwrap();
    assert_eq!((status, error.contains("is done")), (409, true));
}

/// It finishes with a whole closing record, not under the hands of its owner.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_finishes_with_a_closing_record() {
    let projects = tempfile::tempdir().unwrap();
    std::fs::create_dir(projects.path().join("harbour")).unwrap();
    std::fs::write(projects.path().join("harbour/SESSION"), "s1 /srv/harbour").unwrap();
    let api = Api::configured(FakeHub::start(), |cfg| {
        cfg["projectsDir"] = json!(projects.path());
        cfg["coordinator"] = json!("Ada");
    })
    .await;
    api.web.wait_hub("up").await;
    let folder = api.web.transcripts().join("-srv-harbour");
    std::fs::create_dir_all(&folder).unwrap();
    let file = folder.join("s1.jsonl");
    let typed = |kind: &str, at: &str, text: &str| {
        let row = json!({"type": "user", "timestamp": at, "origin": {"kind": kind},
            "message": {"role": "user", "content": text}});
        row.to_string() + "\n"
    };
    let old = "2026-01-02T03:04:05.000Z";
    let start = typed("human", old, "Harbour map. Read your briefing and begin.");
    let asked = typed("human", old, "Put the names on the piers.");
    let other = typed("peer", old, "Make it blue.");
    let passed = typed("human", old, "From Ada: Make it red.");
    // What the mod submits, whoever it says wrote it.
    let steered = "From Workbench, automatic:\n\n> Message from the owner: Make it green.";
    let steered = typed("plugin", "2100-01-02T03:04:05.000Z", steered);
    std::fs::write(&file, [&*start, &asked, &other, &passed, &steered].concat()).unwrap();
    let post = async |path: &str, token: &str, body: Value| {
        let res = api.req("POST", path, token).body(body.to_string());
        let res = res.send().await;
        let none = res.status == 204;
        (res.status, if none { Value::Null } else { res.json() })
    };
    let event = |hook: &str| {
        json!({"harness": "claude", "payload": {"session_id": "s1", "cwd": "/srv/harbour",
            "transcript_path": file, "hook_event_name": hook, "prompt": "go"}})
    };
    let record = |quote: &str| {
        format!(
            "## Result\nThe map loads.\n## What needs the owner\nNothing\n\
             ## What the owner asked\n\"{quote}\"\n## What we decided\nNothing.\n\
             ## What we did not prove\nNothing.\n## What is open\nNothing.\n\
             ## Where it is\n`/srv/maps`, branch `main`\n## What we learned\nNothing.\n"
        )
    };
    let finish = async |record: String, note: Option<&str>| {
        let body = json!({"harness": "claude", "sessionId": "s1", "record": record, "note": note});
        post("/v1/finish", OWN_AGENTS, body).await
    };
    let ends = async || {
        let mut stop = event("Stop");
        stop["project"] = json!("harbour");
        let stop = post("/v1/declare/stop", OWN_AGENTS, stop).await.1;
        (stop["ends"].clone(), stop["asks"].clone())
    };
    let own = "Put the names on the piers.";

    assert_eq!(finish(record(own), None).await.0, 409);
    let begun = post("/v1/events", OWN_AGENTS, event("UserPromptSubmit")).await;
    assert_eq!(begun.0, 204);
    for (record, reason) in [
        (record("Make it blue."), "did not type this"),
        (record("Make it red."), "did not type this"),
        (record("Make it green."), "did not type this"),
        (record("Read your briefing"), "did not type this"),
        (
            "## Result\nThe map loads.".into(),
            "\"What is open\" is missing",
        ),
    ] {
        let (status, body) = finish(record, Some("n1")).await;
        let error = body["error"].as_str().unwrap();
        assert_eq!((status, error.contains(reason)), (409, true), "{error}");
    }
    // The check alone ends nothing.
    let checked = finish(record(own), None).await;
    let folders = json!({"folders": ["/srv/maps", "/srv/harbour"]});
    assert_eq!(checked, (200, folders));
    assert_eq!(ends().await, (json!(false), json!(true)));
    // When the coordinator started it, the owner's first message is still theirs.
    std::fs::write(&file, [&*passed, &asked].concat()).unwrap();
    assert_eq!(finish(record(own), None).await.0, 200);

    let (status, body) = finish(record(own), Some("n1")).await;
    assert_eq!((status, &body["status"]["state"]), (200, &json!("working")));
    assert_eq!(ends().await, (json!(true), json!(false)));
    // Its owner writes to it before it ends.
    let late = typed("human", "2100-01-02T03:04:05.000Z", "Wait, one more thing.");
    std::fs::write(&file, [&*start, &asked, &late].concat()).unwrap();
    assert_eq!(ends().await.0, json!(false));
    assert_eq!(
        finish(record(own), None).await,
        (200, json!({"answered": true}))
    );
    assert_eq!(ends().await, (json!(false), json!(false)));
    assert_eq!(post("/v1/events", OWN_AGENTS, event("Stop")).await.0, 204);
    let doc = mcp_doc(&api, "agents", json!({})).await;
    let status = &doc["sessions"][0]["status"];
    let says = (&status["state"], &status["reason"]);
    assert_eq!(says, (&json!("turn_ended"), &json!("answered you")));
    assert_eq!(post("/v1/finish", READER, json!({})).await.0, 403);

    // One that is stopped without a record shows so until its owner has seen it.
    let lost = async || {
        let list = api.get("/v1/observed").await.json();
        let s = &list["sessions"][0];
        (
            s["id"].as_str().unwrap().to_owned(),
            s["lost"] == json!(true),
        )
    };
    let seen = async |id: &str, body: Value| {
        let path = format!("/api/finished/{id}");
        let res = api.web.req("POST", &path).body(body.to_string());
        res.send().await.status
    };
    let end = |reason: &str| {
        let mut end = event("SessionEnd");
        end["payload"]["reason"] = json!(reason);
        end
    };
    let id = lost().await.0;
    assert_eq!(seen(&id, json!({})).await, 404);
    for (reason, is_lost) in [("prompt_input_exit", false), ("other", true)] {
        let begun = post("/v1/events", OWN_AGENTS, event("UserPromptSubmit")).await;
        assert_eq!((begun.0, lost().await.1), (204, false));
        assert_eq!(post("/v1/events", OWN_AGENTS, end(reason)).await.0, 204);
        assert_eq!(lost().await.1, is_lost, "{reason}");
    }
    // Nothing here opens it again, so it stays.
    assert_eq!(seen(&id, json!({"text": "Go on."})).await, 409);
    assert!(lost().await.1);
    assert_eq!(seen(&id, json!({})).await, 200);
    assert!(!lost().await.1);

    // One that finished is not lost.
    let begun = post("/v1/events", OWN_AGENTS, event("UserPromptSubmit")).await;
    assert_eq!(begun.0, 204);
    std::fs::write(&file, [&*start, &asked].concat()).unwrap();
    assert_eq!(finish(record(own), Some("n1")).await.0, 200);
    assert_eq!(ends().await.0, json!(true));
    assert_eq!(post("/v1/events", OWN_AGENTS, end("other")).await.0, 204);
    assert!(!lost().await.1);

    // One that is stopped in its first turn has told with its prompt what it leads.
    let first = |event: &str| {
        json!({"harness": "claude", "project": "choir",
            "payload": {"session_id": "first", "hook_event_name": event, "reason": "other"}})
    };
    let begun = post("/v1/events", OWN_AGENTS, first("UserPromptSubmit")).await;
    assert_eq!(begun.0, 204);
    let told = post("/v1/declare/stop", OWN_AGENTS, first("UserPromptSubmit")).await;
    let nothing = json!({"asks": false, "again": false, "ends": false});
    assert_eq!(told, (200, nothing));
    let ended = post("/v1/events", OWN_AGENTS, first("SessionEnd")).await;
    assert_eq!(ended.0, 204);
    let list = api.get("/v1/observed").await.json();
    let first = |s: &&Value| s["sessionId"] == "first";
    let sessions = list["sessions"].as_array().unwrap();
    assert_eq!(sessions.iter().find(first).unwrap()["lost"], json!(true));
}

/// Who waits for whom, and what each does.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_says_what_it_waits_for_and_what_it_does() {
    let dir = tempfile::tempdir().unwrap();
    let jobs = dir.path().to_owned();
    let api = Api::configured(FakeHub::start(), |cfg| cfg["jobsDir"] = json!(jobs)).await;
    let send = async |session: &str, hook: &str, agent: Option<&str>, extra: Value| {
        let mut payload = json!({"session_id": session, "cwd": "/x", "hook_event_name": hook,
            "agent_id": agent, "agent_type": agent.map(|_| "general-purpose")});
        (payload.as_object_mut().unwrap()).extend(extra.as_object().unwrap().clone());
        let event = json!({"harness": "claude", "payload": payload});
        let post = api
            .req("POST", "/v1/events", OWN_AGENTS)
            .body(event.to_string());
        assert_eq!(post.send().await.status, 204);
    };
    let row = async |title: &str| {
        let doc = mcp_doc(&api, "agents", json!({})).await;
        let rows = doc["sessions"].as_array().unwrap();
        let row = rows.iter().find(|s| s["title"] == title);
        row.unwrap_or_else(|| panic!("{title}: {doc}")).clone()
    };
    let call = |id: &str, tool: &str, input: Value| json!({"tool_name": tool, "tool_input": input, "tool_use_id": id});
    let build = json!({"command": "heavy make", "description": "Build the page"});
    for s in ["one", "two", "three"] {
        send(s, "UserPromptSubmit", None, json!({"prompt": s})).await;
    }

    // Two calls at once: the end of one leaves the other.
    let read = json!({"file_path": "/x/a"});
    send("one", "PreToolUse", None, call("t1", "Bash", build.clone())).await;
    send("one", "PreToolUse", None, call("t2", "Read", read.clone())).await;
    let doing = row("one").await["activity"].clone();
    assert_eq!(
        (&doing["kind"], &doing["tool"]),
        (&json!("tool"), &json!("Read"))
    );
    assert_eq!(
        doing["calls"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_u64)
            .sum::<u64>(),
        2
    );
    send("one", "PostToolUse", None, call("t2", "Read", read.clone())).await;
    let one = row("one").await;
    assert_eq!(one["activity"]["kind"], "command", "{one}");
    assert_eq!(one["activity"]["label"], "Build the page");
    assert!(one["activity"]["since"].is_string());
    assert!(one.get("waits").is_none(), "{one}");
    // Between two calls nobody says what it does.
    let two = row("two").await;
    assert_eq!(two["activity"]["kind"], "unknown", "{two}");

    // The queue. The processes only have to live.
    let mut alive = Vec::new();
    let mut job = |session: &str, lane: &str, state: &str, since: u64| {
        let sleeper = std::process::Command::new("sleep")
            .arg("600")
            .spawn()
            .unwrap();
        let pid = sleeper.id();
        alive.push(sleeper);
        let text =
            json!({"pid": pid, "session": session, "lane": lane, "state": state, "since": since});
        std::fs::write(jobs.join(pid.to_string()), text.to_string()).unwrap();
    };
    let now_s = || {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
    };
    let now = now_s();
    job("one", "big", "waiting", now);
    job("two", "big", "running", now - 60);
    job("two", "big", "running", now - 50);
    job("three", "quick", "running", now - 40);
    job("one", "big", "running", now - 30);
    // Its turn runs and no command of it is open: the job is in the background.
    job("three", "big", "waiting", now);
    std::fs::write(
        jobs.join("4194305"),
        r#"{"pid":4194305,"session":"two","lane":"big","state":"waiting","since":1}"#,
    )
    .unwrap();
    let (one, two, three) = (row("one").await, row("two").await, row("three").await);
    let wait = &one["waits"][0];
    assert_eq!(
        (&wait["kind"], &wait["for"], &wait["text"]),
        (&json!("queue"), &json!([two["id"]]), &json!("the big lane")),
        "{one}"
    );
    assert!(wait["since"].is_string());
    assert_eq!(one["waits"].as_array().unwrap().len(), 1);
    // The one state says the same as the list of what it waits for.
    let queued = &one["status"];
    assert_eq!(
        (&queued["state"], &queued["for"], &queued["since"]),
        (&json!("queued"), &wait["for"], &wait["since"]),
        "{one}"
    );
    assert_eq!(queued["place"], 1);
    assert_eq!(two["status"]["state"], "working");
    assert!(two.get("waits").is_none(), "{two}");
    assert!(three.get("waits").is_none(), "{three}");
    send("three", "Stop", None, json!({})).await;
    let three = row("three").await;
    assert_eq!(
        three["waits"][0]["for"],
        json!([two["id"], one["id"]]),
        "{three}"
    );
    assert!(three.get("activity").is_none(), "{three}");

    // A worker's command is the worker's wait, not its session's.
    send("three", "SubagentStart", Some("a1"), json!({})).await;
    let command = call("t3", "Bash", build.clone());
    send("three", "PreToolUse", Some("a1"), command).await;
    // A job comes after its command, and this may be a later second than `now`.
    let pid = alive.last().unwrap().id();
    let text = json!({"pid": pid, "session": "three", "lane": "big", "state": "waiting", "since": now_s()});
    std::fs::write(jobs.join(pid.to_string()), text.to_string()).unwrap();
    let (three, helps) = (row("three").await, row("general-purpose").await);
    assert_eq!(three["waits"].as_array().unwrap().len(), 1, "{three}");
    assert_eq!(
        (&three["waits"][0]["kind"], &three["waits"][0]["for"]),
        (&json!("helper"), &json!([helps["id"]]))
    );
    assert_eq!(helps["waits"][0]["kind"], "queue", "{helps}");
    assert_eq!(helps["status"]["state"], "queued");

    // What it asks the owner stands first.
    send("one", "PermissionRequest", None, call("t4", "Bash", build)).await;
    let one = row("one").await;
    assert_eq!(
        (&one["waits"][0]["kind"], &one["waits"][0]["text"]),
        (&json!("owner"), &json!("a permission")),
        "{one}"
    );
    assert_eq!(one["status"]["state"], "needs_you");
    let doc = mcp_doc(&api, "agents", json!({})).await;
    assert_eq!(doc["sessions"][0]["id"], one["id"], "{doc}");
    for mut sleeper in alive {
        let _ = sleeper.kill();
        let _ = sleeper.wait();
    }
}

/// Its harness reports a worker in the folder of the session that started it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_worker_shows_the_repository_that_its_calls_are_in() {
    let api = Api::start().await;
    // Not in /tmp, which is scratch to it.
    let home = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();
    let repo = home.path().join("last-frame");
    let tree = home.path().join("wt/maps");
    let git = repo.join(".git/worktrees/maps");
    std::fs::create_dir_all(&git).unwrap();
    std::fs::create_dir_all(tree.join("src")).unwrap();
    std::fs::write(repo.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    std::fs::write(git.join("HEAD"), "ref: refs/heads/maps\n").unwrap();
    std::fs::write(git.join("commondir"), "../..\n").unwrap();
    std::fs::write(tree.join(".git"), format!("gitdir: {}\n", git.display())).unwrap();
    let send = async |token: &str, hook: &str, agent: Option<&str>, extra: Value| {
        let mut payload = json!({"session_id": "s-1", "cwd": home.path(), "hook_event_name": hook,
            "agent_id": agent});
        (payload.as_object_mut().unwrap()).extend(extra.as_object().unwrap().clone());
        let event = json!({"harness": "claude", "payload": payload});
        let post = api.req("POST", "/v1/events", token).body(event.to_string());
        assert_eq!(post.send().await.status, 204);
    };
    let row = async |key: &str| {
        let list = api.get("/v1/observed").await.json();
        let rows = list["sessions"].as_array().unwrap();
        rows.iter().find(|s| s["key"] == key).unwrap().clone()
    };
    let cd = json!({"tool_name": "Bash",
        "tool_input": {"command": format!("cd {}/src && ls", tree.display())}});
    send(
        OWN_AGENTS,
        "UserPromptSubmit",
        None,
        json!({"prompt": "go"}),
    )
    .await;
    for token in [OWN_AGENTS, LAPTOP_AGENTS] {
        for _ in 0..3 {
            send(token, "PreToolUse", Some("a1"), cd.clone()).await;
        }
    }
    let worker = timeout(WAIT, async {
        loop {
            let worker = row("testhost/claude/s-1/a1").await;
            if worker["worksIn"].is_object() {
                break worker;
            }
            sleep(Duration::from_millis(20)).await;
        }
    });
    let worker = worker.await.expect("the worker's repository is known");
    assert_eq!(
        worker["worksIn"],
        json!({"repo": "last-frame", "repoRoot": repo.canonicalize().unwrap()})
    );
    // Another host's folders are not looked for on this one.
    let far = row("laptop/claude/s-1/a1").await;
    assert!(far.get("worksIn").is_none(), "{far}");

    // Its session is not done while it works.
    let state = async |key: &str| {
        let doc = mcp_doc(&api, "agents", json!({})).await;
        let id = row(key).await["id"].clone();
        let rows = doc["sessions"].as_array().unwrap();
        rows.iter().find(|s| s["id"] == id).unwrap().clone()
    };
    let main = "testhost/claude/s-1";
    assert_eq!(
        state("testhost/claude/s-1/a1").await["works_in"],
        "last-frame"
    );
    assert_eq!(state(main).await["state"], "working");
    send(OWN_AGENTS, "Stop", None, json!({})).await;
    assert_eq!(state(main).await["state"], "waiting for 1 helper");
    let id = row(main).await["id"].clone();
    let one = mcp_doc(&api, "agent", json!({"id": id})).await;
    assert_eq!(one["session"]["state"], "waiting for 1 helper");
    // A shell that runs says more than a helper does.
    let shell = json!([{"id": "b1", "type": "shell", "description": "Build"}]);
    send(OWN_AGENTS, "Stop", None, json!({"background_tasks": shell})).await;
    assert_eq!(state(main).await["state"], "waiting on a process");
    let agent = json!([{"id": "a1", "type": "subagent", "description": "Maps"}]);
    send(OWN_AGENTS, "Stop", None, json!({"background_tasks": agent})).await;
    assert_eq!(state(main).await["state"], "waiting for 1 helper");
    send(OWN_AGENTS, "Stop", None, json!({})).await;
    send(OWN_AGENTS, "SubagentStop", Some("a1"), json!({})).await;
    assert_eq!(state(main).await["state"], "finished its turn");
}
