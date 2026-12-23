use std::fs::{self, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::PathBuf;
use std::time::Instant;

use serde_json::{Value, json};
use tempfile::TempDir;

use super::*;

struct Fixture {
    _dir: TempDir,
    reader: Reader,
    registry: Registry,
    file: PathBuf,
    id: String,
}

impl Fixture {
    fn new(harness: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let file = home.join(match harness {
            "omp" => ".omp/agent/sessions/-project/2026-03-19T13-14-12-123Z_test.jsonl",
            _ => ".claude/projects/-project/test.jsonl",
        });
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        File::create(&file).unwrap();
        let reader = Reader {
            sources: Sources::new(home),
            cache: Mutex::default(),
        };
        let registry = Registry::load(home, "here", &home.join("proc"), 1);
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

    fn register(&self, harness: &str, host: &str, agent: Option<&str>) {
        let mut payload = json!({"session_id":"test", "transcript_path":self.file,
            "hook_event_name":"UserPromptSubmit", "prompt":"observed only", "kind":"prompt", "text":"observed only"});
        if let Some(id) = agent {
            payload["agent_id"] = json!(id);
        }
        self.registry
            .ingest(host, json!({"harness":harness,"payload":payload}), 1)
            .unwrap();
    }

    fn add(&self, row: Value) {
        writeln!(
            OpenOptions::new().append(true).open(&self.file).unwrap(),
            "{row}"
        )
        .unwrap();
    }

    fn get(&self, query: Value) -> Value {
        let q = serde_json::from_value(query).unwrap();
        let answer = self
            .reader
            .query(&self.registry, "here", &self.id, &q)
            .unwrap_or_else(|e| panic!("tree: {}", e.into_response().status()));
        serde_json::to_value(answer).unwrap()
    }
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
        .query(&f.registry, "here", &f.id, &stale)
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
    assert_eq!(delta["nodes"].as_array().unwrap().len(), 2);
    for node in delta["nodes"].as_array().unwrap() {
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
    f.add(json!({"id":"c","parentId":"b","type":"message","message":{"role":"toolResult","toolCallId":"call","content":[{"type":"text","text":"done"}],"details":{"results":[{"id":"Alpha"},{"id":"Beta"}]}}}));
    f.add(json!({"id":"d","parentId":"a","type":"message","message":{"role":"assistant","content":"different answer"}}));
    let page = f.get(json!({}));
    assert_eq!(page["nodes"][0]["summary"], "review");
    assert_eq!(page["nodes"][5]["branch"], 1);
    let kids = f.get(json!({"children":2}));
    assert_eq!(kids["nodes"][0]["summary"], "done");
    assert_eq!(kids["nodes"][1]["agent"], "Alpha");
    assert_eq!(kids["nodes"][2]["agent"], "Beta");
}

#[test]
fn oversized_and_incomplete_lines_do_not_hide_later_records_or_split_utf8() {
    let f = Fixture::new("claude");
    let long = "漢".repeat(9000);
    fs::write(&f.file, vec![b'x'; 2 << 20]).unwrap();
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
    let error = f
        .reader
        .query(&f.registry, "here", "unknown", &Query::default())
        .err()
        .unwrap();
    assert_eq!(error.into_response().status(), StatusCode::NOT_FOUND);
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
