mod common;

use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;

use axum::extract::{Request, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use common::{SECRET, WAIT, Web};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};
use tokio::time::timeout;

const ID: &str = "0194a000-0000-7000-8000-000000000001";
const OTHER: &str = "0194a000-0000-7000-8000-000000000002";
const FIRST: &str = "brain-token-before-rotation";
const SECOND: &str = "brain-token-after-rotation";
/// The key that only says what the owner has read.
const READS: &str = "brain-token-that-only-marks";
const AT: &str = "2026-12-01T10:00:00Z";

async fn listen(router: Router) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    addr
}

/// What was asked: the key, `METHOD path?query`, and the body.
type Asked = (String, String, Value);
type Answers = dyn Fn(&str, &str, &Value) -> (u16, Value) + Send + Sync;

/// A service that answers with `answers`, and tells what it was asked. Its feed never says anything.
async fn service(
    prefix: &str,
    answers: impl Fn(&str, &str, &Value) -> (u16, Value) + Send + Sync + 'static,
) -> (SocketAddr, mpsc::UnboundedReceiver<Asked>) {
    type Told = (Arc<Answers>, mpsc::UnboundedSender<Asked>);
    async fn answer(State((answers, tell)): State<Told>, req: Request) -> Response {
        let (parts, body) = req.into_parts();
        let key = parts.headers[header::AUTHORIZATION].to_str().unwrap();
        let key = key.strip_prefix("Bearer ").unwrap().to_owned();
        let what = format!("{} {}", parts.method, parts.uri);
        if parts.uri.path() == "/v1/changes" {
            return (StatusCode::FORBIDDEN, Json(json!({"error": "no feed"}))).into_response();
        }
        let body = axum::body::to_bytes(body, 1 << 20).await.unwrap();
        let body = serde_json::from_slice(&body).unwrap_or_default();
        let (status, said) = answers(&key, &what, &body);
        tell.send((key, what, body)).unwrap();
        let status = StatusCode::from_u16(status).unwrap();
        let location = [(header::LOCATION, "/v1/whoami")];
        match said {
            Value::String(text) => (status, location, text).into_response(),
            said if status.is_redirection() => (status, location, Json(said)).into_response(),
            said => (status, Json(said)).into_response(),
        }
    }
    let (tell, asked) = mpsc::unbounded_channel();
    let answers: Arc<Answers> = Arc::new(answers);
    let app = Router::new().fallback(answer).with_state((answers, tell));
    let app = match prefix {
        "" => app,
        prefix => Router::new().nest(prefix, app),
    };
    (listen(app).await, asked)
}

fn configured(dir: &Path, addr: SocketAddr, prefix: &str) -> Web {
    with_cards(dir, addr, prefix, None)
}

fn with_cards(dir: &Path, addr: SocketAddr, prefix: &str, cards: Option<String>) -> Web {
    let (key, reads) = (dir.join("key"), dir.join("reads"));
    std::fs::write(&key, format!("{FIRST}\n")).unwrap();
    std::fs::write(&reads, READS).unwrap();
    let projects = dir.join("projects");
    Web::start_with(&dir.join("no-hub"), |cfg| {
        cfg["brain"] = json!({"url": format!("http://{addr}{prefix}"), "tokenFile": key,
            "acknowledgeTokenFile": reads});
        if let Some(url) = cards {
            cfg["brain"]["cardsUrl"] = json!(url);
        }
        cfg["projectsDir"] = json!(projects);
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_page_asks_the_service_through_the_server_and_never_sees_a_key() {
    let (addr, mut asked) = service("/tools/brain", |_, what, body| match what {
        "GET /v1/find?tag=issue&words=a+%26+b&full=1" => {
            (200, json!({"found": [{"id": ID, "body": {"odd": [1]}}]}))
        }
        "GET /v1/find?words=redirect" => (307, json!({"found": []})),
        "GET /v1/find?words=unknown" => (401, json!({"error": "this needs a key"})),
        "GET /v1/find?words=malformed" => (200, json!("not JSON")),
        "GET /v1/find?words=large" => (200, Value::String("x".repeat((32 << 20) + 1))),
        "GET /v1/find?words=broken" => (500, json!({"error": "the database is away"})),
        "GET /v1/show/org-id%3Aplan%2F%C3%A9?versions=1"
        | "GET /v1/show/org-id:plan%2F%C3%A9?versions=1" => {
            (200, json!({"id": ID, "title": "Plan"}))
        }
        "GET /v1/show/Pier" => (
            409,
            json!({"error": "several nodes have the name", "more": {"ids": [ID, OTHER]}}),
        ),
        "POST /v1/save" if body["ref"] == ID => (
            409,
            json!({"error": format!("stale for Bearer {FIRST}"), "more": {"change": 7}}),
        ),
        "POST /v1/save" => (200, json!({"id": ID, "change": 8})),
        _ => (
            404,
            json!({"error": format!("there is no such thing: {what}")}),
        ),
    })
    .await;
    let dir = tempfile::tempdir().unwrap();
    let web = configured(dir.path(), addr, "/tools/brain");
    let get = async |path: &str| web.req("GET", &format!("/api/brain/{path}")).send().await;
    let save = async |body: &str| {
        web.req("POST", "/api/brain/save")
            .body(body.to_owned())
            .send()
            .await
    };

    let found = get("find?tag=issue&words=a+%26+b&full=1").await;
    assert_eq!(found.status, 200);
    assert_eq!(found.header("cache-control"), Some("no-store"));
    assert_eq!(
        found.json(),
        json!({"found": [{"id": ID, "body": {"odd": [1]}}]})
    );
    assert_eq!(asked.recv().await.unwrap().0, FIRST);
    // One name, whatever is in it: it leads to no other request of the service.
    let shown = get("show/org-id%3Aplan%2F%C3%A9?versions=1").await;
    assert_eq!(
        (shown.status, &shown.json()["title"]),
        (200, &json!("Plan"))
    );
    asked.recv().await.unwrap();
    for path in ["show/%2E%2E%2Fsave", "show/..%2Fwhoami", "show/%2E%2E"] {
        assert_eq!(get(path).await.status, 404, "{path}");
        while let Ok((_, what, _)) = asked.try_recv() {
            assert!(what.starts_with("GET /v1/show"), "{path} asked {what}");
        }
    }
    let several = get("show/Pier").await;
    assert_eq!(several.status, 409);
    assert_eq!(several.json()["more"], json!({"ids": [ID, OTHER]}));

    // Not 401, which the browser takes for the end of its own sign-in.
    assert_eq!(get("find?words=unknown").await.status, 403);
    for words in ["redirect", "malformed", "large", "broken"] {
        let away = get(&format!("find?words={words}")).await;
        assert_eq!(
            (away.status, away.header("location")),
            (503, None),
            "{words}"
        );
        assert_eq!(away.json()["code"], "brain_unavailable");
    }
    // The journal says each way of failing once, and that it is over; never what was asked for.
    for words in ["malformed", "broken"] {
        get(&format!("find?words={words}")).await;
    }
    get("find?tag=issue&words=a+%26+b&full=1").await;
    let log = web.wait_log("second-brain answers again", 1).await;
    let said: Vec<_> = (log.lines())
        .filter(|l| l.contains("second-brain") && l.contains("GET find"))
        .collect();
    let says = |line: &str, status: &str| line.contains(&format!("status={status}"));
    assert_eq!(said.len(), 5, "{log}");
    for (line, status) in said.iter().zip(["401", "307", "200", "500"]) {
        assert!(line.contains("WARN") && says(line, status), "{log}");
    }
    assert!(
        !log.contains("words") && !log.contains("the database is away"),
        "{log}"
    );

    while asked.try_recv().is_ok() {}
    let made = save(r#"{"body":{"title":"New ✓","tags":["issue"]}}"#).await;
    assert_eq!(
        (made.status, made.json()),
        (200, json!({"id": ID, "change": 8}))
    );
    let (key, _, body) = asked.recv().await.unwrap();
    assert_eq!(
        (&*key, body),
        (
            FIRST,
            json!({"body": {"title": "New ✓", "tags": ["issue"]}})
        )
    );
    let stale = save(&json!({"ref": ID, "base": 3, "set": {"due": null}}).to_string()).await;
    assert_eq!(stale.status, 409);
    assert_eq!(
        stale.json(),
        json!({"error": "second-brain refused this", "more": null})
    );
    assert_eq!(save(r#"["No"]"#).await.status, 400);
    let bare = web
        .req("GET", "/api/brain/find")
        .without("X-Workbench-Proxy-Secret");
    assert_eq!(bare.send().await.status, 403);
    assert!(!web.log().contains(FIRST));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_journal_tells_the_two_keys_apart() {
    let (addr, _asked) = service("", |key, what, _| match what {
        "GET /v1/whoami" if key == READS => (200, json!({"key": {"name": "marks"}})),
        "GET /v1/whoami" => (401, json!({"error": "this needs a key"})),
        _ => (404, json!({"error": "no"})),
    })
    .await;
    let dir = tempfile::tempdir().unwrap();
    let web = configured(dir.path(), addr, "");
    for _ in 0..3 {
        assert_eq!(web.req("GET", "/api/brain/seen").send().await.status, 403);
    }
    let log = web.wait_log("GET whoami", 1).await;
    assert_eq!(log.matches("GET whoami").count(), 1, "{log}");
    assert!(!log.contains("answers again"), "{log}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_the_owner_has_seen_is_said_with_the_second_key() {
    let (addr, mut asked) = service("", |key, what, _| match what {
        "GET /v1/whoami" => (
            200,
            json!({"key": {"name": if key == READS { "marks" } else { "page" }}}),
        ),
        "GET /v1/show/seen-until?cut=1" => {
            (200, json!({"id": OTHER, "base": 5, "body": {"seen": AT}}))
        }
        "POST /v1/save" => (200, json!({"id": ID, "change": 9})),
        _ => (404, json!({"error": "no"})),
    })
    .await;
    let dir = tempfile::tempdir().unwrap();
    let web = configured(dir.path(), addr, "");
    let mark = web.req("GET", "/api/brain/seen").send().await;
    assert_eq!(
        mark.json(),
        json!({"id": OTHER, "by": ["marks", "page"], "until": AT, "base": 5})
    );
    while asked.try_recv().is_ok() {}

    let mut seen = async |body: Value| {
        let sent = web.req("POST", "/api/brain/seen").body(body.to_string());
        let status = sent.send().await.status;
        (status, asked.try_recv().ok())
    };
    let (status, said) = seen(json!({"ref": OTHER, "base": 5, "until": AT})).await;
    let save = json!({"ref": OTHER, "base": 5, "set": {"seen": AT}});
    assert_eq!(
        (status, said.unwrap()),
        (200, (READS.into(), "POST /v1/save".into(), save))
    );
    let answered = json!({"question": "Red?", "answer": "not needed"});
    let (_, said) = seen(json!({"ref": ID, "base": 6, "answered": answered})).await;
    let set = &said.unwrap().2["set"];
    assert_eq!(set["answered"]["question"], "Red?");
    assert_eq!(set["answered"]["answer"], "not needed");
    assert_eq!(set["answered"]["at"], set["seen"]);
    for wrong in [
        json!({"ref": ID}),
        json!({"ref": ID, "base": 6, "set": {"title": "Mine"}}),
        json!({"ref": ID, "base": 6, "answered": {"question": "Red?", "answer": "red"}}),
    ] {
        assert_eq!(seen(wrong).await, (400, None));
    }
}

type Poll = (String, String, oneshot::Sender<Value>);

async fn feed(State(polls): State<mpsc::UnboundedSender<Poll>>, req: Request) -> Json<Value> {
    let query = req.uri().query().unwrap().to_owned();
    if query == "since=now" {
        return Json(json!({"upto": 41, "changes": []}));
    }
    let key = req.headers()[header::AUTHORIZATION].to_str().unwrap();
    let (reply, wait) = oneshot::channel();
    polls.send((query, key.to_owned(), reply)).unwrap();
    Json((wait.await).unwrap_or_else(|_| json!({"upto": 42, "changes": []})))
}

async fn signal(stream: &mut reqwest::Response, event: &str, data: &str) {
    let expected = format!("event: {event}\ndata: {data}\n\n");
    let mut received = Vec::new();
    timeout(WAIT, async {
        while received.len() < expected.len() {
            let chunk = stream.chunk().await.unwrap().unwrap();
            received.extend_from_slice(&chunk);
        }
    })
    .await
    .unwrap();
    assert_eq!(String::from_utf8(received).unwrap(), expected);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn brain_feed_is_shared_rereads_tokens_and_ends_on_shutdown() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let changes = axum::routing::get(feed);
    let addr = listen(Router::new().route("/v1/changes", changes).with_state(tx)).await;
    let dir = tempfile::tempdir().unwrap();
    let mut web = configured(dir.path(), addr, "");
    let (query, key, reply) = timeout(WAIT, rx.recv()).await.unwrap().unwrap();
    assert_eq!(
        (&*query, key),
        ("since=41&wait=50", format!("Bearer {FIRST}"))
    );

    let client = reqwest::Client::builder()
        .no_proxy()
        .tls_certs_only([])
        .build()
        .unwrap();
    let connect = || {
        client
            .get(format!("http://{}/api/brain/changes", web.addr))
            .header("Host", common::HOST)
            .header("X-Workbench-Proxy-Secret", SECRET)
            .send()
    };
    let (a, b) = tokio::join!(connect(), connect());
    let (mut a, mut b) = (a.unwrap(), b.unwrap());
    assert_eq!(a.headers()[header::CACHE_CONTROL], "no-store");
    signal(&mut a, "brain", "up").await;
    signal(&mut b, "brain", "up").await;
    assert!(
        rx.try_recv().is_err(),
        "a page must not open a poll of its own"
    );
    let new_key = dir.path().join("new-key");
    std::fs::write(&new_key, SECOND).unwrap();
    std::fs::rename(new_key, dir.path().join("key")).unwrap();
    let rows = json!([{"id": ID, "tags": ["issue", "map"]}, {"id": OTHER, "tags": ["issue"]}]);
    reply.send(json!({"upto": 42, "changes": rows})).unwrap();
    let told = json!({"ids": [ID, OTHER], "tags": ["issue", "map"]}).to_string();
    signal(&mut a, "changed", &told).await;
    signal(&mut b, "changed", &told).await;
    let (query, key, _hold) = timeout(WAIT, rx.recv()).await.unwrap().unwrap();
    assert_eq!(
        (&*query, key),
        ("since=42&wait=50", format!("Bearer {SECOND}"))
    );
    let mut reconnect = connect().await.unwrap();
    signal(&mut reconnect, "brain", "up").await;

    web.sigterm();
    for stream in [&mut a, &mut b, &mut reconnect] {
        let end = timeout(WAIT, stream.chunk()).await.unwrap();
        assert!(end.unwrap().is_none());
    }
    assert!(web.wait_exit().await.success());
    assert!(!web.log().contains("shutdown grace"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn brain_reads_say_when_brain_is_not_configured() {
    let dir = tempfile::tempdir().unwrap();
    let web = Web::start(&dir.path().join("no-hub"));
    let info = web.req("GET", "/api/info").send().await.json();
    assert_eq!(info["brain"], false);
    for path in [
        "brain/find",
        "brain/show/x",
        "brain/seen",
        "finished",
        "cards",
    ] {
        let response = web.req("GET", &format!("/api/{path}")).send().await;
        assert_eq!(response.status, 503, "{path}");
        assert_eq!(response.json()["code"], "brain_not_configured");
    }
}

const CLOSING: &str = "## Result\nThe map loads.\n## What needs the owner\nGrey or blue?\n\
    ## What the owner asked\nA map.\n## What we decided\nNothing.\n\
    ## What we did not prove\nNothing.\n## What is open\nNothing.\n\
    ## Where it is\n/srv/maps\n## What we learned\nNothing.\n";

fn record(id: &str, project: &str, session: &str, text: &str) -> Value {
    json!({"id": id, "title": format!("{project}: finished"), "made_at": AT, "base": 12,
        "tags": ["closing-record"], "body": {"text": text, "names": [format!("closing:{session}:0123")]}})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_closing_record_is_shown_until_its_owner_has_read_it() {
    let rows = [
        record(ID, "harbour", "s1", CLOSING),
        record(
            OTHER,
            "choir",
            "s2",
            "2026-12-24, the record is in its own folder",
        ),
    ];
    let (addr, mut asked) = service("", move |_, what, body| match what {
        "GET /v1/find?tag=closing-record&without=seen&full=1&limit=201" => {
            (200, json!({"found": rows}))
        }
        "POST /v1/save" if body["base"] == 11 => (409, json!({"error": "written to since"})),
        "POST /v1/save" => (200, json!({"id": body["ref"], "change": 13})),
        what => match rows
            .iter()
            .find(|r| what.contains(r["id"].as_str().unwrap()))
        {
            Some(row) => (200, row.clone()),
            None => (404, json!({"error": "no"})),
        },
    })
    .await;
    let dir = tempfile::tempdir().unwrap();
    let projects = dir.path().join("projects");
    for project in ["harbour", "choir"] {
        std::fs::create_dir_all(projects.join(project)).unwrap();
    }
    std::fs::write(projects.join("choir/CLOSING-RECORD.md"), CLOSING).unwrap();
    std::fs::write(projects.join("harbour/SESSION"), "s0 /srv/maps\n").unwrap();
    let script = projects.join("open-again.sh");
    let text = "#!/bin/sh\n[ \"$1\" = harbour ] || { echo no >&2; exit 1; }\nprintf %s \"$2, $3\" > \"$0.told\"\n";
    std::fs::write(&script, text).unwrap();
    std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    let web = configured(dir.path(), addr, "");

    let list = web.req("GET", "/api/finished").send().await;
    assert_eq!(list.status, 200, "{}", list.json());
    let row = |id: &str, name: &str, apart: bool| {
        json!({"id": id, "base": 12, "at": AT, "number": null, "name": name, "summary": [], "result": "The map loads.",
            "needs": "Grey or blue?", "open": "", "text": CLOSING, "apart": apart})
    };
    let shown = json!([row(ID, "harbour", false), row(OTHER, "choir", true)]);
    assert_eq!(list.json(), json!({ "records": shown, "more": false }));

    let seen = async |id: &str, body: Value| {
        let path = format!("/api/finished/{id}");
        let res = web.req("POST", &path).body(body.to_string()).send().await;
        let error = res.json()["error"].as_str().unwrap_or_default().to_owned();
        (res.status, error)
    };
    let mut saved = || {
        let mut all = Vec::new();
        while let Ok((key, what, body)) = asked.try_recv() {
            if what.starts_with("POST") {
                assert_eq!(key, READS);
                assert!(
                    body["set"]["seen"].is_string() && body["set"].as_object().unwrap().len() == 1
                );
                all.push((body["ref"].clone(), body["base"].clone()));
            }
        }
        all
    };
    assert_eq!(seen(ID, json!({"base": 11})).await.1, "written to since");
    saved();
    assert_eq!(seen(ID, json!({"base": 12})).await.0, 200);
    assert_eq!(saved(), [(json!(ID), json!(12))]);

    // Its project has had another session since, so it does not count as read.
    let on = json!({"base": 12, "text": " Grey; "});
    let (status, error) = seen(ID, on.clone()).await;
    assert_eq!(
        (status, &*error),
        (409, "harbour has had another session since")
    );
    assert_eq!(seen(ID, json!({"base": 12, "text": " "})).await.0, 400);
    assert_eq!(seen(ID, json!({"cursor": "12"})).await.0, 400);
    assert_eq!(seen(ID, json!({})).await.0, 404);
    assert_eq!(saved(), []);
    std::fs::write(projects.join("harbour/SESSION"), "s1 /srv/maps\n").unwrap();
    let old = seen(ID, json!({"base": 11, "text": "Grey;"})).await;
    assert_eq!(
        old.1,
        "this record has changed since you read it: read it again"
    );
    assert!(!projects.join("open-again.sh.told").exists());
    assert_eq!(seen(ID, on.clone()).await.0, 200);
    assert_eq!(saved(), [(json!(ID), json!(12))]);
    let told = std::fs::read_to_string(projects.join("open-again.sh.told")).unwrap();
    assert_eq!(told, "Grey;, owner");
    std::fs::write(projects.join("choir/SESSION"), "s2 /srv/choir\n").unwrap();
    assert_eq!(seen(OTHER, on).await.1, "the session did not open: no");
    assert_eq!(saved(), []);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn flashcards_come_from_the_helper_with_the_first_key() {
    const REVIEW: &str = "0194a000-0000-7000-8000-000000000003";
    let (brain, _) = service("", |_, _, _| (500, json!({"error": "not asked"}))).await;
    let (cards, mut asked) = service("/cards", |_, what, body| match what {
        "GET /v1/cards?limit=1000&after=" => (
            200,
            json!({"cards": [{"id": ID, "title": "Q"}], "next_cursor": "1&limit=2"}),
        ),
        // A cursor is one value, whatever is in it.
        "GET /v1/cards?limit=1000&after=1%26limit%3D2" => (
            200,
            json!({"cards": [{"id": OTHER, "title": "R"}], "next_cursor": null}),
        ),
        "GET /v1/decks" => (200, json!({"decks": []})),
        "GET /v1/reviews?after=17&limit=200" => (200, json!({"reviews": [], "cursor": "17"})),
        "GET /v1/reviews?after=x" => (400, json!({"error": "after is a cursor"})),
        "GET /v1/due?limit=1&tz=Europe%2FBrussels" => (200, json!({"cards": []})),
        "POST /v1/reviews" if body["reviews"][0]["card"] == OTHER => {
            (404, json!({"error": "review 1: there is no such card"}))
        }
        "POST /v1/reviews" => (200, json!({"reviews": body["reviews"]})),
        _ => (503, json!({"error": "the service is away"})),
    })
    .await;
    let dir = tempfile::tempdir().unwrap();
    let web = with_cards(dir.path(), brain, "", Some(format!("http://{cards}/cards")));
    let get = async |path: &str| {
        let answer = web.req("GET", &format!("/api/{path}")).send().await;
        (answer.status, answer.json())
    };
    let review = async |card: &str| {
        let body =
            json!({"reviews": [{"id": REVIEW, "card": card, "grade": 3, "reviewed_at": AT}]});
        let answer = web.req("POST", "/api/reviews").body(body.to_string());
        let answer = answer.send().await;
        (answer.status, answer.json())
    };

    // Every card, whatever fits in one answer of the helper.
    assert_eq!(
        get("cards").await,
        (
            200,
            json!({"cards": [{"id": ID, "title": "Q"}, {"id": OTHER, "title": "R"}]})
        )
    );
    assert_eq!(asked.recv().await.unwrap().0, FIRST);
    asked.recv().await.unwrap();
    assert_eq!(get("decks").await, (200, json!({"decks": []})));
    assert_eq!(
        get("reviews?after=17&limit=200").await,
        (200, json!({"reviews": [], "cursor": "17"}))
    );
    assert_eq!(
        get("brain/due?limit=1&tz=Europe%2FBrussels").await,
        (200, json!({"cards": []}))
    );
    let (status, said) = get("reviews?after=x").await;
    assert_eq!((status, &said["error"]), (400, &json!("after is a cursor")));
    let (status, said) = review(ID).await;
    assert_eq!((status, &said["reviews"][0]["id"]), (200, &json!(REVIEW)));
    // The page drops the review that a refusal names.
    let (status, said) = review(OTHER).await;
    assert_eq!(
        (status, &said["error"]),
        (404, &json!("review 1: there is no such card"))
    );
    let (status, said) = get("reviews").await;
    assert_eq!((status, &said["code"]), (503, &json!("brain_unavailable")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn without_an_address_for_flashcards_the_answer_names_the_setting() {
    let (addr, _) = service("", |_, _, _| (200, json!({}))).await;
    let dir = tempfile::tempdir().unwrap();
    let web = configured(dir.path(), addr, "");
    for path in ["cards", "decks", "reviews", "brain/due"] {
        let answer = web.req("GET", &format!("/api/{path}")).send().await;
        assert_eq!(answer.status, 503, "{path}");
        assert_eq!(answer.json()["code"], "cards_not_configured", "{path}");
        assert!(
            answer.json()["error"]
                .as_str()
                .unwrap()
                .contains("services.workbench.brain.cardsUrl"),
            "{path}"
        );
    }
}
