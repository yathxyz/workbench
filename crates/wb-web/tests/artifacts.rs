//! `/api/artifact/{node}` and `/api/db/{node}` (design §3.5.5, M5-W3): srcdoc versions,
//! the 409 shape and the per-node db.

mod common;

use common::Web;
use serde_json::{Value, json};

async fn put(web: &Web, node: &str, body: Value) -> (u16, Value) {
    let res = web
        .req("PUT", &format!("/api/artifact/{node}"))
        .set("Content-Type", "application/json")
        .body(body.to_string())
        .send()
        .await;
    (res.status, res.json())
}

const PIN: &str = "sha384-Osd5ajpMlHWR548F5c/jaJ2M5kj1L/SPfFQ4TzHcPfIpqKnoXI/yY4QpvB15qdka";
const STYLE_PIN: &str = "sha512-wCAavckN8XvU22/LbmhxVqVEu1RvOicB7m+zr+9rMD6+MUj9ArxxJfuOFUt9eMcc1ofgDOWsOuo79MVs64bYIA==";
const PIN_DATA: &str = "Y29uc3QgcmV2aWV3ZWQgPSB0cnVlOw==";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn published_dependency_bytes_are_in_the_immutable_version_and_read_back_cold() {
    let dir = tempfile::tempdir().unwrap();
    let dependencies = json!({
        (PIN): {"mime": "text/javascript", "data": PIN_DATA},
        (STYLE_PIN): {"mime": "text/css", "data": "cCB7IGNvbG9yOiByZWQ7IH0="},
    });
    let html = format!(
        concat!(
            r#"<script src="https://cdn.jsdelivr.net/npm/example@1.2.3/example.js" integrity="{0}"></script>"#,
            r#"<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/example@1.2.3/example.css" integrity="{1}">"#
        ),
        PIN, STYLE_PIN,
    );
    let state = dir.path().join("state");
    let start = || {
        Web::start_with(&dir.path().join("hub.sock"), |cfg| {
            cfg["stateDir"] = json!(state);
        })
    };
    let web = start();
    let (status, page) = put(
        &web,
        "pinned",
        json!({"html": html, "dependencies": dependencies}),
    )
    .await;
    assert_eq!(status, 200, "{page}");
    let v = page["version"].as_str().unwrap();
    let as_page = json!({"kind": "page", "html": html, "dependencies": dependencies});
    drop(web);
    let web = start();
    let res = web
        .req("GET", &format!("/api/artifact/pinned?v={v}"))
        .send()
        .await;
    assert_eq!(res.status, 200);
    assert_eq!(res.json()["content"], as_page);
    let dir = state.join("artifacts/pinned");
    let raw = std::fs::read(dir.join(format!("v/{v}.json"))).unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&raw).unwrap(), as_page);

    let (status, files) = put(
        &web,
        "pinned",
        json!({"files": {"app.js": "const local = true;"}, "ifMatch": v}),
    )
    .await;
    assert_eq!(status, 200, "{files}");
    let head = web.req("GET", "/api/artifact/pinned").send().await.json();
    assert_eq!(head["content"]["kind"], "files");
    assert_eq!(head["content"]["dependencies"], dependencies);

    let (status, cleared) = put(
        &web,
        "pinned",
        json!({"files": {"index.html": "<p>standalone</p>"}, "dependencies": {}, "ifMatch": files["version"]}),
    )
    .await;
    assert_eq!(status, 200, "{cleared}");
    assert!(
        web.req("GET", "/api/artifact/pinned").send().await.json()["content"]
            .get("dependencies")
            .is_none()
    );
    let retained = web
        .req("GET", &format!("/api/artifact/pinned?v={v}"))
        .send()
        .await
        .json();
    assert_eq!(retained["content"], as_page);

    // Removing only the approval bytes is a distinct revision even with identical HTML.
    let (status, unpinned) = put(&web, "pinned", json!({"html": html})).await;
    assert_eq!(status, 200);
    assert_ne!(unpinned["version"], page["version"]);
    let (status, empty) = put(&web, "pinned", json!({"html": html, "dependencies": {}})).await;
    assert_eq!(status, 200);
    assert_eq!(empty["version"], unpinned["version"]);
    assert_eq!(empty["changed"], false);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn malformed_dependencies_do_not_replace_the_head() {
    let dir = tempfile::tempdir().unwrap();
    let web = Web::start(&dir.path().join("hub.sock"));
    let (status, page) = put(&web, "checked", json!({"html": "<p>published</p>"})).await;
    assert_eq!(status, 200);
    let head = &page["version"];
    let overlong = "A".repeat(((1usize << 20) + 2).div_ceil(3) * 4);
    for (pin, mime, data) in [
        (PIN, "text/plain", PIN_DATA),
        (PIN, "text/javascript", "SGVsbG8="), // Different bytes.
        (PIN, "text/javascript", "Y29uc3QgcmV2aWV3ZWQgPSB0cnVlOx=="), // Noncanonical pad bits.
        (PIN, "text/javascript", "Y29uc3QgcmV2aWV3ZWQgPSB0cnVlOw"), // Missing padding.
        (
            "sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            "text/javascript",
            PIN_DATA,
        ),
        (
            "sha256-qBAK5qoZQNC2Y7sxzUZhQuu9vVGHExuS2TgYmHgy64k=",
            "text/javascript",
            "/w==", // Non-UTF-8.
        ),
        (PIN, "text/javascript", overlong.as_str()),
    ] {
        let (status, error) = put(
            &web,
            "checked",
            json!({"html": "<p>not published</p>", "ifMatch": head, "dependencies": {
                (pin): {"mime": mime, "data": data},
            }}),
        )
        .await;
        assert_eq!(status, 400, "{error}");
    }
    let current = web.req("GET", "/api/artifact/checked").send().await.json();
    assert_eq!(current["meta"]["head"], *head);
    assert_eq!(current["content"]["html"], "<p>published</p>");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn legacy_history_reads_as_full_ids_without_accepting_short_if_match() {
    const FIRST: &str = "95f90c9d2d905a7c943b51aefcc7c870805c6bcc17eceafd7599bc56d10d27a9";
    const HEAD: &str = "d06481a2ceef6e2e8710426ecc59e514592c72048f1da19df221bb6b0a17b0ac";
    const ORPHAN: &str = "b6799c5114787ea53358218265681ea7b766918fc325206b0e3424c5b79e1fd1";
    const AT: &str = "2024-01-01T00:00:00";
    let dir = tempfile::tempdir().unwrap();
    let state = dir.path().join("state");
    let node = state.join("artifacts/legacy");
    let versions = node.join("v");
    std::fs::create_dir_all(&versions).unwrap();
    for (sha, html) in [
        (FIRST, "<p>legacy first</p>"),
        (HEAD, "<p>legacy head</p>"),
        (ORPHAN, "<p>orphan</p>"),
    ] {
        std::fs::write(
            versions.join(format!("{}.json", &sha[..16])),
            format!(r#"{{"kind":"page","html":"{html}"}}"#),
        )
        .unwrap();
    }
    std::fs::write(
        node.join("meta.json"),
        json!({"head": &HEAD[..16], "versions": [
            {"sha": &FIRST[..16], "at": AT}, {"sha": &HEAD[..16], "at": AT},
        ], "capabilities": {"db": {}}})
        .to_string(),
    )
    .unwrap();
    let web = Web::start_with(&dir.path().join("hub.sock"), |cfg| {
        cfg["stateDir"] = json!(state);
    });
    let unrelated = web
        .req("GET", &format!("/api/artifact/legacy?v={ORPHAN}"))
        .send()
        .await;
    assert_eq!(unrelated.status, 404);
    assert!(versions.join(format!("{}.json", &HEAD[..16])).is_file());
    assert!(!versions.join(format!("{HEAD}.json")).exists());
    let got = web.req("GET", "/api/artifact/legacy").send().await.json();
    assert_eq!(
        got["content"],
        json!({"kind": "page", "html": "<p>legacy head</p>"})
    );
    assert_eq!(
        got["meta"],
        json!({"head": HEAD, "versions": [
            {"sha": FIRST, "at": AT}, {"sha": HEAD, "at": AT},
        ], "capabilities": {"db": {}}})
    );
    for id in [FIRST, &FIRST[..16]] {
        let res = web
            .req("GET", &format!("/api/artifact/legacy?v={id}"))
            .send()
            .await;
        assert_eq!(res.status, 200);
        assert_eq!(res.json()["content"]["html"], "<p>legacy first</p>");
    }
    for id in [ORPHAN, &ORPHAN[..16]] {
        let res = web
            .req("GET", &format!("/api/artifact/legacy?v={id}"))
            .send()
            .await;
        assert_eq!(res.status, 404);
    }
    let (status, stale) = put(
        &web,
        "legacy",
        json!({"html": "<p>next</p>", "ifMatch": &HEAD[..16]}),
    )
    .await;
    assert_eq!(status, 409);
    assert_eq!(stale["error"]["head"], HEAD);
    let (status, same) = put(
        &web,
        "legacy",
        json!({"html": "<p>legacy head</p>", "ifMatch": HEAD, "dependencies": {}}),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(same["version"], HEAD);
    assert_eq!(same["changed"], false);
    let (status, next) = put(
        &web,
        "legacy",
        json!({"html": "<p>next</p>", "ifMatch": HEAD}),
    )
    .await;
    assert_eq!(status, 200);
    let next = next["version"].as_str().unwrap();
    for id in [FIRST, &FIRST[..16]] {
        let retained = web
            .req("GET", &format!("/api/artifact/legacy?v={id}"))
            .send()
            .await;
        assert_eq!(retained.status, 200);
        assert_eq!(retained.json()["content"]["html"], "<p>legacy first</p>");
    }
    let short = web
        .req("GET", &format!("/api/artifact/legacy?v={}", &next[..16]))
        .send()
        .await;
    assert_eq!(short.status, 404);
    assert!(versions.join(format!("{FIRST}.json")).is_file());
    assert!(versions.join(format!("{HEAD}.json")).is_file());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn versions_publish_conflict_and_read_back() {
    let dir = tempfile::tempdir().unwrap();
    let web = Web::start(&dir.path().join("hub.sock"));

    // No artifact yet: the empty shape.
    let res = web.req("GET", "/api/artifact/n_a1").send().await;
    assert_eq!(res.status, 200);
    assert_eq!(res.header("cache-control"), Some("no-store"));
    assert_eq!(
        res.json(),
        json!({"meta": {"head": null, "versions": [], "capabilities": {}}, "content": null, "url": null})
    );

    let (status, v1) = put(
        &web,
        "n_a1",
        json!({"html": "<p>one</p>", "capabilities": {"db": {}}, "ifMatch": null}),
    )
    .await;
    assert_eq!(status, 200, "{v1}");
    let h1 = v1["version"].as_str().unwrap().to_owned();
    assert_eq!(v1["url"], Value::Null);
    assert_eq!(v1["changed"], true);
    assert_eq!(v1["meta"]["head"], h1.as_str());
    assert_eq!(v1["meta"]["versions"][0]["sha"], h1.as_str());
    assert_eq!(v1["meta"]["capabilities"], json!({"db": {}}));

    // A second writer holding no head, or an old one, loses with the 409 shape.
    for stale in [Value::Null, json!("0000000000000000")] {
        let (status, err) = put(
            &web,
            "n_a1",
            json!({"html": "<p>two</p>", "ifMatch": stale}),
        )
        .await;
        assert_eq!(status, 409);
        assert_eq!(err["error"]["code"], "conflict");
        assert_eq!(err["error"]["head"], h1.as_str());
        assert!(err["error"]["message"].is_string());
    }

    let (status, v2) = put(&web, "n_a1", json!({"html": "<p>two</p>", "ifMatch": h1})).await;
    assert_eq!(status, 200);
    let h2 = v2["version"].as_str().unwrap().to_owned();
    assert_ne!(h1, h2);

    let head = web.req("GET", "/api/artifact/n_a1").send().await.json();
    assert_eq!(
        head["content"],
        json!({"kind": "page", "html": "<p>two</p>"})
    );
    assert_eq!(head["meta"]["versions"].as_array().unwrap().len(), 2);
    let old = web
        .req("GET", &format!("/api/artifact/n_a1?v={h1}"))
        .send()
        .await
        .json();
    assert_eq!(
        old["content"],
        json!({"kind": "page", "html": "<p>one</p>"})
    );

    // Files patch the head.
    let (status, v3) = put(
        &web,
        "n_a1",
        json!({"files": {"app.js": "x()"}, "ifMatch": h2}),
    )
    .await;
    assert_eq!(status, 200);
    let files = web.req("GET", "/api/artifact/n_a1").send().await.json();
    assert_eq!(files["meta"]["head"], v3["version"]);
    assert_eq!(files["content"]["kind"], "files");
    assert_eq!(
        files["content"]["files"]["index.html"]["text"],
        "<p>two</p>"
    );
    assert_eq!(files["content"]["files"]["app.js"]["text"], "x()");

    // Unknown versions, bad ids and bad bodies.
    assert_eq!(
        web.req("GET", "/api/artifact/n_a1?v=ffffffffffffffff")
            .send()
            .await
            .status,
        404
    );
    assert_eq!(
        web.req("GET", "/api/artifact/n_a1?v=../x")
            .send()
            .await
            .status,
        400
    );
    assert_eq!(web.req("GET", "/api/artifact/a.b").send().await.status, 400);
    assert_eq!(put(&web, "n_a2", json!({"ifMatch": null})).await.0, 400);
    let res = web
        .req("PUT", "/api/artifact/n_a2")
        .body("not json")
        .send()
        .await;
    assert_eq!(res.status, 400);
    // Deleting stays a removed feature.
    assert_eq!(
        web.req("DELETE", "/api/artifact/n_a1").send().await.status,
        404
    );

    // On disk under stateDir, 0600.
    use std::os::unix::fs::PermissionsExt;
    let meta = web.dir.path().join("state/artifacts/n_a1/meta.json");
    assert_eq!(
        std::fs::metadata(&meta).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert!(
        web.dir
            .path()
            .join(format!("state/artifacts/n_a1/v/{h1}.json"))
            .exists()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_large_page_fits_under_the_board_cap() {
    let dir = tempfile::tempdir().unwrap();
    let web = Web::start(&dir.path().join("hub.sock"));
    let html = "x".repeat(4 << 20);
    let (status, _) = put(&web, "n_big", json!({"html": html})).await;
    assert_eq!(status, 200);
    let res = web
        .req("PUT", "/api/artifact/n_big")
        .body(vec![b'x'; (32 << 20) + 1])
        .send()
        .await;
    assert_eq!(res.status, 413);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_db_is_kept_per_node() {
    let dir = tempfile::tempdir().unwrap();
    let web = Web::start(&dir.path().join("hub.sock"));

    assert_eq!(
        web.req("GET", "/api/db/n_d1").send().await.json(),
        json!({})
    );
    let db = json!({"docs": {"data/counter": {"n": 3}}});
    let res = web
        .req("PUT", "/api/db/n_d1")
        .set("Content-Type", "application/json")
        .body(db.to_string())
        .send()
        .await;
    assert_eq!(res.status, 204);
    assert_eq!(web.req("GET", "/api/db/n_d1").send().await.json(), db);
    assert_eq!(
        web.req("GET", "/api/db/n_d2").send().await.json(),
        json!({})
    );

    for bad in ["[1]", "\"x\"", "{"] {
        assert_eq!(
            web.req("PUT", "/api/db/n_d1").body(bad).send().await.status,
            400,
            "{bad}"
        );
    }
    assert_eq!(web.req("GET", "/api/db/n_d1").send().await.json(), db);
    assert_eq!(
        web.req("PUT", "/api/db/..").body("{}").send().await.status,
        400
    );
}
