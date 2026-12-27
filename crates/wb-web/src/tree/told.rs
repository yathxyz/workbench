//! One made-up session, told by the real programs (`tests/told/`), as the tree gives it.

use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde_json::{Map, Value, json};

use super::record;
use super::tests::Fixture;

/// Each harness and the file of its session below `told/`.
const TOLD: &[(&str, &str)] = &[
    (
        "claude",
        "claude/projects/-home-me-garden/ec634622-27da-4784-9d05-c6fe1cd141d2.jsonl",
    ),
    (
        "omp",
        "omp/sessions/-garden/2026-12-27T16-13-51-916Z_01a2b847-a1ac-75a5-a6e7-d545f411df9f.jsonl",
    ),
];

fn dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("src/tree/told")
}

/// Copies a file or a folder. A transcript is as old as its last record, as it was then.
fn copy(from: &Path, to: &Path) {
    if from.is_dir() {
        fs::create_dir_all(to).unwrap();
        for entry in fs::read_dir(from).unwrap() {
            let name = entry.unwrap().file_name();
            copy(&from.join(&name), &to.join(&name));
        }
        return;
    }
    let text = fs::read_to_string(from).unwrap();
    fs::write(to, &text).unwrap();
    let rows = text.lines().filter_map(|l| serde_json::from_str(l).ok());
    let last = rows.filter_map(|row| record::time(&row)).max();
    let at = SystemTime::UNIX_EPOCH + Duration::from_millis(last.unwrap_or_default());
    let file = File::options().write(true).open(to).unwrap();
    file.set_modified(at).unwrap();
}

fn told(harness: &str, file: &str) -> Fixture {
    let f = Fixture::new(harness);
    let from = dir().join(file);
    copy(&from, &f.file);
    copy(&from.with_extension(""), &f.file.with_extension(""));
    f
}

/// Everything that the route says of one agent: its page with all rows, and each entry.
fn all(f: &Fixture, agent: Option<&str>) -> Value {
    let mut page = f.get(json!({"agent":agent, "limit":1024}));
    let rows = page["nodes"].as_array().unwrap().iter();
    let rows = rows.chain(page["ancestors"].as_array().unwrap());
    let entries: Map<_, _> = rows
        .map(|n| {
            let q = json!({"agent":agent, "entry":n["id"], "revision":page["revision"]});
            (n["id"].to_string(), f.get(q))
        })
        .collect();
    // The rest names this run's file.
    let count = page["revision"].as_str().unwrap().rsplit_once(':');
    page["revision"] = json!(format!("told:{}", count.unwrap().1));
    json!({"page":page, "entries":entries})
}

fn tree(harness: &str, file: &str) -> Value {
    let f = told(harness, file);
    let mut tree = all(&f, None);
    let workers = tree["page"]["ancestors"].as_array().unwrap().iter();
    let workers: Map<_, _> = workers
        .filter_map(|n| n["agent"].as_str())
        .map(|agent| (agent.to_owned(), all(&f, Some(agent))))
        .collect();
    tree["workers"] = json!(workers);
    tree
}

/// Other programs test their view against these files.
#[test]
fn the_trees_in_json_are_current() {
    let dir = dir().join("json");
    let mut old = Vec::new();
    for (harness, file) in TOLD {
        let path = dir.join(format!("{harness}.json"));
        let now = serde_json::to_string_pretty(&tree(harness, file)).unwrap() + "\n";
        if fs::read_to_string(&path).unwrap_or_default() != now {
            let _ = fs::create_dir_all(&dir).and_then(|()| fs::write(&path, now));
            old.push(path);
        }
    }
    assert!(
        old.is_empty(),
        "written anew, look at what changed: {old:?}"
    );
}
