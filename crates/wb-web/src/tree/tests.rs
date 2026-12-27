use std::fs::{self, OpenOptions};
use std::io::{BufWriter, Write};
use std::os::unix::fs::FileExt;
use std::path::PathBuf;
use std::time::Instant;

use serde_json::{Value, json};
use tempfile::TempDir;

use super::*;

pub(super) struct Fixture {
    _dir: TempDir,
    pub(super) reader: Reader,
    pub(super) registry: Registry,
    pub(super) file: PathBuf,
    pub(super) id: String,
}

impl Fixture {
    pub(super) fn new(harness: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let file = home.join(match harness {
            "omp" => ".omp/agent/sessions/-project/2026-03-19T13-14-12-123Z_test.jsonl",
            "codex" => ".codex/sessions/2026/12/26/rollout-2026-12-26T15-30-30-test.jsonl",
            _ => ".claude/projects/-project/test.jsonl",
        });
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        File::create(&file).unwrap();
        let reader = Reader {
            sources: Sources::new(home),
            cache: Mutex::default(),
            afar: Afar::default(),
        };
        let registry = Registry::load(home, "here", &home.join("proc"), 1, Default::default());
        let id = id_of(&format!("here/{harness}/test"));
        let f = Self {
            _dir: dir,
            reader,
            registry,
            file,
            id,
        };
        f.register(harness, "here", None);
        f
    }

    pub(super) fn session(&self) -> ObservedSession {
        self.registry.get(&self.id).unwrap()
    }

    pub(super) fn register(&self, harness: &str, host: &str, agent: Option<&str>) {
        let mut payload = json!({"session_id":"test", "transcript_path":self.file,
            "hook_event_name":"UserPromptSubmit", "prompt":"observed only", "kind":"prompt", "text":"observed only"});
        if let Some(id) = agent {
            payload["agent_id"] = json!(id);
        }
        self.registry
            .ingest(host, json!({"harness":harness,"payload":payload}), 1)
            .unwrap();
    }

    pub(super) fn add(&self, mut row: Value) {
        // Both kinds of Claude message record name their role as the type.
        if row["type"].is_null() {
            row["type"] = row["message"]["role"].clone();
        }
        writeln!(
            OpenOptions::new().append(true).open(&self.file).unwrap(),
            "{row}"
        )
        .unwrap();
    }

    pub(super) fn get(&self, query: Value) -> Value {
        let q = serde_json::from_value(query).unwrap();
        let answer = self
            .reader
            .query(&self.registry, "here", &self.session(), &q)
            .unwrap_or_else(|e| panic!("tree: {}", e.into_response().status()));
        serde_json::to_value(answer).unwrap()
    }
}

/// The workers that came with a page.
fn crew(page: &Value) -> Vec<&Value> {
    let ancestors = page["ancestors"].as_array().unwrap().iter();
    ancestors.filter(|n| n["kind"] == "agent").collect()
}

fn owner(id: &str, text: &str) -> Value {
    json!({"uuid":id,"parentUuid":null,"type":"user","message":{"role":"user","content":text}})
}

#[test]
fn complete_records_only_and_replacement_invalidates_bodies() {
    let f = Fixture::new("claude");
    f.add(owner("q", "one"));
    let mut output = OpenOptions::new().append(true).open(&f.file).unwrap();
    write!(output, "{}", owner("r", "second")).unwrap();
    let first = f.get(json!({}));
    assert_eq!(first["total"], 1);
    assert_eq!(first["nodes"][0]["summary"], "one");
    writeln!(output).unwrap();
    let more = f.get(json!({"since":first["revision"]}));
    assert_eq!(more["nodes"].as_array().unwrap().len(), 1);
    assert_eq!(more["nodes"][0]["summary"], "second");
    assert_eq!(f.get(json!({"since":more["revision"]}))["nodes"], json!([]));
    let temp = f.file.with_extension("new");
    fs::write(&temp, format!("{}\n", owner("q", "different"))).unwrap();
    fs::rename(&temp, &f.file).unwrap();
    let reset = f.get(json!({"since":more["revision"]}));
    assert_eq!(reset["reset"], true);
    assert_eq!(reset["nodes"][0]["summary"], "different");
    let stale = Query {
        body: Some(1),
        revision: more["revision"].as_str().map(str::to_owned),
        ..Query::default()
    };
    let error = f
        .reader
        .query(&f.registry, "here", &f.session(), &stale)
        .err()
        .unwrap();
    assert_eq!(error.into_response().status(), StatusCode::CONFLICT);
}

#[test]
fn reverse_results_and_forks_keep_their_own_parents() {
    let f = Fixture::new("claude");
    f.add(owner("q", "Review"));
    f.add(
        json!({"uuid":"calls","parentUuid":"q","message":{"role":"assistant","content":[
        {"type":"tool_use","id":"a","name":"Edit","input":{"file_path":"file"}},
        {"type":"tool_use","id":"b","name":"AskUserQuestion","input":{"questions":[]}}]}}),
    );
    let head = f.get(json!({}));
    assert_eq!(head["nodes"][0]["open"], 1);
    f.add(
        json!({"uuid":"answered","parentUuid":"calls","message":{"role":"user","content":[
        {"type":"tool_result","tool_use_id":"b","content":"yes"},
        {"type":"tool_result","tool_use_id":"a","content":"permission denied","is_error":true}]}}),
    );
    let delta = f.get(json!({"since":head["revision"]}));
    assert_eq!(delta["nodes"][0]["parent"], 3);
    assert_eq!(delta["nodes"][1]["parent"], 2);
    assert_eq!(delta["ancestors"][0]["open"], 0);
    assert_eq!(delta["ancestors"][0]["errors"], 1);
    f.add(json!({"uuid":"alternate","parentUuid":"q","message":{"role":"assistant","content":"another answer"}}));
    f.add(json!({"uuid":"loose","parentUuid":"lost","message":{"role":"assistant","content":"orphan"}}));
    let nodes = f.get(json!({}))["nodes"].clone();
    assert_eq!(nodes[5]["branch"], 1);
    assert_eq!(nodes[6]["kind"], "gap");
    assert_eq!(nodes[7]["parent"], Value::Null);
    assert_eq!(f.get(json!({"jump":"message"}))["target"], 8);
    assert_eq!(
        f.get(json!({"jump":"question","from":5,"direction":"prev"}))["target"],
        1
    );
    assert_eq!(f.get(json!({"jump":"edit","from":1}))["target"], 2);
    assert_eq!(f.get(json!({"jump":"error","from":1}))["target"], 5);
    assert_eq!(
        f.get(json!({"children":2}))["nodes"][0]["summary"],
        "permission denied"
    );
}

#[test]
fn workflow_workers_are_separate_targets_even_when_their_parent_is_flattened() {
    let f = Fixture::new("claude");
    f.add(owner("q", "Check both"));
    f.add(json!({"uuid":"a","parentUuid":"q","message":{"role":"assistant","content":[{"type":"tool_use","name":"Workflow","id":"w","input":{}}]}}));
    f.add(json!({"uuid":"b","parentUuid":"a","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"w","content":"launched"}]},"toolUseResult":{"runId":"wf_one"}}));
    let dir = f.file.with_extension("").join("subagents/workflows/wf_one");
    fs::create_dir_all(&dir).unwrap();
    let before = f.get(json!({}));
    for id in ["alpha", "beta"] {
        fs::write(
            dir.join(format!("agent-{id}.jsonl")),
            format!("{}\n", owner("q", id)),
        )
        .unwrap();
    }
    f.register("claude", "here", Some("beta"));
    let delta = f.get(json!({"since":before["revision"]}));
    assert_eq!(delta["nodes"], json!([]));
    assert_eq!(delta["total"], 3);
    let workers = crew(&delta);
    assert_eq!(workers.len(), 2);
    for node in workers {
        assert_eq!(node["parent"], 2);
        assert_eq!(
            f.get(json!({"agent":node["agent"]}))["nodes"][0]["summary"],
            node["agent"]
        );
        if node["agent"] == "beta" {
            assert_eq!(node["observed"], id_of("here/claude/test/beta"));
        }
    }
    assert_eq!(f.get(json!({"agent":"missing"}))["total"], 0);
}

#[test]
fn omp_title_branches_and_batched_task_results() {
    let f = Fixture::new("omp");
    fs::write(
        &f.file,
        format!("{:<255}\n", r#"{"type":"title","title":"Check"}"#),
    )
    .unwrap();
    f.add(json!({"type":"session","id":"test","version":3}));
    f.add(json!({"id":"a","parentId":null,"type":"message","message":{"role":"user","content":"review"}}));
    f.add(json!({"id":"b","parentId":"a","type":"message","message":{"role":"assistant","content":[{"type":"toolCall","id":"call","name":"task","arguments":{}}]}}));
    f.add(json!({"id":"c","parentId":"b","type":"message","message":{"role":"toolResult","toolCallId":"call","content":[{"type":"text","text":"done"}],"details":{"results":[],"progress":[{"id":"Alpha"},{"id":"Beta"}]}}}));
    f.add(json!({"id":"d","parentId":"a","type":"message","message":{"role":"assistant","content":"different answer"}}));
    let page = f.get(json!({}));
    assert_eq!(page["nodes"][0]["summary"], "review");
    assert_eq!(page["nodes"][3]["branch"], 1);
    let kids = f.get(json!({"children":2}));
    assert_eq!(kids["nodes"][0]["summary"], "done");
    assert_eq!(kids["nodes"].as_array().unwrap().len(), 3);
    assert_eq!(kids["nodes"][1]["agent"], "Alpha");
    assert_eq!(kids["nodes"][2]["agent"], "Beta");
}

#[test]
fn oversized_and_incomplete_lines_do_not_hide_later_records_or_split_utf8() {
    let f = Fixture::new("claude");
    let long = "漢".repeat(9000);
    fs::write(&f.file, vec![b'x'; index::RECORD_MAX + 2]).unwrap();
    assert_eq!(f.get(json!({}))["total"], 0);
    writeln!(OpenOptions::new().append(true).open(&f.file).unwrap()).unwrap();
    f.add(owner("q", &long));
    let page = f.get(json!({}));
    assert_eq!(page["nodes"][0]["kind"], "gap");
    assert_eq!(page["nodes"][1]["body"], true);
    let a = f.get(json!({"body":2,"revision":page["revision"]}));
    let b = f.get(json!({"body":2,"revision":page["revision"],"offset":a["next"]}));
    assert!(a["text"].as_str().unwrap().len() <= BODY_BYTES);
    assert_eq!(
        format!(
            "{}{}",
            a["text"].as_str().unwrap(),
            b["text"].as_str().unwrap()
        ),
        long
    );
    assert!(b["next"].is_null());
}

#[test]
fn a_long_record_without_an_end_is_not_read_again() {
    let f = Fixture::new("claude");
    f.add(owner("q", "go"));
    let start = fs::metadata(&f.file).unwrap().len();
    let mut output = OpenOptions::new().append(true).open(&f.file).unwrap();
    output
        .write_all(&vec![b'x'; index::RECORD_MAX + 9])
        .unwrap();
    assert_eq!(f.get(json!({}))["total"], 1);
    // An end of line in what was passed over is not seen any more.
    let file = OpenOptions::new().write(true).open(&f.file).unwrap();
    file.write_all_at(b"\n", start + 5).unwrap();
    output.write_all(b"xx").unwrap();
    assert_eq!(f.get(json!({}))["total"], 1);
    output.write_all(b"x\n").unwrap();
    f.add(owner("r", "on"));
    let page = f.get(json!({}));
    let rows: Vec<_> = page["nodes"].as_array().unwrap().iter().collect();
    let kinds: Vec<_> = rows.iter().map(|n| n["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["turn", "gap", "turn"]);
    // It is when the file was written anew meanwhile.
    fs::write(&f.file, vec![b'x'; index::RECORD_MAX + 99]).unwrap();
    assert_eq!(f.get(json!({}))["total"], 0);
    let anew = format!(
        "{}\n{}",
        owner("s", "anew"),
        "y".repeat(index::RECORD_MAX + 99)
    );
    fs::write(&f.file, anew).unwrap();
    assert_eq!(f.get(json!({}))["nodes"][0]["summary"], "anew");
}

#[test]
fn what_the_owner_typed_is_read_past_a_long_record() {
    let f = Fixture::new("claude");
    f.add(owner("a", "begin"));
    f.add(owner("b", &"x".repeat(index::RECORD_MAX)));
    f.add(owner("c", "go on"));
    let mut output = OpenOptions::new().append(true).open(&f.file).unwrap();
    write!(output, "{}", owner("d", "no end of line")).unwrap();
    let typed = || {
        let session = f.registry.get(&f.id).unwrap();
        let typed = f.reader.typed(&session, None).unwrap();
        typed.into_iter().map(|(_, text)| text).collect::<Vec<_>>()
    };
    assert_eq!(typed(), ["go on", "no end of line"]);
    writeln!(output).unwrap();
    let long = owner("e", &"x".repeat(index::RECORD_MAX));
    write!(output, "{long}").unwrap();
    assert_eq!(typed(), ["go on", "no end of line"]);
}

#[test]
fn a_file_of_nothing_but_lines_ends_somewhere() {
    let f = Fixture::new("claude");
    fs::write(&f.file, "x\n".repeat(index::ROWS_MAX + 9)).unwrap();
    assert_eq!(f.get(json!({}))["total"], index::ROWS_MAX);
    f.add(owner("q", "go"));
    assert_eq!(f.get(json!({}))["total"], index::ROWS_MAX);
}

#[test]
fn page_and_delta_windows_keep_the_turn_visible() {
    let f = Fixture::new("claude");
    f.add(owner("a", "First question"));
    let start = f.get(json!({}));
    for i in 1..160 {
        f.add(json!({"uuid":i.to_string(),"message":{"role":"assistant","content":format!("answer {i}")}}));
    }
    let page = f.get(json!({"since":start["revision"]}));
    assert_eq!(page["reset"], true);
    assert_eq!(page["ancestors"][0]["summary"], "First question");
    assert_eq!(page["nodes"][PAGE - 1]["summary"], "answer 159");
    assert_eq!(f.get(json!({"around":10}))["nodes"][9]["id"], 10);
    assert_eq!(
        f.get(json!({"children":1,"after":65}))["nodes"][0]["id"],
        66
    );
}

#[test]
fn unregistered_remote_and_unreadable_sources_cannot_return_local_contents() {
    let mut f = Fixture::new("claude");
    f.add(owner("q", "local private text"));
    f.register("claude", "away", None);
    f.id = id_of("away/claude/test");
    let remote = f.get(json!({}));
    assert!(remote["notice"].is_string());
    assert!(!remote.to_string().contains("local private text"));
    f.id = id_of("here/claude/test");
    assert_eq!(
        f.get(json!({}))["nodes"][0]["summary"],
        "local private text"
    );
    fs::remove_file(&f.file).unwrap();
    let tail = f.get(json!({}));
    assert!(tail["notice"].is_string());
    assert!(
        tail["nodes"][0]["summary"]
            .as_str()
            .unwrap()
            .contains("observed only")
    );
}

fn labels(page: &Value) -> Vec<(&str, &str)> {
    let nodes = page["nodes"].as_array().unwrap().iter();
    nodes
        .map(|n| (n["kind"].as_str().unwrap(), n["label"].as_str().unwrap()))
        .collect()
}

#[test]
fn logged_api_requests_are_not_conversation() {
    let f = Fixture::new("claude");
    f.add(owner("q", "go"));
    f.add(json!({"uuid":"a","parentUuid":"q","message":{"role":"assistant","content":[{"type":"tool_use","id":"t","name":"Read","input":{}}]}}));
    for message in [
        json!({"role":"user","content":[{"type":"text","text":"go"}]}),
        json!({"role":"assistant","content":[{"type":"tool_use","id":"t","name":"Read","input":{}}]}),
        json!({"role":"user","content":[{"type":"tool_result","tool_use_id":"t","content":"x"}]}),
    ] {
        f.add(json!({"type":"api-request-blob","hash":"h","sessionId":"test","message":message}));
    }
    f.add(json!({"uuid":"r","parentUuid":"a","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t","content":"x"}]}}));
    let page = f.get(json!({}));
    assert_eq!(page["total"], 3);
    assert_eq!(page["nodes"][2]["parent"], 2);
}

#[test]
fn only_the_owners_words_are_you() {
    let f = Fixture::new("claude");
    let from = |kind: &str, text: &str, meta: bool| {
        json!({"parentUuid":null,"isMeta":meta,"origin":{"kind":kind},
               "message":{"role":"user","content":text}})
    };
    let queued = |kind: &str, prompt: Value| json!({"type":"attachment","attachment":{"type":"queued_command","prompt":prompt,"origin":{"kind":kind}}});
    f.add(from("human", "typed", false));
    f.add(from("task-notification", "done", false));
    f.add(from("peer", "hello", true));
    f.add(from("unclassified", "reminder", true));
    f.add(queued("human", json!("also this")));
    f.add(queued("human", json!([{"type":"text","text":"and this"}])));
    f.add(queued("task-notification", json!("done too")));
    f.add(json!({"type":"attachment","attachment":{"type":"task_status"}}));
    f.add(json!({"parentUuid":null,"isSidechain":true,"message":{"role":"user","content":"Check it"}}));
    f.add(
        json!({"parentUuid":"gone","isSidechain":true,"message":{"role":"user","content":"more"}}),
    );
    let page = f.get(json!({}));
    assert_eq!(
        labels(&page),
        [
            ("turn", "You"),
            ("note", "Notice"),
            ("note", "Agent message"),
            ("note", "Context"),
            ("turn", "You"),
            ("turn", "You"),
            ("note", "Notice"),
            ("note", "Task from the parent agent"),
            ("gap", "History gap"),
            ("note", "Context"),
        ]
    );
    assert_eq!(page["nodes"][6]["parent"], 6);
    assert_eq!(page["nodes"][7]["parent"], Value::Null);
    assert_eq!(f.get(json!({"jump":"question","from":1}))["target"], 5);
}

#[test]
fn a_workers_task_heads_it_after_queued_notices() {
    let f = Fixture::new("claude");
    f.add(json!({"uuid":"n","parentUuid":null,"isSidechain":true,"type":"attachment","attachment":{"type":"queued_command","prompt":"done","origin":{"kind":"task-notification"}}}));
    f.add(json!({"uuid":"t","parentUuid":"n","isSidechain":true,"message":{"role":"user","content":"Check it"}}));
    f.add(json!({"uuid":"a","parentUuid":"t","isSidechain":true,"message":{"role":"assistant","content":"on it"}}));
    f.add(json!({"uuid":"c","parentUuid":"a","isSidechain":true,"message":{"role":"user","content":"more"}}));
    let page = f.get(json!({}));
    assert_eq!(
        labels(&page),
        [
            ("note", "Notice"),
            ("note", "Task from the parent agent"),
            ("message", "Assistant"),
            ("note", "Context"),
        ]
    );
    assert!(page["nodes"][1]["parent"].is_null());
    assert_eq!(page["nodes"][2]["parent"], 2);
    assert_eq!(page["nodes"][3]["parent"], 2);
}

#[test]
fn omp_attribution_names_the_speaker() {
    let f = Fixture::new("omp");
    for message in [
        json!({"role":"user","attribution":"agent","content":"Do this"}),
        json!({"role":"user","attribution":"agent","steering":true,"content":"and that"}),
        json!({"role":"user","attribution":"user","content":"stop"}),
    ] {
        f.add(json!({"type":"message","message":message}));
    }
    f.add(json!({"type":"compaction","id":"c","summary":"so far"}));
    f.add(json!({"type":"custom_message","id":"d","content":"hidden"}));
    f.add(json!({"type":"custom_message","id":"e","parentId":"d",
        "customType":"workbench-message","content":"Message from the owner"}));
    assert_eq!(
        labels(&f.get(json!({}))),
        [
            ("note", "Task from the parent agent"),
            ("note", "Agent message"),
            ("turn", "You"),
            ("note", "Compacted"),
            ("note", "Context"),
        ]
    );
}

#[test]
fn a_compaction_stays_in_its_turn() {
    let f = Fixture::new("claude");
    f.add(owner("q", "go"));
    f.add(json!({"uuid":"a","parentUuid":"q","message":{"role":"assistant","content":"before"}}));
    f.add(json!({"uuid":"b","parentUuid":null,"logicalParentUuid":"a","type":"system","subtype":"compact_boundary","content":"Conversation compacted","compactMetadata":{"preTokens":900,"postTokens":90}}));
    f.add(json!({"uuid":"s","parentUuid":"b","isCompactSummary":true,"message":{"role":"user","content":"so far"}}));
    f.add(json!({"uuid":"c","parentUuid":"s","message":{"role":"assistant","content":"after"}}));
    f.add(json!({"uuid":"d","parentUuid":null,"logicalParentUuid":"never stored","type":"system","subtype":"compact_boundary","content":"Conversation compacted"}));
    let page = f.get(json!({}));
    // The boundary and its summary are one row; the last one has no summary yet.
    assert_eq!(page["total"], 4);
    let row = &page["nodes"][2];
    assert_eq!(
        (&row["note"], &row["label"], &row["summary"]),
        (
            &json!("compaction"),
            &json!("Compacted"),
            &json!("Compacted")
        )
    );
    assert_eq!(row["tokens"], json!([900, 90]));
    let body = f.get(json!({"body":3, "revision":page["revision"]}));
    assert_eq!(body["text"], "so far");
    // It has a row of its own once something else follows.
    f.add(json!({"uuid":"e","parentUuid":"d","message":{"role":"assistant","content":"on"}}));
    let page = f.get(json!({}));
    assert_eq!(page["total"], 6);
    assert_eq!(page["nodes"][4]["key"], "d.0");
    assert_eq!(page["nodes"][4]["note"], "compaction");
    for n in 1..6 {
        assert_eq!(page["nodes"][n]["parent"], 1);
        assert!(page["nodes"][n]["branch"].is_null());
    }
}

#[test]
fn a_skipped_record_does_not_end_its_turn() {
    let f = Fixture::new("claude");
    f.add(owner("q", "go"));
    f.add(json!({"uuid":"a","parentUuid":"q","message":{"role":"assistant","content":[{"type":"tool_use","id":"t","name":"Read","input":{}}]}}));
    // Common with images, and read in full.
    f.add(json!({"uuid":"b","parentUuid":"a","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t","content":"x".repeat(2 << 20)}]}}));
    f.add(json!({"uuid":"c","parentUuid":"b","message":{"role":"user","content":"x".repeat(index::RECORD_MAX)}}));
    f.add(json!({"uuid":"d","parentUuid":"c","message":{"role":"assistant","content":"rest"}}));
    let page = f.get(json!({}));
    assert_eq!(page["total"], 5);
    assert_eq!(page["nodes"][2]["parent"], 2);
    assert_eq!(page["nodes"][3]["kind"], "gap");
    assert_eq!(page["nodes"][3]["parent"], 1);
    assert_eq!(page["nodes"][4]["parent"], 1);
}

#[test]
fn a_key_finds_its_entry_after_positions_moved() {
    let f = Fixture::new("claude");
    f.add(owner("q", "go"));
    f.add(json!({"uuid":"a","parentUuid":"q","message":{"role":"assistant","content":[{"type":"tool_use","name":"Workflow","id":"w","input":{}}]}}));
    f.add(json!({"uuid":"b","parentUuid":"a","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"w","content":"launched"}]},"toolUseResult":{"runId":"wf_one"}}));
    let dir = f.file.with_extension("").join("subagents/workflows/wf_one");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("agent-alpha.jsonl"), "").unwrap();
    f.get(json!({}));
    f.add(json!({"uuid":"c","parentUuid":"b","message":{"role":"assistant","content":"linked"}}));
    let before = f.get(json!({}));
    let mut nodes = before["nodes"].as_array().unwrap().clone();
    // Positions count the records alone, whenever the worker's file appeared.
    assert_eq!(
        (&nodes[3]["key"], &nodes[3]["id"]),
        (&json!("c.0"), &json!(4))
    );
    nodes.extend(crew(&before).into_iter().cloned());
    assert_eq!(nodes.len(), 5);
    f.reader.cache.lock().unwrap().clear();
    for node in nodes {
        let page = f.get(json!({"node":node["key"]}));
        let found = (page["nodes"].as_array().unwrap().iter())
            .chain(crew(&page))
            .find(|n| n["id"] == page["target"]);
        assert_eq!(found.unwrap()["summary"], node["summary"]);
    }
    assert_eq!(f.get(json!({"node":"c.9"}))["target"], Value::Null);
    let old = serde_json::from_value(json!({"around":4,"revision":before["revision"]})).unwrap();
    let error = f
        .reader
        .query(&f.registry, "here", &f.session(), &old)
        .err()
        .unwrap();
    assert_eq!(error.into_response().status(), StatusCode::CONFLICT);
}

#[test]
fn the_end_is_the_newest_record_whatever_workers_an_older_call_has() {
    let f = Fixture::new("claude");
    f.add(owner("q", "go"));
    f.add(json!({"uuid":"a","parentUuid":"q","message":{"role":"assistant","content":[{"type":"tool_use","name":"Workflow","id":"w","input":{}}]}}));
    f.add(json!({"uuid":"b","parentUuid":"a","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"w","content":"launched"}]},"toolUseResult":{"runId":"wf_one"}}));
    f.add(owner("q2", "and now"));
    let dir = f.file.with_extension("").join("subagents/workflows/wf_one");
    fs::create_dir_all(&dir).unwrap();
    let early = f.get(json!({}));
    f.add(json!({"uuid":"c","parentUuid":"q2","message":{"role":"assistant","content":"newest"}}));
    for n in 0..3 {
        fs::write(dir.join(format!("agent-w{n}.jsonl")), "").unwrap();
    }
    for query in [json!({}), json!({"jump":"last"}), json!({"jump":"message"})] {
        let page = f.get(query);
        assert_eq!((&page["total"], &page["target"]), (&json!(5), &json!(5)));
        assert_eq!(page["nodes"][4]["summary"], "newest");
    }
    // Older call, newer files: only the record is new. The workers come along.
    let delta = f.get(json!({"since":early["revision"]}));
    assert_eq!(delta["nodes"].as_array().unwrap().len(), 1);
    assert_eq!(crew(&delta).len(), 3);
    // From a worker, the next question is the one after its call.
    let worker = &crew(&delta)[2]["id"];
    assert_eq!(f.get(json!({"jump":"question","from":worker}))["target"], 4);
}

#[test]
fn a_running_worker_is_linked_before_its_result() {
    let f = Fixture::new("claude");
    f.add(owner("q", "go"));
    f.add(json!({"uuid":"a","parentUuid":"q","message":{"role":"assistant","content":[{"type":"tool_use","name":"Agent","id":"t","input":{}}]}}));
    let before = f.get(json!({}));
    let dir = f.file.with_extension("").join("subagents");
    fs::create_dir_all(&dir).unwrap();
    for (id, call) in [("mine", "t"), ("nested", "elsewhere")] {
        fs::write(
            dir.join(format!("agent-{id}.jsonl")),
            format!("{}\n", owner("w", id)),
        )
        .unwrap();
        let meta = json!({"agentType":"general-purpose","toolUseId":call});
        fs::write(dir.join(format!("agent-{id}.meta.json")), meta.to_string()).unwrap();
    }
    let delta = f.get(json!({"since":before["revision"]}));
    let workers = crew(&delta);
    assert_eq!(workers.len(), 1);
    assert_eq!(workers[0]["agent"], "mine");
    assert_eq!(workers[0]["parent"], 2);
    assert_eq!(
        f.get(json!({"agent":"mine"}))["nodes"][0]["summary"],
        "mine"
    );
    f.add(json!({"uuid":"r","parentUuid":"a","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t","content":"done"}]},"toolUseResult":{"agentId":"mine"}}));
    let page = f.get(json!({}));
    assert_eq!(page["total"], 3);
    assert_eq!(page["nodes"][2]["kind"], "result");
    assert_eq!(crew(&page).len(), 1);
    // A worker's row stands for its call, not for what was before a message.
    let id = &crew(&page)[0]["id"];
    let context = f.get(json!({"context":id, "revision":page["revision"]}));
    assert_eq!(context["before"], false);
    assert_eq!(context["last"]["key"], "r.0");
}

pub(super) fn worker(f: &Fixture, dir: &str, id: &str, meta: Value, rows: &[Value]) -> PathBuf {
    let dir = f.file.with_extension("").join("subagents").join(dir);
    fs::create_dir_all(&dir).unwrap();
    let rows: Vec<_> = rows.iter().map(|r| format!("{r}\n")).collect();
    let path = dir.join(format!("agent-{id}.jsonl"));
    fs::write(&path, rows.concat()).unwrap();
    fs::write(path.with_extension("meta.json"), meta.to_string()).unwrap();
    path
}

#[test]
fn calls_that_name_the_same_run_have_no_endless_workers() {
    let f = Fixture::new("claude");
    let run = f.file.with_extension("").join("subagents/workflows/r");
    fs::create_dir_all(&run).unwrap();
    for n in 0..1000 {
        fs::write(run.join(format!("agent-{n:03}.jsonl")), "").unwrap();
    }
    f.add(owner("q", "go"));
    for n in 0..20 {
        let id = format!("w{n}");
        f.add(
            json!({"uuid":id,"parentUuid":"q","message":{"role":"assistant","content":[
            {"type":"tool_use","name":"Workflow","id":id,"input":{}}]}}),
        );
        f.add(json!({"uuid":format!("r{n}"),"parentUuid":id,"message":{"role":"user","content":[
            {"type":"tool_result","tool_use_id":id,"content":"launched"}]},"toolUseResult":{"runId":"r"}}));
    }
    let count = |call: usize| {
        let page = f.get(json!({"children": call * 2 + 2, "limit": 1024}));
        let nodes = page["nodes"].as_array().unwrap().iter();
        let kinds: Vec<&Value> = nodes.map(|n| &n["kind"]).collect();
        let of = |kind: &str| kinds.iter().filter(|k| **k == kind).count();
        (of("agent"), of("gap"))
    };
    for _ in 0..2 {
        assert_eq!(count(0), (1000, 0));
        assert_eq!(count(8), (192, 1));
        assert_eq!(count(9), (0, 0));
        assert_eq!(count(19), (0, 0));
    }
}

#[test]
fn an_entry_with_endless_results_is_cut() {
    let f = Fixture::new("claude");
    f.add(owner("q", "go"));
    f.add(
        json!({"uuid":"a","parentUuid":"q","message":{"role":"assistant","content":[
        {"type":"tool_use","name":"Bash","id":"t","input":{"command":"yes"}}]}}),
    );
    let most = "y".repeat(9 << 20);
    for text in [&*most, &most, "last"] {
        f.add(json!({"uuid":text.len().to_string(),"parentUuid":"a","message":{"role":"user","content":[
            {"type":"tool_result","tool_use_id":"t","content":text}]}}));
    }
    let revision = f.get(json!({}))["revision"].clone();
    let end = f.get(json!({"entry":2, "field":"output", "offset":18 << 20, "revision":revision}));
    assert_eq!(end["text"], "y\n…");
    assert_eq!(end["next"], Value::Null);
}

#[test]
fn workers_have_a_name_a_state_and_the_last_thing_they_did() {
    let f = Fixture::new("claude");
    f.add(owner("q", "go"));
    let call = |name: &str, input: Value| json!({"uuid":name,"parentUuid":"q","timestamp":"2026-03-19T13:14:12.000Z","message":{"role":"assistant","content":[{"type":"tool_use","name":name,"id":name,"input":input}]}});
    f.add(call(
        "Agent",
        json!({"description":"Check the lock","prompt":"Read it all"}),
    ));
    f.add(call("Workflow", json!({})));
    f.add(json!({"uuid":"b","parentUuid":"Workflow","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"Workflow","content":"launched"}]},"toolUseResult":{"runId":"wf_one"}}));
    let task = json!({"type":"user","isSidechain":true,"message":{"role":"user","content":"Read it all\nand more"}});
    let bash = json!({"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","id":"t","input":{"command":"cargo test","description":"Run the tests"}}]}});
    let meta =
        json!({"agentType":"general-purpose","description":"Check the lock","toolUseId":"Agent"});
    let file = worker(&f, "", "one", meta.clone(), &[task.clone(), bash]);
    worker(
        &f,
        "workflows/wf_one",
        "two",
        json!({"agentType":"workflow-subagent","description":"judge:1"}),
        &[],
    );
    worker(&f, "workflows/wf_one", "three", json!({}), &[task]);
    worker(
        &f,
        "",
        "deep",
        json!({"description":"Look closer","parentAgentId":"one"}),
        &[owner("d", "x")],
    );
    let find = |page: &Value, id: &str| {
        let all = crew(page);
        (*all.iter().find(|n| n["agent"] == id).unwrap()).clone()
    };
    let page = f.get(json!({}));
    let one = find(&page, "one");
    assert_eq!(
        (&one["summary"], &one["label"]),
        (&json!("Check the lock"), &json!("general-purpose"))
    );
    assert_eq!(one["state"], "running");
    assert_eq!(
        one["doing"],
        json!({"does":"run","label":"Bash","summary":"Run the tests","done":false})
    );
    assert_eq!(find(&page, "two")["summary"], "judge:1");
    assert_eq!(find(&page, "three")["summary"], "Read it all");
    assert_eq!(find(&page, "three")["state"], "running");

    let journal = f
        .file
        .with_extension("")
        .join("subagents/workflows/wf_one/journal.jsonl");
    fs::write(journal, "{\"type\":\"started\",\"agentId\":\"three\"}\n{\"type\":\"result\",\"agentId\":\"two\",\"result\":\"x\"}\n").unwrap();
    let state =
        |meta: &Value| fs::write(file.with_extension("meta.json"), meta.to_string()).unwrap();
    let mut done = meta.clone();
    done["finished"] = json!(true);
    state(&done);
    let delta = f.get(json!({"since":page["revision"]}));
    assert_eq!(crew(&delta).len(), 2, "only those that changed");
    assert_eq!(find(&delta, "one")["state"], "done");
    assert!(find(&delta, "one")["took"].is_u64());
    assert_eq!(find(&delta, "two")["state"], "done");
    // A message to a finished worker sets it to work again.
    state(&meta);
    assert_eq!(find(&f.get(json!({})), "one")["state"], "running");

    let head = f.get(json!({"agent":"deep"}))["agent"].clone();
    assert_eq!(head["name"], "Look closer");
    assert_eq!(head["trail"][1]["name"], "Check the lock");
    assert_eq!(head["trail"][1]["agent"], "one");
    assert_eq!(head["trail"][0]["observed"], f.id);
    assert_eq!(
        f.get(json!({"agent":"one"}))["agent"]["doing"]["summary"],
        "Run the tests"
    );
    assert_eq!(f.get(json!({"agent":"two"}))["agent"]["state"], "done");
}

#[test]
fn an_observed_worker_takes_the_name_its_parent_gave_it() {
    let f = Fixture::new("claude");
    let ingest = || {
        let event = json!({"harness":"claude","payload":{"session_id":"test","agent_id":"one","agent_type":"Explore",
            "transcript_path":f.file,"hook_event_name":"SubagentStart"}});
        let id = f.registry.ingest("here", event, 1).unwrap();
        f.reader.name(&f.registry, &id);
        f.registry.get(&id).unwrap().title
    };
    assert_eq!(ingest(), "Explore");
    worker(&f, "", "one", json!({"description":"Find the lock"}), &[]);
    assert_eq!(ingest(), "Find the lock");
    worker(&f, "", "one", json!({"description":"Another"}), &[]);
    assert_eq!(ingest(), "Find the lock");
}

#[test]
fn an_omp_helper_is_called_as_its_call_says_or_by_its_id_and_its_task() {
    let f = Fixture::new("omp");
    f.add(json!({"type":"message", "message":{"role":"user", "content":"go"}}));
    f.omp(
        "1",
        "task",
        json!({"tasks":[{"name":"Beds", "task":"Water them"}]}),
        "Spawned agent `Beds`",
        json!({"progress":[{"id":"Beds"}]}),
    );
    let event = json!({"harness":"omp","payload":{"session_id":"test","agent_id":"Beds","agent_type":"task",
        "transcript_path":f.file,"kind":"subagent_start"}});
    let id = f.registry.ingest("here", event, 1).unwrap();
    // Its file can come after the event.
    assert!(f.reader.name(&f.registry, &id));
    let dir = f.file.with_extension("");
    fs::create_dir_all(&dir).unwrap();
    let task = json!({"type":"message", "message":{"role":"user", "attribution":"agent",
        "content":"Complete assignment thoroughly:\n\nWater them\nall"}});
    fs::write(dir.join("Beds.jsonl"), format!("{task}\n")).unwrap();
    assert!(!f.reader.name(&f.registry, &id));
    let own = f.registry.get(&id).unwrap();
    assert_eq!(
        (&*own.title, own.agent_type.as_deref()),
        ("Beds: Water them", Some("task"))
    );
    assert_eq!(crew(&f.get(json!({})))[0]["summary"], "Beds");
    assert_eq!(
        f.get(json!({"agent":"Beds"}))["agent"]["name"],
        "Beds: Water them"
    );

    let two = json!([{"id":"Beds"}, {"id":"Lawn"}]);
    let tasks = json!([{"name":"Beds", "task":"Water them"}, {"task":"Mow it"}]);
    let f = Fixture::new("omp");
    f.omp(
        "1",
        "task",
        json!({"context":"A garden", "tasks":tasks}),
        "Started",
        json!({"progress":two}),
    );
    let dir = f.file.with_extension("");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("Beds.jsonl"), format!("{task}\n")).unwrap();
    f.omp("2", "wait", json!({}), "Done", json!({}));
    let page = f.get(json!({}));
    assert_eq!(page["nodes"][0]["summary"], "Beds, Mow it");
    assert_eq!(crew(&page)[0]["summary"], "Beds: Water them");
    let wait = row(&page, "Wait for work in the background");
    assert_eq!(wait["does"], "other");
}

#[test]
fn an_observed_worker_stands_below_the_one_that_started_it() {
    let f = Fixture::new("claude");
    let payload = |agent: &str| {
        json!({"session_id":"test","agent_id":agent,"agent_type":"Explore",
        "transcript_path":f.file,"hook_event_name":"SubagentStart"})
    };
    let meta =
        |parent: Value| json!({"description":"Look","agentType":"Explore","parentAgentId":parent});
    assert_eq!(f.reader.parent("claude", &payload("one")), None);
    worker(&f, "", "one", meta(json!(null)), &[]);
    worker(&f, "", "two", meta(json!("one")), &[]);
    let of = |agent: &str| f.reader.parent("claude", &payload(agent)).unwrap()["agent_id"].clone();
    assert_eq!((of("one"), of("two")), (json!(null), json!("one")));
    // One that was put below the session before the file told, as all were once.
    let ids = ["one", "two"].map(|agent| {
        let event = json!({"harness":"claude","payload":payload(agent)});
        f.registry.ingest("here", event, 1).unwrap()
    });
    let parent = |i: usize| f.registry.get(&ids[i]).unwrap().parent.unwrap();
    assert_eq!((parent(0), parent(1)), (f.id.clone(), f.id.clone()));
    for id in &ids {
        f.reader.name(&f.registry, id);
    }
    assert_eq!((parent(0), parent(1)), (f.id.clone(), ids[0].clone()));
}

#[test]
fn rows_say_what_happened_and_the_body_has_it_all() {
    let f = Fixture::new("claude");
    f.add(owner("q", "> an earlier answer\n\nLook at this\nand that"));
    let tools = [
        (
            json!({"name":"Bash","input":{"command":"grep -r x | wc","description":"Count the uses"}}),
            "Count the uses",
            "grep -r x | wc",
        ),
        (
            json!({"name":"Edit","input":{"file_path":"/w/src/a.rs","old_string":"one\ntwo","new_string":"three\nfour"}}),
            "src/a.rs",
            "file_path: /w/src/a.rs\nold_string:\none\ntwo\nnew_string:\nthree\nfour",
        ),
        (
            json!({"name":"Grep","input":{"path":"/w/src","pattern":"fn main"}}),
            "fn main in src",
            "path: /w/src\npattern: fn main",
        ),
        (
            json!({"name":"WebFetch","input":{"prompt":"Read","url":"https://example.org"}}),
            "https://example.org",
            "prompt: Read\nurl: https://example.org",
        ),
        (
            json!({"name":"SendMessage","input":{"to":"one","message":"stop\nnow"}}),
            "to one: stop",
            "to: one\nmessage:\nstop\nnow",
        ),
        (
            json!({"name":"Workflow","input":{"script":"export const meta = { name: 'x', description: 'Judge both' }"}}),
            "Judge both",
            "script: export const meta = { name: 'x', description: 'Judge both' }",
        ),
        (
            json!({"name":"mcp__a__b","input":{"count":3,"on":true}}),
            "count: 3, on: true",
            "count: 3\non: true",
        ),
    ];
    for (tool, _, _) in &tools {
        let mut tool = tool.clone();
        tool["type"] = json!("tool_use");
        f.add(json!({"parentUuid":"q","cwd":"/w","message":{"role":"assistant","content":[tool]}}));
    }
    let from = |origin: Value, text: &str| json!({"parentUuid":"q","origin":origin,"message":{"role":"user","content":text}});
    f.add(from(
        json!({"kind":"task-notification"}),
        "<task-notification>\n<summary>Build &amp; test done</summary>\n</task-notification>",
    ));
    f.add(from(
        json!({"kind":"peer","name":"Reviewer","body":"\nTwo problems\nin it"}),
        "<agent-message from=\"x\">Two problems</agent-message>",
    ));
    f.add(from(
        json!({"kind":"coordinator"}),
        "The coordinator sent a message while you were working:\nFix it",
    ));
    f.add(from(json!({"kind":"human"}), "<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args>now</command-args>"));
    let page = f.get(json!({}));
    let nodes = &page["nodes"];
    assert_eq!(nodes[0]["summary"], "Look at this and that");
    assert_eq!(nodes[0]["text"], "Look at this\nand that");
    let body = |id: usize| f.get(json!({"body":id,"revision":page["revision"]}))["text"].clone();
    assert!(body(1).as_str().unwrap().starts_with("> an earlier"));
    for (i, (_, summary, text)) in tools.iter().enumerate() {
        assert_eq!(nodes[i + 1]["summary"], *summary);
        assert_eq!(nodes[i + 1]["body"], summary != text);
        assert_eq!(body(i + 2), *text);
    }
    let rest: Vec<_> = (8..12)
        .map(|i| nodes[i]["summary"].as_str().unwrap())
        .collect();
    assert_eq!(
        rest,
        [
            "Build & test done",
            "Reviewer: Two problems",
            "Fix it",
            "/compact now"
        ]
    );
    assert!(body(9).as_str().unwrap().starts_with("<task-notification>"));
}

#[test]
fn find_ranks_marks_and_places_its_hits() {
    let f = Fixture::new("claude");
    f.add(owner("q1", "Set up the tunnel"));
    f.add(json!({"uuid":"a","parentUuid":"q1","timestamp":"2026-03-19T13:14:12.000Z","message":{"role":"assistant","content":[
        {"type":"tool_use","id":"t","name":"Bash","input":{"command":"x","description":"Run the WireGuard test"}},
        {"type":"tool_use","id":"u","name":"Edit","input":{"file_path":"wg/test.nix"}}]}}));
    f.add(json!({"uuid":"b","parentUuid":"a","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t","content":"no route","is_error":true}]}}));
    f.add(owner("q2", "Is it done?"));
    let found = |q: Value| f.get(q)["hits"].as_array().unwrap().clone();
    let hits = found(json!({"find":"wgtest"}));
    assert_eq!(hits.len(), 2);
    let bash = hits.iter().find(|h| h["node"]["label"] == "Bash").unwrap();
    assert_eq!(bash["line"], "Bash Run the WireGuard test");
    assert_eq!(bash["marks"].as_array().unwrap().len(), 6);
    assert_eq!(bash["turn"]["summary"], "Set up the tunnel");
    assert!(bash["node"]["at"].is_u64());
    assert_eq!(found(json!({"find":"test bash"})).len(), 1);
    assert_eq!(found(json!({"find":"zzz"})).len(), 0);
    // A filter alone lists the newest first.
    let kind = |k: &str| found(json!({"find":"","kind":k}));
    assert_eq!(kind("you")[0]["node"]["summary"], "Is it done?");
    assert_eq!(kind("you").len(), 2);
    assert_eq!(kind("error")[0]["node"]["summary"], "no route");
    assert_eq!(kind("edit").len(), 1);
    assert_eq!(kind("agent").len(), 0);
    let page = f.get(json!({"find":"","limit":1}));
    assert_eq!(
        (page["hits"].as_array().unwrap().len(), &page["more"]),
        (1, &json!(true))
    );
    for bad in [
        json!({"kind":"you"}),
        json!({"find":"x","jump":"last"}),
        json!({"find":"x".repeat(201)}),
        json!({"limit":0}),
        json!({"limit":1025}),
    ] {
        assert!(
            serde_json::from_value::<Query>(bad)
                .unwrap()
                .validate()
                .is_err()
        );
    }
}

#[test]
fn calls_carry_their_duration_and_outcome() {
    let f = Fixture::new("claude");
    f.add(owner("q", "go"));
    f.add(json!({"uuid":"a","parentUuid":"q","timestamp":"2026-03-19T13:14:12.000Z","message":{"role":"assistant","content":[{"type":"tool_use","id":"t","name":"Bash","input":{"command":"x"}}]}}));
    let before = f.get(json!({}));
    assert_eq!(before["nodes"][1]["state"], Value::Null);
    assert_eq!(before["agent"]["doing"]["done"], false);
    f.add(json!({"uuid":"b","parentUuid":"a","timestamp":"2026-03-19T13:14:15.250Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t","content":"y"}]}}));
    let delta = f.get(json!({"since":before["revision"]}));
    let call = &delta["ancestors"][1];
    assert_eq!(
        (&call["state"], &call["took"]),
        (&json!("done"), &json!(3250))
    );
    assert_eq!(delta["agent"]["doing"]["done"], true);
}

#[test]
fn the_cache_is_bounded_by_files_and_by_rows() {
    let f = Fixture::new("claude");
    let key = |n: usize| n.to_string();
    for n in 0..CACHED_FILES + 1 {
        f.reader.entry(key(n));
    }
    assert_eq!(f.reader.cache().len(), CACHED_FILES);
    let last = f.reader.entry(key(CACHED_FILES));
    f.reader.fit(&last, CACHED_ROWS);
    assert_eq!(f.reader.cache().len(), CACHED_FILES);
    let newest = f.reader.entry("new".into());
    f.reader.fit(&newest, 1);
    assert_eq!(f.reader.cache().len(), 1);
}

#[test]
#[ignore = "manual first-page measurement; run this test alone in a release build"]
fn measure_first_page() {
    let f = Fixture::new("claude");
    let mut file = BufWriter::new(File::create(&f.file).unwrap());
    let large = "x".repeat(7900);
    for i in 0..6400 {
        writeln!(file, "{}", owner(&format!("q{i}"), "Read a file")).unwrap();
        writeln!(file, r#"{{"uuid":"t{i}","parentUuid":"q{i}","message":{{"role":"assistant","content":[{{"type":"tool_use","name":"Read","id":"c{i}","input":{{}}}}]}}}}"#).unwrap();
        writeln!(file, r#"{{"uuid":"r{i}","parentUuid":"t{i}","message":{{"role":"user","content":[{{"type":"tool_result","tool_use_id":"c{i}","content":"{large}"}}]}}}}"#).unwrap();
    }
    drop(file);
    let peak = || {
        fs::read_to_string("/proc/self/status")
            .unwrap()
            .lines()
            .find(|line| line.starts_with("VmHWM:"))
            .unwrap()
            .to_owned()
    };
    let baseline = peak();
    let start = Instant::now();
    let page = f.get(json!({}));
    let bytes = serde_json::to_vec(&page).unwrap();
    let elapsed = start.elapsed();
    assert_eq!(page["target"], 19200);
    assert_eq!(page["nodes"][PAGE - 1]["parent"], 19199);
    println!(
        "{} input bytes; {:?} first page; {} JSON bytes; before {baseline}; after {}",
        f.file.metadata().unwrap().len(),
        elapsed,
        bytes.len(),
        peak()
    );
}

#[test]
fn a_step_is_one_model_response_however_it_is_stored() {
    let f = Fixture::new("claude");
    f.add(owner("q", "go"));
    let said = |id: &str, up: &str, response: &str, block: Value| json!({"uuid":id,"parentUuid":up,"message":{"id":response,"role":"assistant","content":[block]}});
    let call = |id: &str| json!({"type":"tool_use","id":id,"name":"Bash","input":{}});
    let result = |id: &str| json!({"parentUuid":id,"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":id,"content":"x"}]}});
    f.add(said(
        "t",
        "q",
        "msg_1",
        json!({"type":"text","text":"First"}),
    ));
    f.add(said("c1", "t", "msg_1", call("c1")));
    // The first call can answer before the second is written.
    f.add(result("c1"));
    f.add(said("c2", "c1", "msg_1", call("c2")));
    f.add(said("c3", "c2", "msg_2", call("c3")));
    f.add(json!({"uuid":"e","parentUuid":"c3","message":{"role":"assistant","content":[{"type":"text","text":"Done"}, call("c4")]}}));
    let page = f.get(json!({}));
    let steps: Vec<_> = (page["nodes"].as_array().unwrap().iter())
        .map(|n| n["step"].as_u64())
        .collect();
    assert_eq!(
        steps,
        [
            None,
            Some(2),
            Some(2),
            None,
            Some(2),
            Some(6),
            Some(7),
            Some(7)
        ]
    );
}

#[test]
fn raw_gives_the_exact_lines_of_a_call_and_its_results() {
    let f = Fixture::new("claude");
    f.add(owner("q", "go"));
    let call =
        |id: &str| json!({"type":"tool_use","id":id,"name":"Agent","input":{"b":1,"a":"漢"}});
    f.add(json!({"uuid":"a","unknown":[1.50],"message":{"role":"assistant","content":[call("t"), call("u")]}}));
    worker(&f, "", "one", json!({"toolUseId":"t"}), &[]);
    f.add(json!({"uuid":"r","parentUuid":"a","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"u","content":"漢".repeat(9000)}]}}));
    f.add(json!({"uuid":"s","parentUuid":"a","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t","content":"short"}]},"toolUseResult":{"agentId":"one"}}));
    let page = f.get(json!({}));
    let raw = |id: &Value| {
        let (mut text, mut offset, mut pages) = (String::new(), json!(0), 0);
        while !offset.is_null() {
            let part = f.get(json!({"raw":id,"revision":page["revision"],"offset":offset}));
            let more = part["text"].as_str().unwrap();
            assert!(!more.is_empty() && more.len() <= BODY_BYTES);
            text.push_str(more);
            offset = part["next"].clone();
            pages += 1;
        }
        (text, pages)
    };
    let file = fs::read_to_string(&f.file).unwrap();
    let lines: Vec<&str> = file.split_inclusive('\n').collect();
    assert_eq!(raw(&json!(1)), (lines[0].to_owned(), 1));
    assert_eq!(raw(&json!(2)), ([lines[1], lines[3]].concat(), 1));
    let (long, pages) = raw(&json!(3));
    assert_eq!(long, [lines[1], lines[2]].concat());
    assert!(pages > 1);
    assert_eq!(raw(&json!(5)).0, lines[3]);
    // A worker is shown by the call that started it.
    assert_eq!(raw(&crew(&page)[0]["id"]), raw(&json!(2)));
    for bad in [json!({"raw":1}), json!({"raw":1,"body":1,"revision":"x"})] {
        assert!(
            serde_json::from_value::<Query>(bad)
                .unwrap()
                .validate()
                .is_err()
        );
    }
}

fn said(id: &str, parent: &str, response: &str, block: Value) -> Value {
    json!({"uuid":id, "parentUuid":parent, "type":"assistant", "message":{
        "role":"assistant", "id":response, "model":"claude-haiku-4-5", "content":[block],
        "usage":{"input_tokens":3, "cache_read_input_tokens":40,
                 "cache_creation_input_tokens":7, "output_tokens":5}}})
}

fn call(id: &str) -> Value {
    json!({"type":"tool_use", "id":id, "name":"Bash", "input":{"command":"true"}})
}

fn returned(id: &str, parent: &str, call: &str) -> Value {
    json!({"uuid":id, "parentUuid":parent, "type":"user", "message":{"role":"user", "content":[
        {"type":"tool_result", "tool_use_id":call, "content":"done"}]}})
}

fn prompt(id: &str, parent: &str, text: &str) -> Value {
    json!({"uuid":id, "parentUuid":parent, "type":"user", "cwd":"/work",
           "message":{"role":"user", "content":text}})
}

fn attach(id: &str, parent: &str, attachment: Value) -> Value {
    json!({"uuid":id, "parentUuid":parent, "type":"attachment", "attachment":attachment})
}

/// A round of two calls made at once, a second prompt, a compaction and a third prompt.
fn long(f: &Fixture) {
    for row in [
        json!({"uuid":"u1", "parentUuid":null, "type":"user", "cwd":"/start",
               "message":{"role":"user", "content":"first"}}),
        attach(
            "i1",
            "u1",
            json!({"type":"instructions", "files":[{"path":"/start/CLAUDE.md", "content":"secret"}]}),
        ),
        said("a1", "i1", "m1", call("c1")),
        said("a2", "a1", "m1", call("c2")),
        returned("r1", "a1", "c1"),
        returned("r2", "a2", "c2"),
        said("a3", "r2", "m2", json!({"type":"text", "text":"both done"})),
        prompt("u2", "a3", "second"),
        said("a4", "u2", "m3", json!({"type":"text", "text":"yes"})),
        json!({"uuid":"b", "parentUuid":null, "logicalParentUuid":"gone", "type":"system",
               "subtype":"compact_boundary", "content":"Conversation compacted",
               "compactMetadata":{"trigger":"auto", "preTokens":900, "postTokens":90,
                                  "preservedMessages":{"uuids":["a4"]}}}),
        json!({"uuid":"s", "parentUuid":"b", "type":"user", "isCompactSummary":true,
               "message":{"role":"user", "content":"what happened so far"}}),
        attach("f1", "s", json!({"type":"file", "filename":"/start/a.rs"})),
        prompt("u3", "f1", "third"),
        said("a5", "u3", "m4", json!({"type":"text", "text":"fine"})),
    ] {
        f.add(row);
    }
}

impl Fixture {
    fn context(&self, key: &str) -> Value {
        let page = self.get(json!({"node":key}));
        assert!(page["target"].is_u64(), "no {key}");
        self.get(json!({"context":page["target"], "revision":page["revision"]}))
    }

    fn point(&self, key: &str) -> Result<Point, String> {
        let page = self.get(json!({}));
        let revision = page["revision"].as_str().unwrap();
        self.reader
            .point(&self.registry, "here", &self.id, key, revision)
            .map_err(|e| format!("{e:?}"))
    }
}

/// The keys of a context's entries.
fn keys(context: &Value) -> Vec<&str> {
    let nodes = context["nodes"].as_array().unwrap().iter();
    nodes.map(|n| n["key"].as_str().unwrap()).collect()
}

#[test]
fn a_context_ends_with_the_round_of_its_entry() {
    let f = Fixture::new("claude");
    long(&f);
    let round = ["u1.0", "a1.0", "a2.0", "r1.0", "r2.0"];
    for key in &round[1..] {
        let context = f.context(key);
        assert_eq!(keys(&context), round, "{key}");
        assert_eq!(context["last"]["key"], "r2.0");
        assert_eq!(context["fork"], json!({"possible":true, "cwd":"/start"}));
        assert_eq!(context["draft"], Value::Null);
        assert_eq!(
            context["tokens"],
            json!({"input":50, "output":5, "node":3}),
            "from the records"
        );
        assert_eq!(
            context["attached"],
            json!({"total":1, "items":[{"kind":"instructions", "path":"/start/CLAUDE.md"}]})
        );
        assert_eq!(context["compacted"], Value::Null);
        assert_eq!(f.point(key).unwrap().last.as_deref(), Some("r2"));
    }
    // The end of the page is where the next one starts.
    let page = f.get(json!({"node":"r2.0"}));
    let ask = |after: usize| {
        f.get(json!({"context":page["target"], "revision":page["revision"], "limit":3, "after":after}))
    };
    let first = ask(0);
    assert_eq!((keys(&first).len(), &first["total"]), (3, &json!(5)));
    let rest = ask(first["next"].as_u64().unwrap() as usize);
    assert_eq!(keys(&rest), &round[3..]);
    assert_eq!(rest["next"], Value::Null);
}

#[test]
fn an_own_message_stands_for_what_was_before_it() {
    let f = Fixture::new("claude");
    long(&f);
    let second = f.context("u2.0");
    assert_eq!(second["last"]["key"], "a3.0");
    assert_eq!(second["before"], true);
    assert_eq!(second["total"], 6);
    assert_eq!(
        second["draft"],
        json!({"text":"second", "cut":false, "files":0})
    );
    let point = f.point("u2.0").unwrap();
    assert_eq!(point.last.as_deref(), Some("a3"));
    assert_eq!(point.model.as_deref(), Some("claude-haiku-4-5"));
    // Where the session started, not where a later prompt was given.
    assert_eq!(point.cwd, "/start");
    assert_eq!((&*point.key, &*point.summary), ("u2.0", "second"));

    let first = f.context("u1.0");
    assert_eq!((&first["last"], &first["total"]), (&Value::Null, &json!(0)));
    assert_eq!(first["draft"]["text"], "first");
    assert_eq!(first["fork"]["possible"], true);
    assert_eq!(first["tokens"], Value::Null);
    assert_eq!(f.point("u1.0").unwrap().last, None);
}

#[test]
fn a_context_after_a_compaction_is_its_summary_and_what_it_kept() {
    let f = Fixture::new("claude");
    long(&f);
    let after = ["a4.0", "s.0"];
    for key in ["s.0", "u3.0"] {
        let context = f.context(key);
        assert_eq!(keys(&context), after, "{key}");
        assert_eq!(context["last"]["key"], "s.0");
        // The last response was given before it, so its count says nothing here.
        assert_eq!(context["tokens"], Value::Null);
        assert_eq!(
            context["compacted"],
            json!({"node":9, "entries":7, "trigger":"auto", "tokensBefore":900, "tokensAfter":90})
        );
        assert_eq!(f.point(key).unwrap().last.as_deref(), Some("s"));
    }
    let end = f.context("a5.0");
    assert_eq!(keys(&end), ["a4.0", "s.0", "u3.0", "a5.0"]);
    assert_eq!(end["tokens"]["node"], 11);
    assert_eq!(end["attached"]["items"][0]["path"], "/start/a.rs");
    assert_eq!(end["attached"]["total"], 1);
    // Before it, everything is still there.
    let old = f.context("a4.0");
    assert_eq!(
        (&old["total"], &old["compacted"]),
        (&json!(8), &Value::Null)
    );
    assert_eq!(old["fork"]["possible"], true);
}

#[test]
fn places_that_no_session_can_start_from_say_why() {
    let f = Fixture::new("claude");
    long(&f);
    // The owner went back to before the third prompt, and then asked for something else.
    f.add(prompt("u4", "s", "another way"));
    f.add(said("a6", "u4", "m5", call("c9")));
    let why = |key: &str| {
        let context = f.context(key);
        assert_eq!(context["fork"]["possible"], false);
        let reason = context["fork"]["reason"].as_str().unwrap().to_owned();
        let refused = f.point(key).err().unwrap();
        assert!(refused.contains(&reason), "{refused}");
        reason
    };
    assert!(why("a5.0").contains("has left"));
    // The path that was left keeps its own context.
    assert_eq!(keys(&f.context("a5.0"))[2..], ["u3.0", "a5.0"]);
    assert!(why("a6.0").contains("no result yet"));
    let unknown = f.context("a6.0")["unknown"].clone();
    assert!(unknown.as_str().unwrap().contains("no result yet"));
    assert_eq!(f.context("u4.0")["fork"]["possible"], true);
    f.add(returned("r9", "a6", "c9"));
    assert_eq!(f.point("a6.0").unwrap().last.as_deref(), Some("r9"));
    f.add(attach(
        "q",
        "r9",
        json!({"type":"queued_command", "prompt":"and this", "origin":{"kind":"human"}}),
    ));
    f.add(attach(
        "n",
        "q",
        json!({"type":"queued_command", "prompt":"a notice", "origin":{"kind":"task-notification"}}),
    ));
    assert_eq!(f.point("q.0").unwrap().last.as_deref(), Some("r9"));
    assert_eq!(f.context("q.0")["draft"]["text"], "and this");
    assert!(why("n.0").contains("running turn"));
    f.add(prompt("lost", "nowhere", "after a gap"));
    assert!(why("lost.0").contains("not in the transcript"));
    assert!(why("lost.gap").contains("nothing is stored"));
}

#[test]
fn a_point_needs_a_revision_of_this_history() {
    let f = Fixture::new("claude");
    long(&f);
    let old = f.get(json!({}))["revision"].as_str().unwrap().to_owned();
    let at = |key: &str, revision: &str| {
        let point = (f.reader).point(&f.registry, "here", &f.id, key, revision);
        point.err().map(|e| e.into_response().status())
    };
    // More of the same history changes nothing about an entry.
    f.add(prompt("u4", "a5", "fourth"));
    assert_eq!(at("u2.0", &old), None);
    assert_eq!(at("u4.0", &old), Some(StatusCode::CONFLICT));
    assert_eq!(at("nothing.0", &old), Some(StatusCode::CONFLICT));
    fs::write(&f.file, format!("{}\n", owner("u2", "other"))).unwrap();
    assert_eq!(at("u2.0", &old), Some(StatusCode::CONFLICT));
}

#[test]
fn a_context_with_a_hole_is_not_shown_as_whole() {
    let f = Fixture::new("claude");
    long(&f);
    let unknown = |key: &str| f.context(key)["unknown"].as_str().unwrap_or("").to_owned();
    // The call has a result on each of two paths.
    f.add(said("a6", "a5", "m5", call("c9")));
    f.add(returned("r9", "a6", "c9"));
    f.add(said(
        "a7",
        "r9",
        "m6",
        json!({"type":"text", "text":"here"}),
    ));
    f.add(returned("q9", "a6", "c9"));
    assert!(unknown("a6.0").contains("more than one result"));
    let one = f.context("a7.0");
    assert_eq!(keys(&one)[4..], ["a6.0", "r9.0", "a7.0"]);
    // A prompt typed while a call ran, whose result continues it.
    f.add(said("a8", "a7", "m7", call("c10")));
    f.add(attach(
        "typed",
        "a8",
        json!({"type":"queued_command", "prompt":"and this", "origin":{"kind":"human"}}),
    ));
    f.add(returned("r10", "typed", "c10"));
    assert!(unknown("typed.0").contains("running turn"));
    // All the parts of a message are the owner's.
    let mut parts = prompt("two", "r10", "");
    parts["message"]["content"] =
        json!([{"type":"text", "text":"one"}, {"type":"text", "text":"two"}]);
    f.add(parts);
    let second = f.context("two.1");
    assert_eq!(
        (&second["last"]["key"], &second["before"]),
        (&json!("r10.0"), &json!(true))
    );
    // A record that is not there or cannot be read.
    f.add(prompt("lost", "nowhere", "after a gap"));
    f.add(said(
        "a9",
        "lost",
        "m8",
        json!({"type":"text", "text":"well"}),
    ));
    assert!(unknown("a9.0").contains("not in the transcript"));
    assert_eq!(f.context("a9.0")["fork"]["possible"], false);
    assert!(f.point("a9.0").is_err());
    let mut text = fs::read_to_string(&f.file).unwrap();
    text.push_str("{no record\n");
    fs::write(&f.file, text).unwrap();
    f.add(said(
        "a10",
        "no-record",
        "m9",
        json!({"type":"text", "text":"so"}),
    ));
    assert!(unknown("a10.0").contains("not in the transcript"));
}

#[test]
fn a_context_with_results_that_contradict_is_not_known() {
    let f = Fixture::new("claude");
    long(&f);
    let unknown = |key: &str| f.context(key)["unknown"].as_str().unwrap_or("").to_owned();
    // Two calls made at once: the line goes on from the second, and the first has two results.
    f.add(said("a6", "a5", "m5", call("c8")));
    f.add(said("a7", "a6", "m5", call("c9")));
    f.add(returned("r8", "a6", "c8"));
    f.add(returned("q8", "a6", "c8"));
    f.add(returned("r9", "a7", "c9"));
    let text = json!({"type":"text", "text":"here"});
    f.add(said("a8", "r9", "m6", text.clone()));
    assert!(unknown("a8.0").contains("more than one result"));
    // Two results of one call, one after the other.
    f.add(prompt("u6", "a5", "once more"));
    f.add(said("a11", "u6", "m9", call("c11")));
    f.add(returned("x1", "a11", "c11"));
    f.add(returned("x2", "x1", "c11"));
    f.add(said("a12", "x2", "m10", text.clone()));
    assert!(unknown("a12.0").contains("more than one result"));
    // A result whose call was never stored.
    f.add(prompt("u5", "a5", "again"));
    f.add(returned("r7", "u5", "never"));
    f.add(said("a9", "r7", "m7", text.clone()));
    assert!(unknown("r7.0").contains("not in the transcript"));
    assert!(unknown("a9.0").contains("not in the transcript"));
    // A compaction that says it kept what was said only after it.
    f.add(
        json!({"uuid":"b2", "parentUuid":null, "type":"system", "subtype":"compact_boundary",
                 "compactMetadata":{"preservedMessages":{"uuids":["a10"]}}}),
    );
    f.add(
        json!({"uuid":"s2", "parentUuid":"b2", "type":"user", "isCompactSummary":true,
                 "message":{"role":"user", "content":"so far"}}),
    );
    f.add(said("a10", "s2", "m8", text));
    assert!(unknown("s2.0").contains("not in the transcript"));
}

#[test]
fn a_context_needs_the_records_between_and_the_summary() {
    let f = Fixture::new("claude");
    f.add(owner("u1", "first"));
    let text = |text: &str| json!({"type":"text", "text":text});
    f.add(said("a1", "u1", "m1", text("yes")));
    // The owner's message continues a record that cannot be read.
    f.add(prompt("u2", "no-record", "second"));
    let unknown = |key: &str| f.context(key)["unknown"].as_str().unwrap_or("").to_owned();
    assert!(unknown("u2.0").contains("not in the transcript"));

    let boundary = json!({"uuid":"b", "parentUuid":null, "type":"system",
        "subtype":"compact_boundary", "content":"Conversation compacted"});
    f.add(boundary);
    // The summary of something else.
    f.add(
        json!({"uuid":"s", "parentUuid":"a1", "type":"user", "isCompactSummary":true,
               "message":{"role":"user", "content":"what was"}}),
    );
    f.add(prompt("u3", "b", "third"));
    f.add(said("a3", "u3", "m3", text("so")));
    assert!(unknown("b.0").contains("its summary"));
    assert!(unknown("a3.0").contains("not in the transcript"));
}

#[test]
fn each_compaction_counts_what_it_took_itself() {
    let f = Fixture::new("claude");
    long(&f);
    let boundary = |id: &str, kept: &str| {
        json!({"uuid":id, "parentUuid":null, "type":"system", "subtype":"compact_boundary",
               "content":"Conversation compacted",
               "compactMetadata":{"preservedMessages":{"uuids":[kept]}}})
    };
    f.add(boundary("b2", "a5"));
    f.add(boundary("b3", "gone"));
    f.add(
        json!({"uuid":"s3", "parentUuid":"b3", "type":"user", "isCompactSummary":true,
               "message":{"role":"user", "content":"more of it"}}),
    );
    let unknown = |key: &str| f.context(key)["unknown"].as_str().unwrap_or("").to_owned();
    // The summary after it is that of the next one, which names a message that is not there.
    assert!(unknown("b2.0").contains("its summary"));
    assert!(unknown("s3.0").contains("not in the transcript"));

    let f = Fixture::new("claude");
    long(&f);
    f.add(boundary("b2", "a5"));
    f.add(
        json!({"uuid":"s2", "parentUuid":"b2", "type":"user", "isCompactSummary":true,
               "message":{"role":"user", "content":"more of it"}}),
    );
    let context = f.context("s2.0");
    assert_eq!(keys(&context), ["a5.0", "s2.0"]);
    // Of a4, s, u3 and a5 it kept the last.
    assert_eq!(context["compacted"]["entries"], 3);

    // Of a response with two calls it kept only the second and its result.
    f.add(
        json!({"uuid":"b3", "parentUuid":null, "type":"system", "subtype":"compact_boundary",
               "compactMetadata":{"preservedMessages":{"uuids":["a2", "r2"]}}}),
    );
    f.add(
        json!({"uuid":"s3", "parentUuid":"b3", "type":"user", "isCompactSummary":true,
               "message":{"role":"user", "content":"still more"}}),
    );
    let unknown = f.context("s3.0")["unknown"].clone();
    assert!(unknown.as_str().unwrap().contains("only a part"));
}

#[test]
fn counts_that_the_records_do_not_have_are_left_out() {
    let f = Fixture::new("claude");
    f.add(owner("u1", "first"));
    let long = format!("/{}", "x".repeat(600));
    f.add(attach("f", "u1", json!({"type":"file", "filename":long})));
    let mut said = said("a1", "f", "m1", json!({"type":"text", "text":"yes"}));
    said["message"]["usage"] = json!({"input_tokens":5});
    f.add(said);
    let context = f.context("a1.0");
    assert_eq!(context["tokens"], Value::Null);
    assert_eq!(context["attached"]["items"][0]["path"], long);
    let most = json!({"input_tokens":u64::MAX, "cache_read_input_tokens":1, "output_tokens":1});
    assert_eq!(super::context::usage(&most), None);
}

#[test]
fn a_worker_and_another_harness_have_a_context_but_no_fork() {
    let f = Fixture::new("claude");
    long(&f);
    let dir = f.file.with_extension("").join("subagents");
    fs::create_dir_all(&dir).unwrap();
    let mut task = owner("w1", "look around");
    task["isSidechain"] = json!(true);
    fs::write(dir.join("agent-w.jsonl"), format!("{task}\n")).unwrap();
    let page = f.get(json!({"agent":"w"}));
    let context = f.get(json!({"agent":"w", "context":1, "revision":page["revision"]}));
    assert_eq!(keys(&context), ["w1.0"]);
    let reason = context["fork"]["reason"].as_str().unwrap();
    assert!(reason.contains("no session of its own"), "{reason}");

    let f = Fixture::new("omp");
    for (id, parent, text) in [("e1", Value::Null, "one"), ("e2", json!("e1"), "two")] {
        f.add(
            json!({"type":"message", "id":id, "parentId":parent, "message":{
            "role":"assistant", "content":[{"type":"text", "text":text}],
            "usage":{"input":10, "cacheRead":5, "output":2}}}),
        );
    }
    f.add(
        json!({"type":"compaction", "id":"c", "parentId":"e2", "summary":"so far",
                 "firstKeptEntryId":"e2", "tokensBefore":70}),
    );
    let context = f.context("c.0");
    assert_eq!(keys(&context), ["e2.0", "c.0"]);
    assert_eq!(context["compacted"]["entries"], 1);
    assert_eq!(context["compacted"]["tokensBefore"], 70);
    assert!(
        context["fork"]["reason"]
            .as_str()
            .unwrap()
            .contains("of its kind")
    );
    assert_eq!(f.context("e2.0")["tokens"]["input"], 15);
    // The next one keeps from before the first one, whose summary it replaces.
    f.add(
        json!({"type":"message", "id":"e3", "parentId":"c", "message":{
        "role":"user", "content":[{"type":"text", "text":"three"}]}}),
    );
    f.add(
        json!({"type":"compaction", "id":"c2", "parentId":"e3", "summary":"all of it",
                 "firstKeptEntryId":"e2", "tokensBefore":90}),
    );
    let context = f.context("c2.0");
    assert_eq!(keys(&context), ["e2.0", "e3.0", "c2.0"]);
    assert_eq!(context["compacted"]["entries"], 1);
}

#[test]
fn a_draft_is_what_the_owner_typed() {
    let f = Fixture::new("claude");
    f.add(owner("u1", "<command-message>x</command-message>\n<command-name>/plan</command-name>\n<command-args>the garden</command-args>"));
    let mut parts = prompt("u2", "u1", "");
    parts["message"]["content"] = json!([
        {"type":"text", "text":"look:\n here"}, {"type":"image", "source":{}},
        {"type":"text", "text":"and there"}]);
    f.add(parts);
    f.add(prompt("u3", "u2", &"é".repeat(FORK_TEXT_MAX)));
    assert_eq!(f.context("u1.0")["draft"]["text"], "/plan the garden");
    assert_eq!(
        f.context("u2.0")["draft"],
        json!({"text":"look:\n here\n\nand there", "cut":false, "files":1})
    );
    let long = &f.context("u3.0")["draft"];
    assert_eq!(long["cut"], true);
    assert_eq!(long["text"].as_str().unwrap().len(), FORK_TEXT_MAX);
}

#[test]
fn a_session_takes_the_title_in_its_transcript() {
    let title = |harness: &str, rows: &[Value]| {
        let f = Fixture::new(harness);
        fs::write(&f.file, "").unwrap();
        for row in rows {
            f.add(row.clone());
        }
        let before = f.registry.get(&f.id).unwrap().title;
        assert!(!f.reader.name(&f.registry, &f.id));
        let after = f.registry.get(&f.id).unwrap().title;
        (after != before).then_some(after)
    };
    let ai = json!({"type":"ai-title","aiTitle":"Guessed","sessionId":"test"});
    let own = json!({"type":"custom-title","customTitle":"Renamed","sessionId":"test"});
    let agent = json!({"type":"agent-name","agentName":"Scout","sessionId":"test"});
    let quoted = owner(
        "q",
        "\"type\":\"custom-title\",\"customTitle\":\"Not this\"",
    );
    assert_eq!(title("claude", std::slice::from_ref(&quoted)), None);
    let of = |rows: &[&Value]| {
        let rows: Vec<_> = rows.iter().map(|r| (*r).clone()).collect();
        title("claude", &rows).unwrap()
    };
    assert_eq!(of(&[&ai, &quoted]), "Guessed");
    assert_eq!(of(&[&agent, &ai]), "Scout");
    assert_eq!(of(&[&own, &agent, &ai]), "Renamed");
    let omp = |title: &str| json!({"type":"title","v":1,"title":title,"updatedAt":"x","pad":"   "});
    assert_eq!(
        title("omp", &[omp("Fix the build")]).as_deref(),
        Some("Fix the build")
    );
    assert_eq!(title("omp", &[omp("")]), None);
}

/// The rows of a page that have a summary, by it.
fn row<'a>(page: &'a Value, summary: &str) -> &'a Value {
    let mut nodes = page["nodes"].as_array().unwrap().iter();
    nodes
        .find(|n| n["summary"] == summary)
        .unwrap_or_else(|| panic!("no {summary}: {page}"))
}

impl Fixture {
    fn entry(&self, id: &Value) -> Value {
        let revision = self.get(json!({}))["revision"].clone();
        self.get(json!({"entry":id, "revision":revision}))
    }

    /// A call of Claude Code's and its result, with what the record says beside it.
    fn used(&self, id: &str, tool: Value, content: &str, failed: bool, told: Value) {
        let mut tool = tool;
        tool["type"] = json!("tool_use");
        tool["id"] = json!(id);
        self.add(
            json!({"parentUuid":"q", "timestamp":"2026-03-19T13:14:12.000Z",
            "message":{"role":"assistant", "content":[tool]}}),
        );
        self.add(
            json!({"parentUuid":"q", "timestamp":"2026-03-19T13:14:13.000Z",
            "toolUseResult":told, "message":{"role":"user", "content":[
                {"type":"tool_result", "tool_use_id":id, "content":content, "is_error":failed}]}}),
        );
    }

    /// The same for omp.
    fn omp(&self, id: &str, name: &str, arguments: Value, content: &str, details: Value) {
        self.add(
            json!({"type":"message", "message":{"role":"assistant", "content":[
            {"type":"toolCall", "id":id, "name":name, "arguments":arguments}]}}),
        );
        let failed = details["exitCode"].is_u64() || content == "[aborted]";
        self.add(
            json!({"type":"message", "message":{"role":"toolResult", "toolCallId":id,
            "content":[{"type":"text", "text":content}], "details":details, "isError":failed}}),
        );
    }
}

fn garden(id: &str, text: &str) -> Value {
    json!({"uuid":id, "parentUuid":null, "type":"user", "cwd":"/garden",
           "timestamp":"2026-03-19T13:14:10.000Z", "message":{"role":"user", "content":text}})
}

#[test]
fn a_call_has_a_plain_name_and_paths_from_the_session() {
    let f = Fixture::new("claude");
    f.add(garden("q", "go"));
    let bash = |command: &str| json!({"name":"Bash", "input":{"command":command}});
    let none = Value::Null;
    f.used(
        "1",
        bash("bash -lc 'cd /garden/beds && cat a.sh'"),
        "x",
        false,
        none.clone(),
    );
    f.used(
        "2",
        bash("cd /garden && ./water.sh /garden/beds/a"),
        "",
        false,
        none.clone(),
    );
    f.used(
        "3",
        json!({"name":"mcp__shed__find_tools", "input":{"count":2}}),
        "",
        false,
        none.clone(),
    );
    f.used(
        "4",
        json!({"name":"Read", "input":{"file_path":"/garden/beds/a.sh"}}),
        "",
        false,
        none.clone(),
    );
    f.used(
        "5",
        json!({"name":"Grep", "input":{"pattern":"rose", "path":"/garden"}}),
        "",
        false,
        none,
    );
    let page = f.get(json!({}));
    let first = row(&page, "cat a.sh");
    assert_eq!(
        (&first["does"], &first["files"]),
        (&json!("read"), &Value::Null)
    );
    row(&page, "./water.sh beds/a");
    assert_eq!(row(&page, "count: 2")["label"], "find_tools");
    assert_eq!(row(&page, "beds/a.sh")["files"], json!(["beds/a.sh"]));
    row(&page, "rose");
    let entry = f.entry(&first["id"]);
    assert_eq!(
        (&entry["command"], &entry["directory"]),
        (&json!("cat a.sh"), &json!("beds"))
    );

    let f = Fixture::new("omp");
    f.add(json!({"type":"session", "id":"s", "cwd":"/garden"}));
    f.omp(
        "1",
        "read",
        json!({"path":"/garden/beds/a.sh:5-9"}),
        "x",
        json!({}),
    );
    f.omp(
        "2",
        "read",
        json!({"path":"b.sh", "i":"See the other"}),
        "x",
        json!({}),
    );
    let page = f.get(json!({}));
    assert_eq!(page["nodes"][0]["files"], json!(["beds/a.sh"]));
    // What a call is for stands before what it does it with.
    assert_eq!(row(&page, "See the other")["files"], json!(["b.sh"]));
    let entry = f.entry(&json!(1));
    assert_eq!(
        (&entry["path"], &entry["from"], &entry["to"]),
        (&json!("beds/a.sh"), &json!(5), &json!(9))
    );
}

#[test]
fn an_interruption_is_one_note_and_no_failure() {
    let f = Fixture::new("claude");
    f.add(garden("q", "wait"));
    let refused = "The user doesn't want to proceed with this tool use. The tool use was rejected.";
    let sleep = json!({"name":"Bash", "input":{"command":"sleep 60"}});
    f.used(
        "1",
        sleep.clone(),
        refused,
        true,
        json!("User rejected tool use"),
    );
    f.add(
        json!({"uuid":"i", "parentUuid":"q", "timestamp":"2026-03-19T13:14:14.000Z",
        "message":{"role":"user", "content":[
            {"type":"text", "text":"[Request interrupted by user for tool use]"}]}}),
    );
    let claude = f.get(json!({}));
    f.used(
        "2",
        sleep,
        &format!("{refused} To tell you how to proceed, the user said:\nnot now"),
        true,
        json!("Error"),
    );
    let page = f.get(json!({}));
    assert_eq!(
        f.entry(&page["nodes"][4]["id"])["output"]["text"],
        "not now"
    );

    let f = Fixture::new("omp");
    f.add(json!({"type":"message", "message":{"role":"user", "content":"wait"}}));
    f.omp(
        "1",
        "bash",
        json!({"command":"sleep 60"}),
        "[aborted]",
        json!({}),
    );
    f.add(
        json!({"type":"message", "timestamp":"2026-03-19T13:14:14.000Z", "message":{
        "role":"assistant", "content":[{"type":"text", "text":""}], "stopReason":"aborted",
        "errorMessage":"Interrupted by user"}}),
    );
    let omp = f.get(json!({}));

    for page in [claude, omp] {
        assert_eq!(page["total"], 4, "{page}");
        let nodes = &page["nodes"];
        assert_eq!(nodes[1]["state"], "stopped");
        assert_eq!(
            (&nodes[2]["error"], &nodes[2]["summary"]),
            (&json!(false), &json!("Stopped"))
        );
        assert_eq!(
            (&nodes[0]["errors"], &nodes[0]["did"]["failed"]),
            (&json!(0), &json!(0))
        );
        assert_eq!(nodes[0]["did"]["ended"], 1_773_926_054_000_u64);
        let note = &nodes[3];
        assert_eq!(
            (&note["kind"], &note["note"], &note["summary"]),
            (
                &json!("note"),
                &json!("interruption"),
                &json!("Interrupted")
            )
        );
    }
}

#[test]
fn notes_say_which_they_are() {
    let f = Fixture::new("claude");
    f.add(garden("q", "<bash-input>ls</bash-input>"));
    let mut printed = garden("o", "<bash-stdout>\u{1b}[1ma.sh\u{1b}[0m</bash-stdout>");
    printed["parentUuid"] = json!("q");
    f.add(printed);
    let page = f.get(json!({}));
    assert_eq!(
        (&page["nodes"][0]["kind"], &page["nodes"][0]["summary"]),
        (&json!("turn"), &json!("! ls"))
    );
    assert_eq!(
        (&page["nodes"][1]["note"], &page["nodes"][1]["summary"]),
        (&json!("command"), &json!("a.sh"))
    );
    assert!(page["nodes"][0]["did"]["ended"].is_u64());
    for text in [
        "<system-reminder>\n<tools-used>Read</tools-used>\n</system-reminder>",
        "<local-command-caveat>Not a request.</local-command-caveat>",
        "Use <b>this</b>",
    ] {
        f.add(json!({"parentUuid":"q", "isMeta":true, "message":{"role":"user", "content":text}}));
    }
    let page = f.get(json!({}));
    for (i, says) in [
        "System reminder: Tools used: Read",
        "Local command caveat: Not a request.",
        "Use <b>this</b>",
    ]
    .iter()
    .enumerate()
    {
        let n = &page["nodes"][i + 2];
        assert_eq!(
            (&n["note"], &n["summary"]),
            (&json!("context"), &json!(says))
        );
    }

    let f = Fixture::new("omp");
    f.add(
        json!({"type":"compaction", "id":"c", "summary":"so far\n\n<files>\na.sh (Read)\n</files>",
        "tokensBefore":900, "tokensAfter":90}),
    );
    let page = f.get(json!({}));
    let note = &page["nodes"][0];
    assert_eq!(
        (&note["note"], &note["tokens"]),
        (&json!("compaction"), &json!([900, 90]))
    );
    assert_eq!(f.entry(&json!(1)), json!({"text":"so far"}));
}

#[test]
fn a_prompt_says_what_came_of_it() {
    let f = Fixture::new("claude");
    f.add(garden("q", "water it"));
    let edit = |path: &str| json!({"name":"Edit", "input":{"file_path":path, "old_string":"a\nb", "new_string":"a\nc\nd"}});
    f.used("1", edit("/garden/a"), "ok", false, Value::Null);
    f.used("2", edit("/garden/a"), "ok", false, Value::Null);
    f.used("3", edit("/garden/b"), "no such text", true, json!("Error"));
    f.used(
        "4",
        json!({"name":"Agent", "input":{"prompt":"look"}}),
        "seen",
        false,
        Value::Null,
    );
    let said = |text: &str, reason: &str, at: u8| {
        json!({"uuid":format!("s{at}"), "parentUuid":"q",
        "timestamp":format!("2026-03-19T13:14:{at}.000Z"),
        "message":{"role":"assistant", "content":[{"type":"text", "text":text}], "stop_reason":reason}})
    };
    f.add(said("on it", "tool_use", 20));
    let before = f.get(json!({}));
    let did = &before["nodes"][0]["did"];
    assert_eq!(
        (&did["ended"], &did["answer"]["text"]),
        (&Value::Null, &json!("on it"))
    );
    assert_eq!(before["nodes"][1]["lines"], json!([2, 1]));
    // What was not changed has no lines.
    assert_eq!(before["nodes"][5]["lines"], Value::Null);
    f.used(
        "5",
        json!({"name":"Bash", "input":{"command":"make"}}),
        "Exit code 2\nno",
        true,
        Value::Null,
    );
    let between = f.get(json!({"since":before["revision"]}));
    assert_eq!(between["ancestors"][0]["did"]["answer"], Value::Null);
    f.add(said(&"done ".repeat(80), "end_turn", 30));
    let page = f.get(json!({"since":between["revision"]}));
    let did = &page["ancestors"][0]["did"];
    let counts = [
        "calls", "runs", "reads", "edits", "helpers", "others", "files", "failed",
    ]
    .map(|k| did[k].as_u64().unwrap());
    assert_eq!(counts, [5, 1, 0, 3, 1, 0, 1, 2]);
    assert_eq!(did["ended"], 1_773_926_070_000_u64);
    assert_eq!(did["answer"]["id"], page["nodes"][0]["id"]);
    assert!(did["answer"]["text"].as_str().unwrap().len() <= 300);
    // The size of a call is that with its result.
    assert_eq!(f.get(json!({}))["nodes"][10]["size"], 4 + 14);

    // A record without a row can end it, and so can the next prompt: both are told.
    f.add(garden("r", "and now?"));
    f.add(
        json!({"uuid":"t", "parentUuid":"r", "timestamp":"2026-03-19T13:14:12.000Z",
        "message":{"role":"assistant", "content":[{"type":"text", "text":"well"}]}}),
    );
    let open = f.get(json!({}));
    let ended = |page: &Value, list: &str, key: &str| {
        let mut rows = page[list].as_array().unwrap().iter();
        rows.find(|n| n["key"] == key)
            .map(|n| n["did"]["ended"].clone())
    };
    assert_eq!(ended(&open, "nodes", "r.0"), Some(Value::Null));
    f.add(
        json!({"uuid":"d", "parentUuid":"t", "type":"system", "subtype":"turn_duration",
        "timestamp":"2026-03-19T13:14:13.000Z"}),
    );
    let delta = f.get(json!({"since":open["revision"]}));
    assert_eq!(
        ended(&delta, "ancestors", "r.0"),
        Some(json!(1_773_926_053_000_u64))
    );
    f.add(
        json!({"uuid":"u", "parentUuid":"d", "timestamp":"2026-03-19T13:14:14.000Z",
        "message":{"role":"assistant", "content":[{"type":"text", "text":"more"}]}}),
    );
    let open = f.get(json!({}));
    f.add(garden("v", "leave it"));
    let delta = f.get(json!({"since":open["revision"]}));
    assert_eq!(
        ended(&delta, "ancestors", "r.0"),
        Some(json!(1_773_926_054_000_u64))
    );
    // Going back leaves the counts of what was left as they are.
    assert_eq!(
        ended(&f.get(json!({})), "nodes", "q.0"),
        Some(json!(1_773_926_070_000_u64))
    );
}

#[test]
fn a_helper_says_what_came_of_its_task_when_it_is_open() {
    let f = Fixture::new("claude");
    f.add(garden("q", "go"));
    f.used("t", json!({"name":"Agent", "input":{"prompt":"Look", "subagent_type":"Explore", "description":"Look around"}}),
        "Async agent launched successfully.", false, json!({"agentId":"one", "status":"async_launched"}));
    worker(
        &f,
        "",
        "one",
        json!({"toolUseId":"t"}),
        &[
            json!({"uuid":"a", "parentUuid":null, "isSidechain":true, "type":"user",
               "message":{"role":"user", "content":"Look"}}),
            json!({"uuid":"b", "parentUuid":"a", "isSidechain":true, "type":"assistant",
               "message":{"role":"assistant", "content":[{"type":"text", "text":"Nothing there"}], "stop_reason":"end_turn"}}),
        ],
    );
    let page = f.get(json!({}));
    assert_eq!(page["agent"]["did"], Value::Null);
    let open = f.get(json!({"agent":"one"}));
    assert_eq!(open["agent"]["did"]["answer"]["text"], "Nothing there");
    // Its row, its call and the result of that are one entry.
    let entry = f.entry(&json!(2));
    assert_eq!(
        (&entry["task"], &entry["type"]),
        (&json!("Look"), &json!("Explore"))
    );
    assert_eq!(entry["workers"][0]["agent"], "one");
    assert_eq!(entry["output"], Value::Null);
    assert_eq!(f.entry(&json!(3)), entry);
    assert_eq!(f.entry(&crew(&page)[0]["id"]), entry);
}

#[test]
fn an_entry_has_the_same_fields_in_every_harness() {
    let f = Fixture::new("claude");
    f.add(garden(
        "q",
        "<command-name>/water</command-name>\n<command-args>now</command-args>",
    ));
    let of = |name: &str, input: Value| json!({"name":name, "input":input});
    f.used("1", of("Read", json!({"file_path":"/garden/a"})), "1\tone\n2\ttwo", false,
        json!({"type":"text", "file":{"filePath":"/garden/a", "content":"one\ntwo\n", "startLine":1}}));
    f.used(
        "2",
        of("Bash", json!({"command":"make", "description":"Build"})),
        "Exit code 2\nno rule",
        true,
        json!("Error"),
    );
    f.used("3", of("Edit", json!({"file_path":"/garden/a", "old_string":"two", "new_string":"three"})), "updated", false,
        json!({"filePath":"/garden/a", "structuredPatch":[{"oldStart":1, "lines":[" one", "-two", "+three"]},
            {"oldStart":9, "lines":["-x", "\\ No newline at end of file"]}]}));
    f.used(
        "4",
        of(
            "Write",
            json!({"file_path":"/garden/b", "content":"x\ny\n"}),
        ),
        "created",
        false,
        json!({"type":"create", "filePath":"/garden/b", "content":"x\ny\n", "structuredPatch":[]}),
    );
    f.used(
        "5",
        of("Grep", json!({"pattern":"rose", "path":"/garden/beds"})),
        "a",
        false,
        Value::Null,
    );
    f.used(
        "6",
        of("mcp__shed__open", json!({"door":"left", "wide":true})),
        "",
        false,
        Value::Null,
    );
    f.used(
        "7",
        of("SendMessage", json!({"to":"one", "message":"stop"})),
        "sent",
        false,
        Value::Null,
    );
    f.used(
        "8",
        of("WebFetch", json!({"url":"https://example.org"})),
        "page",
        false,
        Value::Null,
    );
    assert_eq!(f.entry(&json!(1)), json!({"text":"/water now"}));
    let claude: Vec<Value> = (1..=8).map(|n| f.entry(&json!(n * 2))).collect();

    let g = Fixture::new("omp");
    g.add(json!({"type":"session", "id":"s", "cwd":"/garden"}));
    g.omp(
        "1",
        "read",
        json!({"path":"a"}),
        "1|one\n2|two",
        json!({"displayContent":{"text":"one\ntwo", "startLine":1}}),
    );
    g.omp(
        "2",
        "bash",
        json!({"command":"make", "i":"Build"}),
        "no rule\n\n\n[exit code 2]",
        json!({"exitCode":2}),
    );
    g.omp(
        "3",
        "edit",
        json!({"input":"@@:open a\n@@:find\ntwo\n@@:rep\nthree"}),
        "updated",
        json!({"path":"/garden/a", "op":"update", "diff":" 1|one\n-2|two\n+2|three\n …\n-10|x"}),
    );
    g.omp(
        "4",
        "write",
        json!({"path":"b", "content":"x\ny\n"}),
        "created",
        json!({}),
    );
    g.omp(
        "5",
        "grep",
        json!({"pattern":"rose", "path":"/garden/beds"}),
        "a",
        json!({}),
    );
    g.omp(
        "6",
        "mcp__open",
        json!({"door":"left", "wide":true}),
        "",
        json!({}),
    );
    g.omp(
        "7",
        "write",
        json!({"path":"agent://one", "content":"stop"}),
        "sent",
        json!({}),
    );
    g.omp(
        "8",
        "read",
        json!({"path":"https://example.org"}),
        "page",
        json!({}),
    );
    let omp: Vec<Value> = (1..=8).map(|n| g.entry(&json!(n * 2 - 1))).collect();
    for (mut a, mut b) in claude.iter().cloned().zip(omp) {
        a.as_object_mut().unwrap().remove("tool");
        b.as_object_mut().unwrap().remove("tool");
        assert_eq!(a, b);
    }
    assert_eq!(
        claude[2]["changes"],
        json!([{"path":"a", "how":"changed", "diff":" one\n-two\n+three\n …\n-x"}])
    );
    assert_eq!(
        claude[3]["changes"],
        json!([{"path":"b", "how":"new", "diff":"+x\n+y"}])
    );
    assert_eq!(
        claude[1],
        json!({"does":"run", "tool":"Bash", "purpose":"Build", "command":"make",
               "output":{"text":"no rule", "exit":2}})
    );
    assert_eq!(
        claude[5]["args"],
        json!([["door", "left"], ["wide", "true"]])
    );
}

#[test]
fn what_no_other_field_stands_for_is_in_args() {
    let f = Fixture::new("claude");
    f.add(garden("q", "Water the beds"));
    let calls = [
        (
            json!({"name":"WebFetch", "input":{"url":"https://example.org", "prompt":"Which roses?"}}),
            json!([["prompt", "Which roses?"]]),
        ),
        (
            json!({"name":"Grep", "input":{"pattern":"rose", "path":"/garden", "glob":"*.md", "output_mode":"count", "type":"", "-i":null}}),
            json!([["glob", "*.md"], ["output_mode", "count"]]),
        ),
        (
            json!({"name":"Bash", "input":{"command":"cd /garden/beds && make", "description":"Build", "timeout":5000, "run_in_background":true}}),
            json!([["timeout", "5000"], ["run_in_background", "true"]]),
        ),
        (
            json!({"name":"Bash", "input":{"command":"make", "description":"Build"}}),
            Value::Null,
        ),
        (
            json!({"name":"Read", "input":{"file_path":"/garden/a", "offset":2, "limit":3, "pages":"1-2"}}),
            json!([["pages", "1-2"]]),
        ),
        (
            json!({"name":"Agent", "input":{"description":"Look", "prompt":"Look around", "subagent_type":"Explore", "model":"small"}}),
            json!([["model", "small"]]),
        ),
        (
            json!({"name":"mcp__shed__open", "input":{"command":"left", "description":"Open", "tags":[]}}),
            json!([["command", "left"]]),
        ),
    ];
    for (n, (call, args)) in calls.into_iter().enumerate() {
        f.used(&n.to_string(), call.clone(), "ok", false, Value::Null);
        assert_eq!(f.entry(&json!(n * 2 + 2))["args"], args, "{call}");
    }
    // The result of an edit says what was changed, not how it was asked for.
    f.used("edit", json!({"name":"Edit", "input":{"file_path":"/garden/a", "old_string":"x", "new_string":"y", "replace_all":true}}), "updated", false,
        json!({"filePath":"/garden/a", "structuredPatch":[{"lines":["-x", "+y"]}]}));
    assert_eq!(
        f.entry(&json!(16))["args"],
        json!([["replace_all", "true"]])
    );

    let g = Fixture::new("omp");
    g.add(json!({"type":"session", "id":"s", "cwd":"/garden"}));
    let calls = [
        (
            "bash",
            json!({"command":"make", "i":"Build", "cwd":"/garden/beds", "timeout":60, "async":null}),
            json!([["timeout", "60"]]),
        ),
        (
            "grep",
            json!({"pattern":"rose", "path":"beds", "gitignore":false}),
            json!([["gitignore", "false"]]),
        ),
        ("read", json!({"path":"a:2-3"}), Value::Null),
        (
            "write",
            json!({"path":"agent://one", "content":"stop"}),
            Value::Null,
        ),
        (
            "task",
            json!({"context":"The garden", "tasks":[{"task":"Look", "agent":"scout"}], "schema":{}}),
            Value::Null,
        ),
        (
            "edit",
            json!({"input":"[a#1F2E]", "i":"Prune"}),
            json!([["input", "[a#1F2E]"]]),
        ),
    ];
    for (n, (name, input, args)) in calls.into_iter().enumerate() {
        g.omp(&n.to_string(), name, input.clone(), "ok", json!({}));
        assert_eq!(g.entry(&json!(n * 2 + 1))["args"], args, "{name} {input}");
    }
}

#[test]
fn a_moved_file_and_a_patch_of_several_are_told_apart() {
    let f = Fixture::new("omp");
    f.add(json!({"type":"session", "id":"s", "cwd":"/garden"}));
    f.omp(
        "1",
        "edit",
        json!({"input":"[a#1F2E]\n[b#3C4D]"}),
        "ok",
        json!({"diff":"", "perFileResults":[
        {"path":"/garden/a", "op":"update", "move":"/garden/c", "diff":"-1|x"},
        {"path":"/garden/b", "op":"delete", "diff":"-1|y"},
        {"path":"/garden/d", "isError":true, "diff":""}]}),
    );
    let page = f.get(json!({}));
    assert_eq!(
        (&page["nodes"][0]["files"], &page["nodes"][0]["lines"]),
        (&json!(["c", "b"]), &json!([0, 2]))
    );
    assert_eq!(
        f.entry(&json!(1))["changes"],
        json!([{"path":"c", "how":"moved", "was":"a", "diff":"-x"},
               {"path":"b", "how":"deleted", "diff":"-y"}])
    );
}

#[test]
fn a_long_text_of_an_entry_comes_in_parts() {
    let f = Fixture::new("claude");
    f.add(garden("q", "go"));
    let long = "漢".repeat(30_000);
    f.used(
        "1",
        json!({"name":"Bash", "input":{"command":"x"}}),
        &long,
        false,
        Value::Null,
    );
    let page = f.get(json!({}));
    let entry = f.entry(&json!(2));
    let mut text = entry["output"]["text"].as_str().unwrap().to_owned();
    assert!(text.len() <= 64 << 10);
    let ask = |field: &str, offset: &Value| json!({"entry":2, "revision":page["revision"], "field":field, "offset":offset});
    let rest = f.get(ask("output", &entry["output"]["next"]));
    text.push_str(rest["text"].as_str().unwrap());
    assert_eq!((text, &rest["next"]), (long, &Value::Null));
    for (field, offset) in [("output", 1), ("task", 0), ("changes.0", 0)] {
        let q = serde_json::from_value(ask(field, &json!(offset))).unwrap();
        assert!(
            f.reader
                .query(&f.registry, "here", &f.session(), &q)
                .is_err()
        );
    }
}

#[test]
fn thinking_has_a_row_only_where_its_words_are_saved() {
    let f = Fixture::new("claude");
    f.add(garden("q", "go"));
    assert_eq!(f.get(json!({}))["agent"]["lacks"], json!([]));
    let thought =
        |words: &str| json!([{"type":"thinking", "thinking":words}, {"type":"text", "text":"Yes"}]);
    f.add(json!({"parentUuid":"q", "message":{"role":"assistant", "content":thought("")}}));
    let page = f.get(json!({}));
    assert_eq!(page["total"], 2);
    assert_eq!(
        page["agent"]["lacks"],
        json!([{"what":"thinking", "why":"Its thinking is not saved in readable words."}])
    );
    // The number of a block counts the silent one too.
    assert_eq!(
        page["nodes"][1]["key"]
            .as_str()
            .unwrap()
            .rsplit_once('.')
            .unwrap()
            .1,
        "1"
    );
    assert_eq!(f.entry(&json!(2)), json!({"text":"Yes"}));
    f.add(json!({"parentUuid":"q", "message":{"role":"assistant", "content":thought("Water first.")}}));
    let page = f.get(json!({}));
    assert_eq!(
        (&page["nodes"][2]["kind"], &page["nodes"][2]["summary"]),
        (&json!("thought"), &json!("Water first."))
    );
    assert_eq!(page["nodes"][3]["step"], 3);
    assert_eq!(page["agent"]["lacks"], json!([]));
}

#[test]
fn rows_come_by_their_ids_and_the_agent_says_what_can_be_done() {
    let f = Fixture::new("claude");
    f.add(garden("q", "go"));
    f.used(
        "1",
        json!({"name":"Bash", "input":{"command":"x"}}),
        "y",
        false,
        Value::Null,
    );
    let page = f.get(json!({"ids":"3,1"}));
    let ids = |list: &str| -> Vec<u64> {
        let rows = page[list].as_array().unwrap().iter();
        rows.map(|n| n["id"].as_u64().unwrap()).collect()
    };
    assert_eq!((ids("nodes"), ids("ancestors")), (vec![1, 3], vec![2]));
    let many = ["1"; 3].join(",") + ",9";
    for bad in ["", "x", &many] {
        let q = serde_json::from_value(json!({"ids":bad})).unwrap();
        assert!(
            f.reader
                .query(&f.registry, "here", &f.session(), &q)
                .is_err()
        );
    }
    assert_eq!(page["agent"]["harness"], "claude");
    assert_eq!(
        page["agent"]["can"],
        json!({"message":true, "fork":true, "raw":true, "live":true})
    );
    fs::remove_file(&f.file).unwrap();
    let away = f.get(json!({}))["agent"]["can"].clone();
    for what in ["fork", "raw", "live"] {
        assert_eq!(away[what], "its history is not available here");
    }
    let omp = Fixture::new("omp").get(json!({}))["agent"]["can"].clone();
    assert_eq!(
        omp["fork"],
        "sessions of its kind cannot be forked at an entry"
    );
}

#[test]
fn odd_numbers_and_large_edits_do_no_harm() {
    let f = Fixture::new("claude");
    f.add(garden("q", "go"));
    let read = |from: u64, count: u64| json!({"name":"Read", "input":{"file_path":"/garden/a", "offset":from, "limit":count}});
    let file = |from: u64| json!({"file":{"content":"x\ny", "startLine":from}});
    f.used("1", read(u64::MAX, 1), "x", false, file(u64::MAX));
    f.used("2", read(1, 100), "x", false, file(1));
    let lines = |side: char| -> String { (0..2_000).map(|n| format!("{side}{n}\n")).collect() };
    let edit = json!({"old_string":lines('a'), "new_string":lines('b')});
    let edits = |n: usize| json!({"name":"MultiEdit", "input":{"file_path":"/garden/a", "edits":vec![edit.clone(); n]}});
    f.used("3", edits(1), "ok", false, Value::Null);
    f.used("4", edits(2), "ok", false, Value::Null);
    let page = f.get(json!({}));
    let nodes = &page["nodes"];
    assert_eq!(f.entry(&nodes[1]["id"])["from"], u64::MAX);
    // What came counts for more than what was asked for.
    assert_eq!(f.entry(&nodes[3]["id"])["to"], 2);
    assert_eq!(nodes[5]["lines"], json!([2_000, 2_000]));
    // Nobody counted these.
    assert_eq!(nodes[7]["lines"], Value::Null);
    let f = Fixture::new("omp");
    let path = format!("a:{}+1", u64::MAX);
    f.omp("1", "read", json!({"path":path}), "x", json!({}));
    assert_eq!(f.get(json!({}))["nodes"][0]["files"], json!(["a"]));
}

#[test]
fn a_late_result_does_not_start_an_interrupted_prompt_again() {
    let f = Fixture::new("claude");
    f.add(garden("q", "go"));
    let make = json!({"name":"Bash", "input":{"command":"make"}});
    let failed = "Exit code 1\nthe test was\n[aborted]";
    f.used("1", make.clone(), failed, true, Value::Null);
    assert_eq!(f.get(json!({}))["nodes"][1]["state"], "failed");
    f.add(json!({"uuid":"i", "parentUuid":"q", "timestamp":"2026-03-19T13:14:12.500Z",
        "message":{"role":"user", "content":[{"type":"text", "text":"[Request interrupted by user for tool use]"}]}}));
    let refused = "The user doesn't want to proceed with this tool use.";
    f.add(json!({"parentUuid":"q", "timestamp":"2026-03-19T13:14:13.000Z", "message":{"role":"user", "content":[
        {"type":"tool_result", "tool_use_id":"1", "content":refused, "is_error":true}]}}));
    let page = f.get(json!({}));
    assert!(page["nodes"][0]["did"]["ended"].is_u64(), "{page}");
    let stopped = || record::interrupted(&fs::read(&f.file).unwrap());
    assert_eq!(stopped(), crate::util::from_utc("2026-03-19T13:14:12.500Z"));
    f.add(garden("r", "go on"));
    assert_eq!(stopped(), None);
}

#[test]
fn a_helper_that_was_cut_off_stays_with_its_call_when_all_is_read_at_once() {
    let f = Fixture::new("claude");
    f.add(garden("q", "go"));
    let meta = json!({"toolUseId":"t"});
    worker(&f, "", "mine", meta, &[owner("w", "Look")]);
    let call = json!({"name":"Agent", "input":{"prompt":"Look"}});
    f.used(
        "t",
        call,
        "[Request interrupted by user]",
        true,
        Value::Null,
    );
    assert_eq!(crew(&f.get(json!({}))).len(), 1);
}

#[test]
fn another_session_of_omp_is_no_helper() {
    let f = Fixture::new("omp");
    let dir = f.file.with_extension("");
    fs::create_dir_all(&dir).unwrap();
    let other = "2026-03-19T13-14-12-124Z_other";
    let row = json!({"type":"message", "message":{"role":"user", "content":"Look"}});
    for id in [other, "Readme"] {
        fs::write(dir.join(format!("{id}.jsonl")), format!("{row}\n")).unwrap();
    }
    let read = |id: &str| f.get(json!({"agent":id}))["total"].clone();
    assert_eq!((read("Readme"), read(other)), (json!(1), json!(0)));
}

#[test]
fn a_gap_after_a_compaction_is_not_part_of_it() {
    let f = Fixture::new("claude");
    f.add(garden("q", "go"));
    f.add(json!({"uuid":"b", "parentUuid":null, "logicalParentUuid":"q", "type":"system", "subtype":"compact_boundary",
        "content":"Conversation compacted"}));
    writeln!(
        OpenOptions::new().append(true).open(&f.file).unwrap(),
        "broken"
    )
    .unwrap();
    f.add(json!({"uuid":"a", "parentUuid":"b", "message":{"role":"assistant", "content":[{"type":"text", "text":"On"}]}}));
    let page = f.get(json!({}));
    let kinds: Vec<_> = (page["nodes"].as_array().unwrap().iter())
        .map(|n| n["note"].as_str().or(n["kind"].as_str()).unwrap())
        .collect();
    assert_eq!(kinds, ["turn", "compaction", "gap", "message"]);
}
