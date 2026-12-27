//! One made-up session, told by the real programs (`tests/told/`), as the tree gives it.

use std::collections::BTreeSet;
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
    (
        "codex",
        "codex/sessions/2026/12/27/rollout-2026-12-27T16-20-02-01a2b84d-4ada-7433-b68d-d1502b601952.jsonl",
    ),
];

/// Rows that one harness has alone: which, how their summary starts, and why.
const ALONE: &[(&str, &str, &str, &str)] = &[
    (
        "claude",
        "note context",
        "<system-reminder>",
        "Claude Code reminds its agent of something, in a record like a prompt",
    ),
    (
        "claude",
        "note notice",
        "Agent \"Write the README\" finished",
        "Claude Code tells its agent by a notice that a helper is done",
    ),
    (
        "omp",
        "tool other",
        "Wait for the helper",
        "omp's agent waits for a helper with a call",
    ),
    (
        "omp",
        "result other",
        "## Completed (1)",
        "the result of that call",
    ),
    (
        "claude",
        "note context",
        "<local-command-caveat>",
        "Claude Code says to its agent what a typed command is",
    ),
    (
        "claude",
        "turn",
        "/compact",
        "only Claude Code stores that the owner typed it",
    ),
    (
        "claude",
        "note command",
        "Compacted",
        "what that command printed",
    ),
    (
        "codex",
        "note context",
        "<environment_context>",
        "Codex says to its agent where it works, in a record like a prompt",
    ),
    (
        "codex",
        "tool other",
        "",
        "Codex's agent waits for a helper with a call",
    ),
    (
        "codex",
        "result other",
        "{\"message\":\"Wait completed.\"",
        "the result of that call",
    ),
    (
        "codex",
        "note agent",
        "readme: README.md is written.",
        "Codex gives its agent the last words of a helper as a message",
    ),
];

/// Fields that differ from Claude Code's: in which rows, and why.
const DIFFERS: &[(&str, &str, &str, &str)] = &[
    (
        "omp",
        "tool read",
        "summary",
        "omp states a purpose, Claude Code has none for this tool",
    ),
    (
        "omp",
        "tool edit",
        "summary",
        "omp states a purpose, Claude Code has none for this tool",
    ),
    (
        "omp",
        "result search",
        "summary",
        "each tool prints what it found in its own way",
    ),
    (
        "omp",
        "result edit",
        "summary",
        "each tool confirms an edit in its own words",
    ),
    (
        "omp",
        "agent",
        "summary",
        "omp gives a helper an ID and no description",
    ),
    (
        "omp",
        "turn",
        "did.calls",
        "the call that waits for the helper",
    ),
    (
        "omp",
        "turn",
        "did.others",
        "the call that waits for the helper",
    ),
    (
        "codex",
        "tool read",
        "summary",
        "Codex reads a file with a command",
    ),
    (
        "codex",
        "tool read",
        "files",
        "Codex reads a file with a command",
    ),
    ("codex", "tool search", "summary", "Codex saves no purpose"),
    ("codex", "tool run", "summary", "Codex saves no purpose"),
    (
        "codex",
        "result edit",
        "summary",
        "each tool confirms an edit in its own words",
    ),
    (
        "codex",
        "tool helper",
        "summary",
        "Codex names a task and does not describe it",
    ),
    (
        "codex",
        "agent",
        "summary",
        "Codex names a task and does not describe it",
    ),
    (
        "codex",
        "note task",
        "summary",
        "Codex saves the task only for the model; its name is known",
    ),
    (
        "codex",
        "turn",
        "did.calls",
        "the call that waits for the helper",
    ),
    (
        "codex",
        "turn",
        "did.others",
        "the call that waits for the helper",
    ),
];

fn dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("src/tree/told")
}

/// Copies a file or a folder. A transcript is as old as its last record, as it was then.
/// The ID of the session becomes that of the fixture where the files are known by it.
fn copy(from: &Path, to: &Path, id: Option<&str>) {
    if from.is_dir() {
        fs::create_dir_all(to).unwrap();
        for entry in fs::read_dir(from).unwrap() {
            let name = entry.unwrap().file_name();
            copy(&from.join(&name), &to.join(&name), id);
        }
        return;
    }
    let mut text = fs::read_to_string(from).unwrap();
    if let Some(id) = id {
        text = text.replace(id, "test");
    }
    fs::write(to, &text).unwrap();
    let rows = text.lines().filter_map(|l| serde_json::from_str(l).ok());
    let last = rows.filter_map(|row| record::time(&row)).max();
    let at = SystemTime::UNIX_EPOCH + Duration::from_millis(last.unwrap_or_default());
    let file = File::options().write(true).open(to).unwrap();
    file.set_modified(at).unwrap();
}

pub(super) fn told(harness: &str) -> Fixture {
    let f = Fixture::new(harness);
    let (_, file) = TOLD.iter().find(|(h, _)| *h == harness).unwrap();
    let from = dir().join(file);
    if harness != "codex" {
        copy(&from, &f.file, None);
        copy(&from.with_extension(""), &f.file.with_extension(""), None);
        return f;
    }
    // The files of its helpers are beside it, and all of them name the session.
    let stem = from.file_stem().unwrap().to_str().unwrap();
    let id = Some(&stem[stem.len() - 36..]);
    let day = f.file.parent().unwrap();
    copy(from.parent().unwrap(), day, id);
    fs::rename(day.join(from.file_name().unwrap()), &f.file).unwrap();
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

fn tree(harness: &str) -> Value {
    let f = told(harness);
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
    for (harness, _) in TOLD {
        let path = dir.join(format!("{harness}.json"));
        let now = serde_json::to_string_pretty(&tree(harness)).unwrap() + "\n";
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

/// A row as far as every harness must say the same, with which kind of row it is.
type Seen = (String, Map<String, Value>);

/// The rows of one agent without those that its harness has alone, whose indexes in
/// `ALONE` go to `used`. Another row is named by its place, as the IDs differ. Thoughts have
/// none, for not every harness saves them.
fn seen(harness: &str, page: &Value, used: &mut Vec<usize>) -> Vec<Seen> {
    let rows = page["nodes"].as_array().unwrap().iter();
    let workers = page["ancestors"].as_array().unwrap().iter();
    let rows: Vec<_> = rows
        .chain(workers.filter(|n| n["kind"] == "agent"))
        .collect();
    let at = |id: &Value| rows.iter().find(|n| n["id"] == *id);
    let what = |n: &Value| {
        let of = at(&n["parent"]).filter(|_| n["kind"] == "result");
        let more = [
            &n["note"],
            &n["does"],
            of.map_or(&Value::Null, |p| &p["does"]),
        ];
        let more = more.iter().find_map(|v| v.as_str()).unwrap_or_default();
        format!("{} {more}", n["kind"].as_str().unwrap())
            .trim_end()
            .to_owned()
    };
    let mut kept = Vec::new();
    for n in &rows {
        let (what, summary) = (what(n), n["summary"].as_str().unwrap());
        let alone = ALONE
            .iter()
            .position(|(h, w, start, _)| *h == harness && *w == what && summary.starts_with(start));
        match alone {
            Some(i) => used.push(i),
            None => kept.push((what, *n)),
        }
    }
    let said = || kept.iter().filter(|(what, _)| what != "thought");
    let place = |id: &Value| json!(said().position(|(_, n)| n["id"] == *id));
    let round = |step: &Value| json!(said().position(|(_, n)| n["step"] == *step));
    let fields = [
        "does", "summary", "state", "note", "files", "lines", "error", "errors", "question",
        "edit", "open",
    ];
    let same = |n: &Value| {
        let mut row: Map<_, _> = fields
            .map(|f| (f.to_owned(), n[f].clone()))
            .into_iter()
            .collect();
        row.insert("parent".to_owned(), place(&n["parent"]));
        row.insert(
            "step".to_owned(),
            (n["step"].as_u64()).map_or(Value::Null, |_| round(&n["step"])),
        );
        for (name, value) in n["did"].as_object().into_iter().flatten() {
            let value = match &**name {
                "ended" => json!(true),
                "answer" => json!([place(&value["id"]), value["text"]]),
                _ => value.clone(),
            };
            row.insert(format!("did.{name}"), value);
        }
        row
    };
    kept.iter()
        .map(|(what, n)| (what.clone(), same(n)))
        .collect()
}

#[test]
fn every_harness_gives_the_same_tree() {
    let (mut alone, mut differs) = (Vec::new(), Vec::new());
    let mut trees = TOLD.iter().map(|(harness, _)| {
        let tree = tree(harness);
        let workers = tree["workers"].as_object().unwrap().values();
        let pages = std::iter::once(&tree).chain(workers).map(|t| &t["page"]);
        let pages: Vec<_> = pages.map(|p| seen(harness, p, &mut alone)).collect();
        (*harness, pages)
    });
    let (_, first) = trees.next().unwrap();
    let mut found = Vec::new();
    for (harness, pages) in trees {
        assert_eq!(pages.len(), first.len(), "{harness}: agents");
        for (ours, theirs) in first.iter().zip(&pages) {
            let thinks = theirs.iter().any(|(what, _)| what == "thought");
            let ours = ours.iter().filter(|(what, _)| thinks || what != "thought");
            let ours: Vec<Seen> = ours.cloned().collect();
            let kinds = |rows: &[Seen]| Vec::from_iter(rows.iter().map(|(what, _)| what.clone()));
            assert_eq!(kinds(theirs), kinds(&ours), "{harness}: rows");
            for (i, ((what, a), (_, b))) in ours.iter().zip(theirs).enumerate() {
                let names: BTreeSet<_> = a.keys().chain(b.keys()).collect();
                for name in names
                    .into_iter()
                    .filter(|name| a.get(*name) != b.get(*name))
                {
                    let known = DIFFERS
                        .iter()
                        .position(|(h, w, field, _)| *h == harness && w == what && field == name);
                    match known {
                        Some(i) => differs.push(i),
                        None => found.push(format!(
                            "{harness}, row {i} ({what}), {name}: {:?}, not {:?}",
                            b.get(name),
                            a.get(name)
                        )),
                    }
                }
            }
        }
    }
    assert!(found.is_empty(), "{}", found.join("\n"));
    // A difference that is gone leaves the lists.
    assert!((0..ALONE.len()).all(|i| alone.contains(&i)), "{alone:?}");
    assert!(
        (0..DIFFERS.len()).all(|i| differs.contains(&i)),
        "{differs:?}"
    );
}
