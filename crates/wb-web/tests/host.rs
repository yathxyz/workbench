//! The unit counts in host status, through the fixture's `systemctl`.

mod common;

use common::Web;
use serde_json::json;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn status_counts_the_system_managers_units() {
    let dir = tempfile::tempdir().unwrap();
    let web = Web::start(&dir.path().join("hub.sock"));
    let bin = web.dir.path().join("bin");
    std::fs::write(
        bin.join("units.json"),
        json!([
            {"unit": "a.service", "load": "loaded", "active": "active", "sub": "running", "description": "A", "extra": 1},
            {"unit": "b.service", "load": "loaded", "active": "failed", "sub": "failed", "description": "B"}
        ])
        .to_string(),
    )
    .unwrap();

    let status = web.req("GET", "/api/status").send().await.json();
    assert_eq!(
        status["units"],
        json!({"total": 2, "active": 1, "failed": 1, "failedNames": ["b.service"]})
    );
}
