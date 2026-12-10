mod common;

use std::net::SocketAddr;
use std::path::Path;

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
const NUMBER: &str = "20261201-151207";
const FIRST: &str = "brain-token-before-rotation";
const SECOND: &str = "brain-token-after-rotation";

async fn listen(router: Router) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    addr
}

fn configured(dir: &Path, addr: SocketAddr, prefix: &str) -> Web {
    let key = dir.join("key");
    std::fs::write(&key, format!("{FIRST}\n")).unwrap();
    Web::start_with(&dir.join("no-hub"), |cfg| {
        cfg["brain"] = json!({"url": format!("http://{addr}{prefix}"), "tokenFile": key});
    })
}

fn task() -> Value {
    json!({
        "id": ID, "title": "Cover", "body": null, "tags": ["work"],
        "props": {"state": null, "due": "2026-12-01", "private": {"extra": 42}},
        "number": NUMBER, "revision": 4, "created_by_title": "Agent", "owner_title": "Teammate",
        "trust": "agent", "identifiers": ["not returned"], "warning": "checklist source unavailable"
    })
}

async fn upstream(req: Request) -> Response {
    assert_eq!(
        req.headers()[header::AUTHORIZATION],
        format!("Bearer {FIRST}")
    );
    match (req.method().as_str(), req.uri().path()) {
        ("GET", "/v1/changes") => {
            return (StatusCode::FORBIDDEN, Json(json!({"error": "no feed"}))).into_response();
        }
        ("GET", "/v1/tasks") => match req.uri().query() {
            Some("state=all&tag=work&q=a+%26+b&limit=20&offset=2") => {
                let mut legacy = task();
                legacy["id"] = json!("0194a000-0000-7000-8000-000000000002");
                legacy["number"] = json!(9_007_199_254_740_993u64);
                return Json(json!([task(), legacy])).into_response();
            }
            Some("q=redirect") => {
                return (
                    StatusCode::TEMPORARY_REDIRECT,
                    [(header::LOCATION, "/tools/brain/redirect-target")],
                )
                    .into_response();
            }
            Some("q=malformed") => return Json(json!({"not_tasks": []})).into_response(),
            Some("q=large") => return "x".repeat((16 << 20) + 1).into_response(),
            other => panic!("unexpected task-list query: {other:?}"),
        },
        ("GET", "/redirect-target") => return Json(json!({ "tasks": [] })).into_response(),
        ("GET", "/v1/agenda") => {
            assert_eq!(req.uri().query(), Some("from=2026-12-01&days=7&tag=work"));
            return Json(json!({
                "overdue": [], "dated": { "2026-12-01": [{"task": task(), "why": "due"}] }, "next": []
            })).into_response();
        }
        ("POST", "/v1/tasks") => {
            let bytes = axum::body::to_bytes(req.into_body(), 1024).await.unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&bytes).unwrap(),
                json!({"title": "New ✓", "tags": ["work"]})
            );
            return (StatusCode::CREATED, Json(task())).into_response();
        }
        ("PATCH", path) if path == format!("/v1/tasks/{ID}") => {}
        (method, path) => panic!("unexpected request: {method} {path}"),
    }
    assert_eq!(req.uri().query(), None);
    let bytes = axum::body::to_bytes(req.into_body(), 1024).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap(),
        json!({"expect_revision": 3, "scheduled": null, "add_tags": ["lab"]})
    );
    (
        StatusCode::CONFLICT,
        Json(json!({"error": format!("stale revision for Bearer {FIRST}")})),
    )
        .into_response()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn brain_proxies_only_the_task_route_contract() {
    let addr = listen(Router::new().nest("/tools/brain", Router::new().fallback(upstream))).await;
    let dir = tempfile::tempdir().unwrap();
    let web = configured(dir.path(), addr, "/tools/brain");
    let response = web
        .req(
            "GET",
            "/api/brain/tasks?state=all&tag=work&q=a%20%26%20b&limit=20&offset=2",
        )
        .send()
        .await;
    assert_eq!(response.status, 200);
    assert_eq!(response.header("cache-control"), Some("no-store"));
    let list = response.json();
    let row = &list["tasks"][0];
    assert_eq!(row["number"], NUMBER);
    assert_eq!(list["tasks"][1]["number"], "9007199254740993");
    assert_eq!(row["owner_title"], "Teammate");
    assert_eq!(row["created_by_title"], "Agent");
    assert_eq!(row["body"], "");
    assert_eq!(row["props"], json!({"state": "todo", "due": "2026-12-01"}));
    assert!(row.get("identifiers").is_none());
    let response = web
        .req("GET", "/api/brain/agenda?from=2026-12-01&days=7&tag=work")
        .send()
        .await;
    let row = &response.json()["dated"]["2026-12-01"][0];
    assert_eq!(row["id"], ID);
    assert_eq!(row["number"], NUMBER);
    assert_eq!(row["why"], "due");

    let patch = format!("/api/brain/tasks/{ID}");
    let response = web
        .req("PATCH", &patch)
        .body(r#"{"expect_revision":3,"scheduled":null,"add_tags":["lab"]}"#)
        .send()
        .await;
    assert_eq!(response.status, 409);
    assert_eq!(
        response.json(),
        json!({"error": "stale revision for Bearer [redacted]"})
    );
    let response = web
        .req("POST", "/api/brain/tasks")
        .body(r#"{"title":"New ✓","tags":["work"]}"#)
        .send()
        .await;
    assert_eq!(response.status, 201);
    let created = response.json();
    assert_eq!(created["number"], NUMBER);
    assert_eq!(created["warning"], "checklist source unavailable");

    for (method, path, body) in [
        ("GET", "/api/brain/tasks?scope=private", ""),
        ("GET", "/api/brain/agenda?projections=1", ""),
        (
            "POST",
            "/api/brain/tasks?path=%2Fv1%2Fnodes",
            r#"{"title":"No"}"#,
        ),
        (
            "POST",
            "/api/brain/tasks",
            r#"["No",null,null,null,null,null,null]"#,
        ),
        (
            "PATCH",
            "/api/brain/tasks/%2E%2E%2Fnodes",
            r#"{"expect_revision":4}"#,
        ),
        ("PATCH", &patch, r#"{"title":"No revision"}"#),
        (
            "PATCH",
            &patch,
            r#"{"expect_revision":4,"base_revision":4}"#,
        ),
    ] {
        assert_eq!(
            web.req(method, path).body(body).send().await.status,
            400,
            "{method} {path}"
        );
    }
    assert_eq!(
        web.req("GET", "/api/brain/tasks")
            .without("X-Workbench-Proxy-Secret")
            .send()
            .await
            .status,
        403
    );
    for q in ["redirect", "malformed", "large"] {
        let response = web
            .req("GET", &format!("/api/brain/tasks?q={q}"))
            .send()
            .await;
        assert_eq!(response.status, 503, "{q}");
        assert_eq!(response.json()["code"], "brain_unavailable");
        assert_eq!(response.header("location"), None);
    }
    assert!(!web.log().contains(FIRST));
}

type Poll = (String, String, oneshot::Sender<Value>);

async fn feed(State(polls): State<mpsc::UnboundedSender<Poll>>, req: Request) -> Json<Value> {
    let query = req.uri().query().unwrap();
    if query == "after=now" {
        assert_eq!(
            req.headers()[header::AUTHORIZATION],
            format!("Bearer {FIRST}")
        );
        return Json(json!({"cursor": "9007199254740993"}));
    }
    let (reply, wait) = oneshot::channel();
    polls
        .send((
            query.to_owned(),
            req.headers()[header::AUTHORIZATION]
                .to_str()
                .unwrap()
                .to_owned(),
            reply,
        ))
        .unwrap();
    Json(
        wait.await
            .unwrap_or_else(|_| json!({"cursor": "9007199254740994", "changes": []})),
    )
}

async fn signal(stream: &mut reqwest::Response, name: &str) {
    let expected = format!("event: tasks\ndata: {name}\n\n");
    let mut received = Vec::new();
    timeout(WAIT, async {
        while received.len() < expected.len() {
            let chunk = stream.chunk().await.unwrap().unwrap();
            received.extend_from_slice(&chunk);
        }
    })
    .await
    .unwrap();
    assert_eq!(received, expected.as_bytes());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn brain_feed_is_shared_rereads_tokens_and_ends_on_shutdown() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let addr = listen(
        Router::new()
            .route("/v1/changes", axum::routing::get(feed))
            .with_state(tx),
    )
    .await;
    let dir = tempfile::tempdir().unwrap();
    let mut web = configured(dir.path(), addr, "");
    let (query, token, reply) = timeout(WAIT, rx.recv()).await.unwrap().unwrap();
    assert_eq!(query, "after=9007199254740993&kind=task&wait=50");
    assert_eq!(token, format!("Bearer {FIRST}"));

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
    signal(&mut a, "ready").await;
    signal(&mut b, "ready").await;
    assert!(
        rx.try_recv().is_err(),
        "SSE subscribers must not open upstream polls"
    );

    let new_key = dir.path().join("new-key");
    std::fs::write(&new_key, SECOND).unwrap();
    std::fs::rename(new_key, dir.path().join("key")).unwrap();
    reply
        .send(json!({"cursor": "9007199254740994", "changes": [{"node": task()}]}))
        .unwrap();
    signal(&mut a, "changed").await;
    signal(&mut b, "changed").await;
    let (query, token, _hold) = timeout(WAIT, rx.recv()).await.unwrap().unwrap();
    assert_eq!(query, "after=9007199254740994&kind=task&wait=50");
    assert_eq!(token, format!("Bearer {SECOND}"));
    let mut reconnect = connect().await.unwrap();
    signal(&mut reconnect, "ready").await;

    web.sigterm();
    for stream in [&mut a, &mut b, &mut reconnect] {
        assert!(
            timeout(WAIT, stream.chunk())
                .await
                .unwrap()
                .unwrap()
                .is_none()
        );
    }
    assert!(web.wait_exit().await.success());
    assert!(!web.log().contains("shutdown grace"));
}
