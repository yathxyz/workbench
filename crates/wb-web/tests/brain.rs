mod common;

use std::net::SocketAddr;
use std::path::Path;
use std::sync::{Arc, Mutex};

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
                return Json(json!({"tasks": [task(), legacy]})).into_response();
            }
            Some("q=redirect") => {
                return (
                    StatusCode::TEMPORARY_REDIRECT,
                    [(header::LOCATION, "/tools/brain/redirect-target")],
                )
                    .into_response();
            }
            Some("q=unknown-token") => {
                return (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({"error": "bad token"})),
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
            // Brain's rows are whole task records, with why (and day, once overdue) among the fields.
            let row = |fields: Value| {
                let mut row = task();
                row["props"]["ical_extra"] = json!({"X-FIXTURE": "1"});
                for (key, value) in fields.as_object().unwrap() {
                    row[key] = value.clone();
                }
                row
            };
            return Json(json!({
                "from": "2026-12-01", "days": 7,
                "overdue": [row(json!({"why": "scheduled", "day": "2026-11-30"}))],
                "dated": [
                    {"date": "2026-12-01", "tasks": [row(json!({"why": "due"}))]},
                    {"date": "2026-12-03", "tasks": [
                        row(json!({"why": "due", "occurs_at": "2026-12-03"})),
                        row(json!({"why": "scheduled"})),
                    ]},
                ],
                "next": [row(json!({}))],
            }))
            .into_response();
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
    assert_eq!(response.status, 200);
    let agenda = response.json();
    let row = &agenda["dated"]["2026-12-01"][0];
    assert_eq!(row["id"], ID);
    assert_eq!(row["number"], NUMBER);
    assert_eq!(row["why"], "due");
    assert_eq!(row["body"], "");
    assert_eq!(row["props"], json!({"state": "todo", "due": "2026-12-01"}));
    assert_eq!(agenda["dated"]["2026-12-03"].as_array().unwrap().len(), 1);
    assert_eq!(agenda["dated"]["2026-12-03"][0]["why"], "due+scheduled");
    assert_eq!(agenda["dated"].as_object().unwrap().len(), 2);
    assert_eq!(agenda["overdue"][0]["why"], "scheduled");
    assert!(agenda["overdue"][0].get("day").is_none());
    assert!(agenda["next"][0].get("why").is_none());

    // Not 401, which the browser takes for the end of its own sign-in.
    let response = web
        .req("GET", "/api/brain/tasks?q=unknown-token")
        .send()
        .await;
    assert_eq!(response.status, 403);
    assert_eq!(response.json(), json!({"error": "bad token"}));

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

const HELD_ID: &str = "0194a000-0000-7000-8000-000000000022";
const PROJECTED_ID: &str = "0194a000-0000-7000-8000-000000000023";
const HIDDEN_ID: &str = "0194a000-0000-7000-8000-000000000024";
const DELETED_ID: &str = "0194a000-0000-7000-8000-000000000025";
const UNKNOWN_ID: &str = "0194a000-0000-7000-8000-000000000026";
const PAGE_ID: &str = "0194a000-0000-7000-8000-000000000027";
const ORG_ID: &str = "plan+é";
const UPDATED: &str = "2026-12-01T10:00:00+00:00";
const MARKUP: &str = "<img onerror=alert(1)> [[id:another]]";

fn node(id: &str, kind: &str, title: &str) -> Value {
    json!({
        "id": id, "kind": kind, "title": title, "tags": ["work"], "trust": "owner",
        "updated_at": UPDATED, "body": MARKUP, "revision": 4,
        "props": {"private": "do not send props"}, "deleted_at": null,
        "identifiers": [{"scheme": "org-id", "value": ORG_ID, "content_hash": "not returned"}],
        "created_in": "private session", "links": [],
    })
}

fn titles() -> Value {
    let mut rows = vec![
        // A title snapshot cannot distinguish these two notes.
        json!({"id": PROJECTED_ID, "path": null}),
        json!({"id": HELD_ID, "path": null}),
        json!({"id": HIDDEN_ID, "path": null}),
    ];
    rows.extend((3..200).map(
        |i| json!({"id": format!("0194a000-0000-7000-8000-{i:012x}"), "path": "/private/file.org"}),
    ));
    json!({"results": rows})
}

async fn records_upstream(req: Request) -> Response {
    assert_eq!(
        req.headers()[header::AUTHORIZATION],
        format!("Bearer {FIRST}")
    );
    let method = req.method().as_str();
    let path = req.uri().path();
    let query = req.uri().query();
    let refusal = || {
        json!({
            "error": format!("hidden title and {FIRST}"),
            "current": node(HELD_ID, "note", "Private revision"),
        })
    };
    match (method, path) {
        ("GET", "/v1/changes") => {
            return (StatusCode::FORBIDDEN, Json(refusal())).into_response();
        }
        ("GET", "/v1/search") => {
            return match query {
                Some("q=kind%3Amemory+tag%3Awork+%22caf%C3%A9+%26+tea%22&limit=50") => {
                    Json(json!({"results": [{
                        "id": ID, "kind": "memory", "title": "Café", "tags": ["work"],
                        "trust": "owner", "updated_at": UPDATED, "snippet": MARKUP,
                        "rank": 0.3, "props": {"not": "returned"}
                    }]}))
                    .into_response()
                }
                Some("q=*&limit=50") => Json(json!({"results": []})).into_response(),
                Some("q=permission&limit=50") => {
                    (StatusCode::FORBIDDEN, Json(refusal())).into_response()
                }
                Some("q=unavailable&limit=50") => {
                    (StatusCode::BAD_GATEWAY, Json(refusal())).into_response()
                }
                Some("q=large&limit=50") => "x".repeat((1 << 20) + 1).into_response(),
                other => panic!("unexpected search query: {other:?}"),
            };
        }
        ("GET", "/v1/titles") => {
            assert_eq!(query, Some("kind=note&limit=200"));
            return Json(titles()).into_response();
        }
        // The resolver must distinguish an Org identifier from a node UUID.
        ("GET", "/v1/nodes/org-id:plan+%C3%A9") => {
            assert_eq!(query, None);
            return Json(node(ID, "memory", "Café")).into_response();
        }
        ("GET", path) if path == format!("/v1/nodes/org-id:{ID}") => {
            return Json(node(ID, "memory", "False match")).into_response();
        }
        ("GET", "/v1/nodes/markdown-id:Roadmap_2026-Q4") => {
            assert_eq!(query, None);
            let mut record = node(ID, "note", "Roadmap");
            record["identifiers"] = json!([{"scheme": "markdown-id", "value": "Roadmap_2026-Q4"}]);
            return Json(record).into_response();
        }
        ("GET", "/v1/nodes/markdown-id:other") => {
            let mut record = node(ID, "note", "False match");
            record["identifiers"] = json!([
                {"scheme": "org-id", "value": "other"},
                {"scheme": "markdown-id", "value": "different"}
            ]);
            return Json(record).into_response();
        }
        ("GET", path) if path == format!("/v1/nodes/{ID}") => {
            assert_eq!(query, None);
            let mut record = node(ID, "memory", "Café");
            record["links"] = json!([
                {"id": HELD_ID, "kind": "note", "title": "Named note",
                 "rel": "relates", "forward": true, "edge_id": "not returned"},
                {"id": PROJECTED_ID, "kind": "note", "title": null,
                 "rel": "related_by", "forward": false},
            ]);
            return Json(record).into_response();
        }
        ("GET", path) if path == format!("/v1/nodes/{ID}/history") => {
            assert_eq!(query, None);
            return Json(json!({"revisions": [
                {"revision": 4, "title": "After concurrent update", "trust": "owner", "written_at": UPDATED},
                {"revision": 3, "title": "Before", "trust": "agent", "written_at": UPDATED,
                 "body": "do not send historical bodies", "props": {"not": "returned"}},
            ]})).into_response();
        }
        ("GET", path) if path == format!("/v1/nodes/{HELD_ID}") => {
            let mut record = node(HELD_ID, "note", "Held");
            record["body"] = Value::Null;
            return Json(record).into_response();
        }
        ("GET", path) if path == format!("/v1/nodes/{HELD_ID}/history") => {
            return (StatusCode::FORBIDDEN, Json(refusal())).into_response();
        }
        ("GET", path) if path == format!("/v1/nodes/{PROJECTED_ID}") => {
            let mut record = node(PROJECTED_ID, "note", "Projected");
            record["props"] = json!({"sources": null});
            return Json(record).into_response();
        }
        ("GET", path) if path == format!("/v1/nodes/{PAGE_ID}") => {
            let mut record = node(PAGE_ID, "note", "HTML page");
            record["props"] =
                json!({"page": {"format": "html", "sha256": "0", "size": 9, "source": null}});
            return Json(record).into_response();
        }
        ("GET", path) if path == format!("/v1/nodes/{PAGE_ID}/history") => {
            return (StatusCode::FORBIDDEN, Json(refusal())).into_response();
        }
        ("GET", path) if path == format!("/v1/nodes/{DELETED_ID}") => {
            let mut record = node(DELETED_ID, "note", "Deleted");
            record["deleted_at"] = json!(UPDATED);
            return Json(record).into_response();
        }
        ("GET", path)
            if [HIDDEN_ID, UNKNOWN_ID]
                .iter()
                .any(|id| path == format!("/v1/nodes/{id}")) =>
        {
            return (StatusCode::NOT_FOUND, Json(refusal())).into_response();
        }
        ("PATCH", path) if path == format!("/v1/nodes/{HELD_ID}") => {}
        (method, path) => panic!("unexpected record request: {method} {path}"),
    }

    assert_eq!(query, None);
    let bytes = axum::body::to_bytes(req.into_body(), 1024).await.unwrap();
    let write = serde_json::from_slice::<Value>(&bytes).unwrap();
    if write == json!({"body": "race", "expect_revision": 4}) {
        return (StatusCode::CONFLICT, Json(refusal())).into_response();
    }
    assert_eq!(write, json!({"body": MARKUP, "expect_revision": 4}));
    let mut saved = node(HELD_ID, "note", "Held");
    saved["revision"] = json!(5);
    Json(saved).into_response()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn brain_record_reads_use_configured_search_and_resolve_only_visible_details() {
    let addr =
        listen(Router::new().nest("/tools/brain", Router::new().fallback(records_upstream))).await;
    let dir = tempfile::tempdir().unwrap();
    let web = configured(dir.path(), addr, "/tools/brain");
    let response = web
        .req(
            "GET",
            "/api/brain/records?q=kind%3Amemory%20tag%3Awork%20%22caf%C3%A9%20%26%20tea%22",
        )
        .send()
        .await;
    assert_eq!(response.status, 200);
    assert_eq!(response.header("cache-control"), Some("no-store"));
    assert_eq!(
        response.json(),
        json!({"records": [{
        "id": ID, "kind": "memory", "title": "Café", "tags": ["work"],
        "trust": "owner", "updated_at": UPDATED, "snippet": MARKUP,
    }], "truncated": false})
    );
    assert_eq!(
        web.req("GET", "/api/brain/records?q=%20")
            .send()
            .await
            .json(),
        json!({"records": [], "truncated": false})
    );

    let detail = web
        .req("GET", &format!("/api/brain/records/{ID}"))
        .send()
        .await;
    assert_eq!(detail.status, 200);
    assert_eq!(
        detail.json(),
        json!({
            "id": ID, "kind": "memory", "title": "Café", "tags": ["work"], "trust": "owner",
            "updated_at": UPDATED, "body": MARKUP, "revision": 4, "held": false, "page": false,
            "links": [
                {"id": HELD_ID, "kind": "note", "title": "Named note", "rel": "relates", "forward": true},
                {"id": PROJECTED_ID, "kind": "note", "title": null, "rel": "related_by", "forward": false},
            ],
            "history": [{"revision": 3, "title": "Before", "trust": "agent", "written_at": UPDATED}],
        })
    );
    let org = web
        .req("GET", "/api/brain/records/by-org-id?value=plan%2B%C3%A9")
        .send()
        .await;
    assert_eq!(org.status, 200);
    assert_eq!(org.json()["id"], ID);
    assert_eq!(org.json()["history"][0]["revision"], 3);
    let markdown = web
        .req(
            "GET",
            "/api/brain/records/by-markdown-id?value=Roadmap_2026-Q4",
        )
        .send()
        .await;
    assert_eq!(markdown.status, 200);
    assert_eq!(markdown.json()["id"], ID);
    assert_eq!(markdown.json()["history"][0]["revision"], 3);

    for path in [
        format!("/api/brain/records/{HIDDEN_ID}"),
        format!("/api/brain/records/{UNKNOWN_ID}"),
        format!("/api/brain/records/{DELETED_ID}"),
        format!("/api/brain/records/by-org-id?value={ID}"),
        "/api/brain/records/by-markdown-id?value=other".to_owned(),
    ] {
        let response = web.req("GET", &path).send().await;
        assert_eq!(response.status, 404, "{path}");
        assert_eq!(response.json(), json!({"error": "Brain record not found"}));
    }
    for path in [
        "/api/brain/records?scope=private".to_owned(),
        "/api/brain/records?q=one&q=two".to_owned(),
        format!("/api/brain/records?q={}", "%C3%A9".repeat(201)),
        "/api/brain/records/00000001".to_owned(),
        "/api/brain/records/by-org-id?value=%252F".to_owned(),
        "/api/brain/records/by-org-id?value=one+two".to_owned(),
        "/api/brain/records/by-markdown-id?value=".to_owned(),
        "/api/brain/records/by-markdown-id?value=plan%2B%C3%A9".to_owned(),
        format!(
            "/api/brain/records/by-markdown-id?value={}",
            "a".repeat(201)
        ),
    ] {
        assert_eq!(web.req("GET", &path).send().await.status, 400, "{path}");
    }
    for q in ["unavailable", "large"] {
        let response = web
            .req("GET", &format!("/api/brain/records?q={q}"))
            .send()
            .await;
        assert_eq!(response.status, 503, "{q}");
        assert_eq!(
            response.json(),
            json!({"error": "Brain is unavailable", "code": "brain_unavailable"})
        );
    }
    let denied = web
        .req("GET", "/api/brain/records?q=permission")
        .send()
        .await;
    assert_eq!(denied.status, 403);
    assert_eq!(denied.json(), json!({"error": "Brain access denied"}));
    assert!(!web.log().contains(FIRST));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_current_held_notes_can_be_saved_by_body_and_revision() {
    let addr = listen(Router::new().fallback(records_upstream)).await;
    let dir = tempfile::tempdir().unwrap();
    let web = configured(dir.path(), addr, "");

    let list = web.req("GET", "/api/brain/held-notes").send().await;
    assert_eq!(list.status, 200);
    assert_eq!(
        list.json(),
        json!({"records": [{
        "id": HELD_ID, "kind": "note", "title": "Held", "tags": ["work"],
        "trust": "owner", "updated_at": UPDATED,
    }], "truncated": true})
    );

    let get = web
        .req("GET", &format!("/api/brain/records/{HELD_ID}"))
        .send()
        .await;
    assert_eq!(get.status, 200);
    assert_eq!(get.json()["body"], "");
    assert_eq!(get.json()["held"], true);
    assert_eq!(get.json()["history"], Value::Null);

    let held = format!("/api/brain/held-notes/{HELD_ID}");
    let write = json!({"body": MARKUP, "expect_revision": 4}).to_string();
    // Brain refuses the text of a page, so nothing is sent (the stand-in has no such route).
    let page = web
        .req("GET", &format!("/api/brain/records/{PAGE_ID}"))
        .send()
        .await
        .json();
    assert_eq!((&page["held"], &page["page"]), (&json!(true), &json!(true)));
    let response = web
        .req("PATCH", &format!("/api/brain/held-notes/{PAGE_ID}"))
        .body(write.as_str())
        .send()
        .await;
    assert_eq!(response.status, 400);
    assert_eq!(
        response.json(),
        json!({"error": "This note is an HTML page, so its text cannot be edited here."})
    );
    for id in [ID, PROJECTED_ID, HIDDEN_ID, DELETED_ID] {
        let response = web
            .req("PATCH", &format!("/api/brain/held-notes/{id}"))
            .body(write.as_str())
            .send()
            .await;
        assert_eq!(response.status, 404, "{id}");
        assert_eq!(response.json(), json!({"error": "Brain record not found"}));
    }
    for body in [
        r#"{"body":"never"}"#,
        r#"{"body":null,"expect_revision":4}"#,
        r#"{"body":"never","expect_revision":2147483648}"#,
        r#"{"body":"never","expect_revision":4,"title":"overwrite"}"#,
        r#"["never",4]"#,
    ] {
        assert_eq!(
            web.req("PATCH", &held).body(body).send().await.status,
            400,
            "{body}"
        );
    }
    assert_eq!(
        web.req("PATCH", &format!("{held}?token=never"))
            .body(write.as_str())
            .send()
            .await
            .status,
        400
    );
    assert_eq!(
        web.req("PATCH", &held)
            .without("X-Workbench-Proxy-Secret")
            .body(write.as_str())
            .send()
            .await
            .status,
        403
    );
    for body in [
        r#"{"body":"not written","expect_revision":3}"#,
        r#"{"body":"race","expect_revision":4}"#,
    ] {
        let response = web.req("PATCH", &held).body(body).send().await;
        assert_eq!(response.status, 409);
        assert_eq!(
            response.json(),
            json!({
                "code": "brain_note_conflict", "error": "Brain note changed since it was opened",
            })
        );
    }
    let saved = web.req("PATCH", &held).body(write.as_str()).send().await;
    assert_eq!(saved.status, 200);
    assert_eq!(
        saved.json(),
        json!({
            "id": HELD_ID, "kind": "note", "title": "Held", "tags": ["work"],
            "trust": "owner", "updated_at": UPDATED, "body": MARKUP, "held": true, "page": false,
            "revision": 5, "links": [], "history": null,
        })
    );
}

fn journal_row(id: &str, snippet: &str) -> Value {
    json!({
        "id": id, "title": "Evening", "date": "2026-12-10", "tz": "Europe/Paris",
        "occurred_at": "2026-12-10T00:00:00+01:00", "tags": ["not returned"], "revision": 1,
        "snippet": snippet,
    })
}

async fn day_upstream(req: Request) -> Response {
    assert_eq!(
        req.headers()[header::AUTHORIZATION],
        format!("Bearer {FIRST}")
    );
    assert_eq!(req.method(), "GET");
    let query = req.uri().query();
    let json = match req.uri().path() {
        "/v1/changes" => {
            return (StatusCode::FORBIDDEN, Json(json!({"error": "no feed"}))).into_response();
        }
        "/v1/journal" => match query {
            Some("date=2026-12-10&to=2026-12-12&tz=Europe%2FParis&limit=50") => json!({
                "entries": [
                    journal_row(ID, "Short ✓"),
                    journal_row(HELD_ID, &"é".repeat(240)),
                    journal_row(HIDDEN_ID, &"x".repeat(240)),
                ],
                "next_cursor": "not returned",
            }),
            Some("date=2026-02-30&limit=50") => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"error": "not a real date"})),
                )
                    .into_response();
            }
            Some("date=2026-12-11&limit=50") => return "x".repeat((1 << 20) + 1).into_response(),
            other => panic!("unexpected journal query: {other:?}"),
        },
        // Only an entry that fills Brain's excerpt is read whole.
        path if path == format!("/v1/nodes/{HELD_ID}") => {
            let mut record = node(HELD_ID, "note", "Evening");
            record["body"] = json!("é".repeat(16_001));
            record
        }
        path if path == format!("/v1/nodes/{HIDDEN_ID}") => {
            return (StatusCode::NOT_FOUND, Json(json!({"error": "hidden"}))).into_response();
        }
        "/v1/due" => match query {
            Some("limit=2&tz=Europe%2FParis") => json!({
                "now": UPDATED,
                "counts": {"due": 1, "new": 8, "learning": 0, "reviewed_today": 5, "total": 924},
                "cards": [
                    {"id": ID, "front": "Q", "back": "A", "extra": "not returned",
                     "decks": [{"id": HELD_ID, "title": "learn::go"}], "state": "review",
                     "due_at": UPDATED, "last_reviewed_at": UPDATED, "reps": 3, "lapses": 0,
                     "next": {"1": 600}},
                    {"id": HIDDEN_ID, "front": "New", "back": null, "extra": null, "decks": [],
                     "state": "new", "due_at": null, "last_reviewed_at": null, "reps": 0,
                     "lapses": 0, "next": {"1": 600}},
                ],
            }),
            Some("tz=nowhere") => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"error": "tz must name an IANA time zone"})),
                )
                    .into_response();
            }
            None => return "x".repeat((16 << 20) + 1).into_response(),
            other => panic!("unexpected due query: {other:?}"),
        },
        path => panic!("unexpected request: {path}"),
    };
    Json(json).into_response()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn brain_journal_and_due_cards_carry_only_bounded_page_fields() {
    let addr =
        listen(Router::new().nest("/tools/brain", Router::new().fallback(day_upstream))).await;
    let dir = tempfile::tempdir().unwrap();
    let web = configured(dir.path(), addr, "/tools/brain");
    let info = web.req("GET", "/api/info").send().await;
    assert_eq!(info.json()["brain"], true);

    let journal = web
        .req(
            "GET",
            "/api/brain/journal?date=2026-12-10&to=2026-12-12&tz=Europe/Paris",
        )
        .send()
        .await;
    assert_eq!(journal.status, 200);
    assert_eq!(journal.header("cache-control"), Some("no-store"));
    let at = "2026-12-10T00:00:00+01:00";
    assert_eq!(
        journal.json(),
        json!({"entries": [
            {"id": ID, "date": "2026-12-10", "occurred_at": at, "title": "Evening",
             "body": "Short ✓", "truncated": false},
            {"id": HELD_ID, "date": "2026-12-10", "occurred_at": at, "title": "Evening",
             "body": "é".repeat(16_000), "truncated": true},
        ], "truncated": true})
    );

    let due = web
        .req("GET", "/api/brain/due?limit=2&tz=Europe/Paris")
        .send()
        .await;
    assert_eq!(due.status, 200);
    assert_eq!(
        due.json(),
        json!({
            "counts": {"due": 1, "new": 8, "learning": 0, "reviewed_today": 5, "total": 924},
            "cards": [
                {"id": ID, "front": "Q", "back": "A", "decks": [{"id": HELD_ID, "title": "learn::go"}],
                 "state": "review", "due_at": UPDATED},
                {"id": HIDDEN_ID, "front": "New", "back": null, "decks": [], "state": "new", "due_at": null},
            ],
        })
    );

    for path in [
        "/api/brain/journal",
        "/api/brain/journal?date=2026-12-10&date=2026-12-11",
        "/api/brain/journal?date=2026-12-10&limit=200",
        "/api/brain/journal?date=2026-02-30",
        "/api/brain/due?new=9999",
        "/api/brain/due?deck=any",
        "/api/brain/due?tz=nowhere",
    ] {
        assert_eq!(web.req("GET", path).send().await.status, 400, "{path}");
    }
    for path in ["/api/brain/journal?date=2026-12-11", "/api/brain/due"] {
        let oversized = web.req("GET", path).send().await;
        assert_eq!(oversized.status, 503, "{path}");
        assert_eq!(oversized.json()["code"], "brain_unavailable");
        let outside = web
            .req("GET", path)
            .without("X-Workbench-Proxy-Secret")
            .send()
            .await;
        assert_eq!(outside.status, 403, "{path}");
        assert_eq!(web.req("POST", path).send().await.status, 405, "{path}");
    }
    assert!(!web.log().contains(FIRST));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn brain_reads_say_when_brain_is_not_configured() {
    let dir = tempfile::tempdir().unwrap();
    let web = Web::start(&dir.path().join("no-hub"));
    assert_eq!(
        web.req("GET", "/api/info").send().await.json()["brain"],
        false
    );
    for path in ["/api/brain/journal?date=2026-12-10", "/api/brain/due"] {
        let response = web.req("GET", path).send().await;
        assert_eq!(response.status, 503, "{path}");
        assert_eq!(response.json()["code"], "brain_not_configured");
    }
}

const CLOSING: &str = "## Result\nThe map loads.\n## What needs the owner\nGrey or blue?\n\
    ## What the owner asked\nA map.\n## What we decided\nNothing.\n\
    ## What we did not prove\nNothing.\n## What is open\nNothing.\n\
    ## Where it is\n/srv/maps\n## What we learned\nNothing.\n";
const READS: &str = "brain-token-that-only-acknowledges";

async fn finished_upstream(
    State(read): State<mpsc::UnboundedSender<Value>>,
    req: Request,
) -> Response {
    let (parts, body) = req.into_parts();
    let says = |token: &str| parts.headers[header::AUTHORIZATION] == format!("Bearer {token}");
    let row = |id: &str, more: Value| {
        let mut node = json!({"id": id, "title": "never", "excerpt": "never"});
        node.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        json!({"at": UPDATED, "node": node})
    };
    let record = |project: &str, session: &str, body: &str| {
        json!({"title": format!("{project}: finished"), "body": body,
            "identifiers": [{"scheme": "closing", "value": format!("{session}:0123")}]})
    };
    match (parts.method.as_str(), parts.uri.path()) {
        ("GET", "/v1/changes") => {
            (StatusCode::FORBIDDEN, Json(json!({"error": "no feed"}))).into_response()
        }
        ("GET", "/v1/catchup") => {
            assert!(says(FIRST));
            let query = "new=1&kind=note&tag=closing-record&limit=200";
            assert_eq!(parts.uri.query(), Some(query));
            let new = json!({"acknowledged": null});
            Json(
                json!({"cursor": "12", "changes": [row(ID, new.clone()), row(HELD_ID, new),
                row(DELETED_ID, json!({})),
                row(PROJECTED_ID, json!({"acknowledged": {"at": UPDATED}}))]}),
            )
            .into_response()
        }
        ("GET", path) if path.ends_with(ID) => {
            assert!(says(FIRST));
            Json(record("harbour", "s1", CLOSING)).into_response()
        }
        ("GET", path) if path.ends_with(HELD_ID) => Json(record(
            "choir",
            "s2",
            "2026-12-24, the record is in its own folder",
        ))
        .into_response(),
        ("POST", "/v1/catchup/acknowledged") => {
            assert!(says(READS));
            let body = axum::body::to_bytes(body, 1 << 10).await.unwrap();
            let body: Value = serde_json::from_slice(&body).unwrap();
            if body["cursor"] == "11" {
                let error = json!({"error": "written to since"});
                return (StatusCode::CONFLICT, Json(error)).into_response();
            }
            read.send(body.clone()).unwrap();
            Json(json!({"id": body["id"], "at": UPDATED})).into_response()
        }
        other => panic!("unexpected request: {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_closing_record_is_shown_until_its_owner_has_read_it() {
    let (tell, mut read) = mpsc::unbounded_channel();
    let addr = listen(Router::new().fallback(finished_upstream).with_state(tell)).await;
    let dir = tempfile::tempdir().unwrap();
    let (key, reads) = (dir.path().join("key"), dir.path().join("reads"));
    std::fs::write(&key, FIRST).unwrap();
    std::fs::write(&reads, READS).unwrap();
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
    let web = Web::start_with(&dir.path().join("no-hub"), |cfg| {
        cfg["brain"] = json!({"url": format!("http://{addr}"), "tokenFile": key,
            "acknowledgeTokenFile": reads});
        cfg["projectsDir"] = json!(projects);
    });

    let list = web.req("GET", "/api/finished").send().await;
    assert_eq!(list.status, 200, "{}", list.json());
    let row = |id: &str, name: &str, apart: bool| {
        json!({"id": id, "at": UPDATED, "number": null, "name": name, "summary": [], "result": "The map loads.",
            "needs": "Grey or blue?", "open": "", "text": CLOSING, "apart": apart})
    };
    let rows = json!([row(ID, "harbour", false), row(HELD_ID, "choir", true)]);
    assert_eq!(list.json(), json!({"cursor": "12", "records": rows}));

    let seen = async |id: &str, body: Value| {
        let path = format!("/api/finished/{id}");
        let res = web.req("POST", &path).body(body.to_string()).send().await;
        let error = res.json()["error"].as_str().unwrap_or_default().to_owned();
        (res.status, error)
    };
    assert_eq!(
        seen(ID, json!({"cursor": "11"})).await.1,
        "written to since"
    );
    assert_eq!(seen(ID, json!({"cursor": "12"})).await.0, 200);
    let of = |id: &str| json!({"id": id, "cursor": "12"});
    assert_eq!(read.recv().await.unwrap(), of(ID));

    // Its project has had another session since, so it does not count as read.
    let on = json!({"cursor": "12", "text": " Grey; "});
    let (status, error) = seen(ID, on.clone()).await;
    assert_eq!(
        (status, &*error),
        (409, "harbour has had another session since")
    );
    assert_eq!(seen(ID, json!({"cursor": "12", "text": " "})).await.0, 400);
    assert_eq!(seen("harbour", json!({"cursor": "12"})).await.0, 400);
    assert_eq!(seen(ID, json!({})).await.0, 404);
    assert!(read.try_recv().is_err());
    std::fs::write(projects.join("harbour/SESSION"), "s1 /srv/maps\n").unwrap();
    assert_eq!(seen(ID, on.clone()).await.0, 200);
    assert_eq!(read.recv().await.unwrap(), of(ID));
    let told = std::fs::read_to_string(projects.join("open-again.sh.told")).unwrap();
    assert_eq!(told, "Grey;, owner");
    std::fs::write(projects.join("choir/SESSION"), "s2 /srv/choir\n").unwrap();
    let error = seen(HELD_ID, on).await.1;
    assert_eq!(error, "the session did not open: no");
    assert!(read.try_recv().is_err());
}

async fn artifacts_upstream(
    State(tell): State<mpsc::UnboundedSender<Value>>,
    req: Request,
) -> Response {
    let (parts, body) = req.into_parts();
    let says = |token: &str| parts.headers[header::AUTHORIZATION] == format!("Bearer {token}");
    match (parts.method.as_str(), parts.uri.path()) {
        ("GET", "/v1/changes") => {
            (StatusCode::FORBIDDEN, Json(json!({"error": "no feed"}))).into_response()
        }
        ("GET", "/v1/artifacts") => {
            assert!(says(FIRST));
            // The first one was written to meanwhile, so it is in the second part too.
            if parts.uri.query() == Some("limit=200&offset=1") {
                let row = |id: &str, title: &str| {
                    json!({"id": id, "title": title, "state": "current",
                        "open": {"held": true}})
                };
                return Json(json!({"cursor": "13", "more": false,
                    "results": [row(ID, "Map"), row(HELD_ID, "Old map")]}))
                .into_response();
            }
            assert_eq!(parts.uri.query(), Some("limit=200&offset=0"));
            Json(
                json!({"cursor": "12", "more": true, "seen": null, "counts": {"waits": 1},
                "results": [{"id": ID, "title": "Map", "about": null, "type": "page",
                    "state": "waits", "question": "Grey or blue?", "why": null, "remark": null,
                    "state_by": {"actor": "never", "owner": false},
                    "replaces": [{"id": HELD_ID, "title": "Old map"}],
                    "project": "harbour", "version": null, "provider": "never",
                    "source": {"host": "never", "paths": ["never"], "commit": "never"},
                    "open": {"url": "https://pages.example/map"},
                    "revision": 3, "changed_at": UPDATED, "news": "new"}]}),
            )
            .into_response()
        }
        ("POST", path) => {
            assert!(says(READS));
            let body = axum::body::to_bytes(body, 1 << 10).await.unwrap();
            let body: Value = serde_json::from_slice(&body).unwrap();
            if body["cursor"] == "11" {
                let error = json!({"error": "written to since"});
                return (StatusCode::CONFLICT, Json(error)).into_response();
            }
            tell.send(json!([path, body])).unwrap();
            Json(json!({"id": ID, "at": UPDATED})).into_response()
        }
        other => panic!("unexpected request: {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_agents_made_is_listed_and_its_owner_answers_it() {
    let (tell, mut told) = mpsc::unbounded_channel();
    let addr = listen(Router::new().fallback(artifacts_upstream).with_state(tell)).await;
    let dir = tempfile::tempdir().unwrap();
    let (key, reads) = (dir.path().join("key"), dir.path().join("reads"));
    std::fs::write(&key, FIRST).unwrap();
    std::fs::write(&reads, READS).unwrap();
    let start = |name: &str, reads: Option<&std::path::Path>| {
        Web::start_with(&dir.path().join(name), |cfg| {
            cfg["brain"] = json!({"url": format!("http://{addr}"), "tokenFile": key});
            if let Some(reads) = reads {
                cfg["brain"]["acknowledgeTokenFile"] = json!(reads);
            }
        })
    };
    let web = start("no-hub", Some(&reads));

    let list = web.req("GET", "/api/brain/artifacts").send().await;
    assert_eq!(list.status, 200, "{}", list.json());
    assert!(!list.json().to_string().contains("never"));
    let row = &list.json()["artifacts"][0];
    assert_eq!(list.json()["cursor"], "12");
    assert_eq!(list.json()["more"], false);
    assert_eq!(list.json()["artifacts"].as_array().unwrap().len(), 2);
    assert_eq!(list.json()["artifacts"][1]["title"], "Old map");
    assert_eq!(row["question"], "Grey or blue?");
    assert_eq!(row["replaces"], json!([{"title": "Old map"}]));
    assert_eq!(row["open"]["url"], "https://pages.example/map");

    let path = format!("/api/brain/artifacts/{ID}");
    let settle = async |web: &Web, path: &str, body: Value| {
        let res = web.req("POST", path).body(body.to_string()).send().await;
        res.status
    };
    assert_eq!(settle(&web, &path, json!({"cursor": "12"})).await, 200);
    let seen = json!(["/v1/catchup/acknowledged", {"id": ID, "cursor": "12"}]);
    assert_eq!(told.recv().await.unwrap(), seen);
    for answer in ["answered", "not needed"] {
        let body = json!({"cursor": "12", "answer": answer});
        assert_eq!(settle(&web, &path, body).await, 200);
        let sent = json!(["/v1/artifacts/answered", {"id": ID, "cursor": "12", "answer": answer}]);
        assert_eq!(told.recv().await.unwrap(), sent);
    }
    assert_eq!(settle(&web, &path, json!({"cursor": "11"})).await, 409);
    for other in [json!("yes"), json!(null)] {
        let body = json!({"cursor": "12", "answer": other});
        assert_eq!(settle(&web, &path, body).await, 400);
    }
    assert_eq!(settle(&web, &path, json!({})).await, 400);
    // Another page in the owner's browser has their sign-in, but not this origin.
    for origin in ["https://elsewhere.example", "null"] {
        let body = json!({"cursor": "12"}).to_string();
        let req = web.req("POST", &path).set("Origin", origin).body(body);
        assert_eq!(req.send().await.status, 403, "{origin}");
    }
    let bad = "/api/brain/artifacts/harbour";
    assert_eq!(settle(&web, bad, json!({"cursor": "12"})).await, 400);
    let without = start("no-hub-either", None);
    assert_eq!(settle(&without, &path, json!({"cursor": "12"})).await, 409);
    assert!(told.try_recv().is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_list_of_what_agents_made_that_cannot_be_read_is_logged_once() {
    type Says = Arc<Mutex<(StatusCode, Value)>>;
    async fn upstream(State(says): State<Says>, req: Request) -> Response {
        let (status, body) = match req.uri().path() {
            "/v1/artifacts" => says.lock().unwrap().clone(),
            _ => (StatusCode::FORBIDDEN, json!({"error": "no feed"})),
        };
        (status, Json(body)).into_response()
    }
    let good = json!({"cursor": "12", "more": false, "results": []});
    let says: Says = Arc::new(Mutex::new((StatusCode::OK, good.clone())));
    let addr = listen(Router::new().fallback(upstream).with_state(says.clone())).await;
    let dir = tempfile::tempdir().unwrap();
    let web = configured(dir.path(), addr, "");
    let read = async |status: StatusCode, body: Value| {
        *says.lock().unwrap() = (status, body);
        web.req("GET", "/api/brain/artifacts").send().await.status
    };
    let cannot = "the list of pages and builds cannot be read from Brain";

    assert_eq!(read(StatusCode::OK, good.clone()).await, 200);
    assert!(!web.log().contains("pages and builds"));
    // Each reason is told once, also when they take turns. What Brain wrote is not.
    let refusal = json!({"error": "secret words"});
    let other = json!({"cursor": 12, "more": false, "results": [{"title": "secret words"}]});
    for _ in 0..3 {
        assert_eq!(read(StatusCode::FORBIDDEN, refusal.clone()).await, 403);
        assert_eq!(read(StatusCode::UNAUTHORIZED, refusal.clone()).await, 403);
        assert_eq!(
            read(StatusCode::BAD_GATEWAY, json!("secret words")).await,
            503
        );
        assert_eq!(read(StatusCode::OK, other.clone()).await, 503);
    }
    assert_eq!(read(StatusCode::OK, good.clone()).await, 200);
    assert_eq!(read(StatusCode::OK, good).await, 200);
    let log = web.wait_log("can be read from Brain again", 1).await;
    assert_eq!(log.matches(cannot).count(), 4, "{log}");
    for status in ["401", "403", "502", "200"] {
        assert_eq!(
            log.matches(&format!("it answered {status}")).count(),
            1,
            "{log}"
        );
    }
    assert_eq!(log.matches("another form").count(), 2, "{log}");
    assert_eq!(log.matches("again").count(), 1, "{log}");
    assert!(!log.contains("secret words") && !log.contains(FIRST));
}
