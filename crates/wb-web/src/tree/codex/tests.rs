//! Made-up records in the form of Codex 0.179.0, and of older ones where these differ.
use std::fs;
use std::path::Path;

use serde_json::{Value, json};

use super::super::entry::of as entry;
use super::super::tests::Fixture;
use super::super::told::told;
use super::super::{Kind, record};

const TOP: &str = "test";

fn line(kind: &str, payload: Value) -> Value {
    json!({"timestamp": "2026-12-26T15:33:13.020Z", "type": kind, "payload": payload})
}

fn meta(more: Value) -> Value {
    let mut p = json!({"id": TOP, "session_id": TOP, "cwd": "/home/me/garden",
                       "history_mode": "paginated", "cli_version": "0.179.0"});
    p.as_object_mut()
        .unwrap()
        .extend(more.as_object().unwrap().clone());
    line("session_meta", p)
}

fn user(text: &str, kind: &str) -> Value {
    line(
        "response_item",
        json!({"type": "message", "role": "user",
        "content": [{"type": "input_text", "text": text}],
        "internal_chat_message_metadata_passthrough": {"content_item_kinds": [kind]}}),
    )
}

fn asks(text: &str) -> Value {
    user(text, "user.text")
}

fn says(text: &str) -> Value {
    line(
        "response_item",
        json!({"type": "message", "role": "assistant",
        "content": [{"type": "output_text", "text": text}]}),
    )
}

fn cell(id: &str, code: &str) -> Value {
    line(
        "response_item",
        json!({"type": "custom_tool_call", "call_id": id, "name": "exec", "input": code}),
    )
}

fn cell_done(id: &str, status: &str, texts: &[&str]) -> Value {
    let head = format!("{status}\nWall time 0.1 seconds\nOutput:\n");
    let mut parts = vec![json!({"type": "input_text", "text": head})];
    parts.extend(
        texts
            .iter()
            .map(|t| json!({"type": "input_text", "text": t})),
    );
    line(
        "response_item",
        json!({"type": "custom_tool_call_output", "call_id": id, "output": parts}),
    )
}

fn function(id: &str, name: &str, input: Value) -> Value {
    line(
        "response_item",
        json!({"type": "function_call", "call_id": id, "name": name,
        "arguments": input.to_string()}),
    )
}

fn output(id: &str, text: &str) -> Value {
    line(
        "response_item",
        json!({"type": "function_call_output", "call_id": id, "output": text}),
    )
}

fn event(payload: Value) -> Value {
    line("event_msg", payload)
}

fn item(item: Value) -> Value {
    event(json!({"type": "item_completed", "thread_id": TOP, "turn_id": "t1", "item": item}))
}

fn ran(id: &str, command: &str, text: &str, exit: i64) -> Value {
    item(
        json!({"type": "CommandExecution", "id": id, "command": ["/bin/bash", "-lc", command],
        "cwd": "file:///home/me/garden", "source": "agent",
        "status": if exit == 0 { "completed" } else { "failed" },
        "aggregated_output": text, "exit_code": exit, "duration": {"secs": 1, "nanos": 500_000_000}}),
    )
}

fn new(records: &[Value]) -> Fixture {
    let f = Fixture::new("codex");
    for record in records {
        f.add(record.clone());
    }
    f
}

/// Each row as its kind, its label, what it says, and its parent; of a call its state too.
fn rows(f: &Fixture) -> Vec<String> {
    let page = f.get(json!({"limit": 256}));
    let text = |v: &Value| v.as_str().unwrap_or("-").to_owned();
    let rows = page["nodes"].as_array().unwrap().iter().map(|n| {
        let mut row = format!(
            "{} {}: {}",
            text(&n["kind"]),
            text(&n["label"]),
            text(&n["summary"])
        );
        if n["kind"] == "tool" {
            row += &format!(" [{} {}]", text(&n["does"]), text(&n["state"]));
        }
        if !n["parent"].is_null() {
            row += &format!(" <{}", n["parent"]);
        }
        row
    });
    rows.collect()
}

#[test]
fn a_session_of_today() {
    let f = new(&[
        meta(json!({})),
        event(json!({"type": "task_started", "turn_id": "t1"})),
        line(
            "response_item",
            json!({"type": "message", "role": "developer",
            "content": [{"type": "input_text", "text": "<skills_instructions>"}]}),
        ),
        user(
            "<environment_context>\n<cwd>/x</cwd></environment_context>",
            "environments.environment_context",
        ),
        asks("Plant the beans"),
        item(
            json!({"type": "UserMessage", "id": "u", "content": [{"type": "text", "text": "Plant the beans"}]}),
        ),
        line(
            "response_item",
            json!({"type": "reasoning", "summary": [{"type": "summary_text", "text": "Where to?"}], "encrypted_content": "x"}),
        ),
        item(
            json!({"type": "Reasoning", "id": "r", "summary_text": ["Where to?"], "raw_content": []}),
        ),
        line(
            "response_item",
            json!({"type": "reasoning", "summary": [], "encrypted_content": "x"}),
        ),
        item(
            json!({"type": "AgentMessage", "id": "m", "content": [{"type": "Text", "text": "I look."}]}),
        ),
        says("I look."),
        cell(
            "c1",
            "const r = await tools.exec_command({cmd: \"cat beds.txt\"}); text(r.output);",
        ),
    ]);
    let running = [
        "note Context: Environment context: Cwd: /x",
        "turn You: Plant the beans",
        "thought Thought: Where to? <2",
        "message Assistant: I look. <2",
        "tool exec_command: cat beds.txt [read -] <2",
    ];
    assert_eq!(rows(&f), running);
    f.add(ran("e1", "cat beds.txt", "one\ntwo\n", 0));
    f.add(cell_done("c1", "Script completed", &["one\ntwo\n"]));
    let patch = "*** Begin Patch\n*** Add File: beans.txt\n+bean\n*** End Patch";
    f.add(cell(
        "c2",
        &format!(
            "await tools.apply_patch({patch:?}); await tools.exec_command({{cmd: 'make water'}});"
        ),
    ));
    let changes = json!({"/home/me/garden/beans.txt": {"type": "add", "content": "bean\n"}});
    f.add(item(json!({"type": "FileChange", "id": "e2", "changes": changes, "status": "completed", "stdout": "Success.", "stderr": ""})));
    f.add(ran("e3", "make water", "no water\n", 2));
    f.add(cell_done("c2", "Script completed", &["no water\n"]));
    f.add(says("There is no water."));
    f.add(event(json!({"type": "task_complete", "turn_id": "t1", "last_agent_message": "There is no water."})));
    let mut all = running.map(str::to_owned).to_vec();
    all[4] = "tool exec_command: cat beds.txt [read done] <2".into();
    all.extend([
        "result Result: one two <5".to_owned(),
        "tool apply_patch: beans.txt [edit done] <2".into(),
        "tool exec_command: make water [run failed] <2".into(),
        "result Result: Success. <7".into(),
        "result Failed: no water <8".into(),
        "message Assistant: There is no water. <2".into(),
    ]);
    assert_eq!(rows(&f), all);
    let page = f.get(json!({}));
    let steps: Vec<_> = page["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["step"].as_u64())
        .collect();
    assert_eq!(
        steps,
        [
            None,
            None,
            Some(3),
            Some(3),
            Some(3),
            None,
            Some(7),
            Some(7),
            None,
            None,
            Some(11)
        ]
    );
    assert_eq!(page["nodes"][6]["lines"], json!([1, 0]));
    assert_eq!(page["nodes"][1]["errors"], 1);
}

#[test]
fn what_no_code_names_is_a_call_by_itself() {
    let f = new(&[
        meta(json!({})),
        asks("Go"),
        cell(
            "c",
            "for (const f of names) await tools.exec_command({cmd: `cat ${f}`});",
        ),
        ran("1", "cat a", "A", 0),
        ran("2", "cat b", "B", 0),
        cell_done("c", "Script completed", &[]),
        cell("d", "text(1 + 1)"),
        cell_done("d", "Script completed", &["2"]),
    ]);
    assert_eq!(
        rows(&f),
        [
            "turn You: Go",
            "tool exec_command: cat a [read done] <1",
            "result Result: A <2",
            "tool exec_command: cat b [read done] <1",
            "result Result: B <4",
            "tool exec: text(1 + 1) [other done] <1",
            "result Result: 2 <6",
        ]
    );
}

#[test]
fn a_command_in_the_background_ends_later() {
    let f = new(&[
        meta(json!({})),
        asks("Go"),
        cell(
            "c",
            "text(await tools.exec_command({cmd: 'serve', yield_time_ms: 100}));",
        ),
        cell_done(
            "c",
            "Script completed",
            &[r#"{"wall_time_seconds":0.1,"session_id":7,"output":"up"}"#],
        ),
        cell(
            "d",
            "text(await tools.write_stdin({session_id: 7, chars: 'q'}));",
        ),
    ]);
    let states = |f: &Fixture| {
        rows(f)
            .into_iter()
            .filter(|r| r.starts_with("tool"))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        states(&f),
        [
            "tool exec_command: serve [run -] <1",
            "tool write_stdin: q [other -] <1"
        ]
    );
    f.add(ran("1", "serve", "up\ndown", 0));
    f.add(cell_done(
        "d",
        "Script completed",
        &[r#"{"wall_time_seconds":0.1,"exit_code":0,"output":"down"}"#],
    ));
    assert_eq!(
        states(&f),
        [
            "tool exec_command: serve [run done] <1",
            "tool write_stdin: q [other done] <1"
        ]
    );
    // Older ones tell nothing of the command but its output.
    let f = new(&[
        meta(json!({"history_mode": "legacy"})),
        asks("Go"),
        function("c", "exec_command", json!({"cmd": "serve"})),
        output(
            "c",
            "Chunk ID: 1\nWall time: 1.0 seconds\nProcess running with session ID 7\nOutput:\nup",
        ),
        function("d", "write_stdin", json!({"session_id": 7, "chars": ""})),
    ]);
    assert_eq!(
        states(&f),
        [
            "tool exec_command: serve [run -] <1",
            "tool write_stdin: Wait for work in the background [other -] <1"
        ]
    );
    let page = f.get(json!({}));
    f.add(output(
        "d",
        "Chunk ID: 2\nWall time: 1.0 seconds\nProcess exited with code 0\nOutput:\ndown",
    ));
    assert_eq!(
        states(&f),
        [
            "tool exec_command: serve [run done] <1",
            "tool write_stdin: Wait for work in the background [other done] <1"
        ]
    );
    let since = f.get(json!({"since": page["revision"]}));
    let changed = since["ancestors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["id"] == 2);
    assert_eq!(changed.unwrap()["state"], "done");
}

#[test]
fn a_refusal_and_an_interruption_are_no_failures() {
    let f = new(&[
        meta(json!({})),
        asks("Go"),
        function("a", "exec_command", json!({"cmd": "rm beds"})),
        item(
            json!({"type": "CommandExecution", "id": "a", "command": ["bash", "-lc", "rm beds"], "cwd": "/", "source": "agent",
            "status": "declined", "aggregated_output": "exec command rejected by user", "exit_code": -1}),
        ),
        output("a", "exec command rejected by user"),
        function("b", "exec_command", json!({"cmd": "sleep 9"})),
        function("c", "exec_command", json!({"cmd": "sleep 8"})),
        output("b", "Wall time: 2.0 seconds\naborted by user"),
        user(
            "<turn_aborted>\nThe user interrupted\n</turn_aborted>",
            "generic.turn_aborted",
        ),
        event(json!({"type": "turn_aborted", "turn_id": "t", "reason": "interrupted"})),
    ]);
    assert_eq!(
        rows(&f),
        [
            "turn You: Go",
            "tool exec_command: rm beds [run stopped] <1",
            "result Stopped: exec command rejected by user <2",
            "tool exec_command: sleep 9 [run stopped] <1",
            "tool exec_command: sleep 8 [run stopped] <1",
            "result Stopped: Stopped <4",
            "note Interrupted: Interrupted <1",
        ]
    );
    assert_eq!(f.get(json!({}))["nodes"][0]["errors"], 0);
}

#[test]
fn a_cell_that_breaks_fails_where_it_broke() {
    let f = new(&[
        meta(json!({})),
        asks("Go"),
        cell(
            "c",
            "await tools.exec_command({cmd: 'a'}); await tools.apply_patch('*** Begin Patch\\n*** Update File: x\\n@@\\n-a\\n+b\\n*** End Patch'); await tools.exec_command({cmd: 'b'});",
        ),
        ran("1", "a", "", 0),
        cell_done(
            "c",
            "Script failed",
            &["Script error:\napply_patch verification failed: no x"],
        ),
    ]);
    assert_eq!(
        rows(&f)[1..],
        [
            "tool exec_command: a [run done] <1",
            "tool apply_patch: x [edit failed] <1",
            "tool exec_command: b [run stopped] <1",
            "result Result:  <2",
            "result Failed: Script error: apply_patch verification failed: no x <3",
        ]
    );
}

#[test]
fn older_sessions_read_the_same() {
    let patch = "*** Begin Patch\n*** Update File: a.txt\n@@\n-old\n+new\n*** End Patch";
    let changes = json!({"/home/me/garden/a.txt": {"type": "update", "unified_diff": "@@ -1 +1 @@\n-old\n+new\n", "move_path": null}});
    let f = new(&[
        meta(json!({"history_mode": "legacy"})),
        line(
            "response_item",
            json!({"type": "message", "role": "user", "content": [
            {"type": "input_text", "text": "# AGENTS.md instructions for /x\n\n<INSTRUCTIONS>Be kind</INSTRUCTIONS>"},
            {"type": "input_text", "text": "<environment_context>x</environment_context>"}]}),
        ),
        line(
            "response_item",
            json!({"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Go"}]}),
        ),
        event(json!({"type": "user_message", "message": "Go"})),
        event(json!({"type": "agent_reasoning", "text": "So"})),
        event(json!({"type": "agent_message", "message": "Yes"})),
        says("Yes"),
        function("a", "exec_command", json!({"cmd": "ls"})),
        output(
            "a",
            "Chunk ID: 1\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\na.txt",
        ),
        line(
            "response_item",
            json!({"type": "custom_tool_call", "call_id": "b", "name": "apply_patch", "input": patch}),
        ),
        event(
            json!({"type": "patch_apply_end", "call_id": "b", "stdout": "Done", "stderr": "", "success": true, "changes": changes}),
        ),
        line(
            "response_item",
            json!({"type": "custom_tool_call_output", "call_id": "b", "output": "Exit code: 0\nWall time: 0 seconds\nOutput:\nDone"}),
        ),
        line(
            "response_item",
            json!({"type": "web_search_call", "status": "completed", "action": {"type": "search", "query": "beans"}}),
        ),
        event(
            json!({"type": "web_search_end", "call_id": "w", "query": "beans", "action": {"type": "search", "query": "beans"}}),
        ),
        function(
            "p",
            "update_plan",
            json!({"plan": [{"step": "Dig", "status": "completed"}, {"step": "Water", "status": "in_progress"}]}),
        ),
        output("p", "Plan updated"),
    ]);
    assert_eq!(
        rows(&f)[2..],
        [
            "turn You: Go",
            "message Assistant: Yes <3",
            "tool exec_command: ls [search done] <3",
            "result Result: a.txt <5",
            "tool apply_patch: a.txt [edit done] <3",
            "result Result: Done <7",
            "tool web_search: beans [web done] <3",
            "result Result:  <9",
            "tool update_plan: Water [other done] <3",
            "result Result: Plan updated <11",
        ]
    );
}

/// What is passed over undecoded changes nothing: with the type of its payload at the end a
/// record is decoded whole.
#[test]
fn records_of_which_little_is_used_give_the_same_tree() {
    let tree = |brief: bool| {
        let f = new(&[meta(json!({"subagent_history_start_ordinal": 2}))]);
        let add = |ordinal: usize, kind: &str, more: Value| {
            let mut payload = json!({});
            let fields = payload.as_object_mut().unwrap();
            if brief {
                fields.insert("type".into(), json!(kind));
            }
            fields.extend(more.as_object().unwrap().clone());
            fields.insert("type".into(), json!(kind));
            let mut row = event(payload);
            row["ordinal"] = json!(ordinal);
            f.add(row);
        };
        let count = |ordinal: usize, tokens: Value| {
            let used = json!({"input_tokens": 7, "total_tokens": tokens});
            let info = json!({"total_token_usage": {"total_tokens": 5}, "last_token_usage": used});
            add(
                ordinal,
                "token_count",
                json!({"info": info, "rate_limits": null}),
            );
        };
        f.add(asks("Go"));
        count(2, json!(900));
        count(1, json!(800));
        count(3, json!(null));
        add(4, "token_count", json!({"info": null}));
        add(5, "agent_message", json!({"message": "Yes"}));
        f.add(says("Yes"));
        f.add(line("compacted", json!({"message": "All is dry."})));
        count(1, json!(50));
        count(6, json!("60"));
        count(7, json!(120));
        count(8, json!(130));
        f.add(line(
            "response_item",
            json!({"type": "agent_message", "author": "/root/dig",
            "content": [{"type": "input_text", "text": "Done"}]}),
        ));
        let mut file = fs::OpenOptions::new().append(true).open(&f.file).unwrap();
        let broken = match brief {
            true => r#"{"type":"event_msg","payload":{"type":"token_count","info":{}"#,
            false => r#"{"type":"event_msg","payload":{"info":{},"type":"token_count""#,
        };
        std::io::Write::write_all(&mut file, format!("{broken}\n").as_bytes()).unwrap();
        f.get(json!({}))["nodes"].clone()
    };
    let nodes = tree(true);
    let kinds: Vec<_> = nodes
        .as_array()
        .unwrap()
        .iter()
        .map(|n| &n["kind"])
        .collect();
    assert_eq!(kinds, ["turn", "message", "note", "note", "gap"]);
    assert_eq!(nodes[2]["tokens"], json!([900, 120]));
    assert_eq!(nodes, tree(false));
}

#[test]
fn a_compaction_is_one_row_with_what_it_saved() {
    let count = |n: u64| {
        event(json!({"type": "token_count", "info": {"last_token_usage": {"total_tokens": n}}}))
    };
    let f = new(&[
        meta(json!({})),
        asks("Go"),
        count(9000),
        line(
            "compacted",
            json!({"message": "", "replacement_history": []}),
        ),
        item(json!({"type": "ContextCompaction", "id": "x"})),
    ]);
    let before = f.get(json!({}));
    assert_eq!(before["nodes"][1]["tokens"], json!([9000, null]));
    f.add(count(700));
    f.add(count(800));
    let after = f.get(json!({"since": before["revision"]}));
    assert_eq!(after["ancestors"][0]["tokens"], json!([9000, 700]));
    assert_eq!(rows(&f), ["turn You: Go", "note Compacted: Compacted <1"]);
}

#[test]
fn what_codex_says_in_the_name_of_the_user_is_not_his() {
    let f = new(&[
        meta(json!({})),
        asks("Go"),
        user(
            "<subagent_notification>\n{\"agent_path\":\"/root/dig\",\"status\":{\"completed\":\"All dug\"}}\n</subagent_notification>",
            "multi_agent.subagent_notification",
        ),
        user(
            "<user_shell_command>\n<command>\nls -l\n</command>\n<result>\nExit code: 0\nOutput:\nx\n</result>\n</user_shell_command>",
            "shell.user_command",
        ),
        user("Something of a new kind", "novel.thing"),
        line(
            "response_item",
            json!({"type": "agent_message", "author": "/root/dig", "recipient": "/root", "content": [
            {"type": "input_text", "text": "Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/dig\nPayload:\nAll dug"}]}),
        ),
        event(
            json!({"type": "task_complete", "turn_id": "t", "error": {"message": "The model is away"}}),
        ),
    ]);
    assert_eq!(
        rows(&f)[1..],
        [
            "note Notice: dig: completed <1",
            "note Command: ls -l <1",
            "note Context: Something of a new kind <1",
            "note Agent message: dig: All dug <1",
            "error Error: The model is away <1",
        ]
    );
}

const CHILD: &str = "01a2b2fc-2661-7e53-9af3-d188497ab0e1";

fn child(f: &Fixture, records: &[Value]) {
    let name = format!("rollout-2026-12-26T15-33-19-{CHILD}.jsonl");
    let lines: Vec<String> = records.iter().map(|r| format!("{r}\n")).collect();
    fs::write(f.file.with_file_name(name), lines.concat()).unwrap();
}

fn born(more: Value) -> Value {
    let mut p = json!({"id": CHILD, "parent_thread_id": TOP, "agent_nickname": "Pea",
        "agent_path": "/root/dig_bed", "agent_role": "worker", "multi_agent_version": "v2"});
    p.as_object_mut()
        .unwrap()
        .extend(more.as_object().unwrap().clone());
    meta(p)
}

#[test]
fn a_helper_opens_below_the_call_that_started_it() {
    let f = new(&[
        meta(json!({})),
        asks("Go"),
        cell(
            "c",
            "await tools.collaboration__spawn_agent({task_name: 'dig_bed', message: 'Dig the bed', agent_type: 'worker'});",
        ),
        item(
            json!({"type": "SubAgentActivity", "id": "s", "kind": "started", "agent_thread_id": CHILD, "agent_path": "/root/dig_bed"}),
        ),
        cell_done("c", "Script completed", &[]),
    ]);
    let task = |text: &str| {
        line(
            "response_item",
            json!({"type": "agent_message", "author": "/root", "recipient": "/root/dig_bed",
        "content": [{"type": "input_text", "text": format!("Message Type: NEW_TASK\nTask name: /root/dig_bed\nSender: /root\nPayload:\n{text}")}]}),
        )
    };
    let mut old = asks("Go");
    old["ordinal"] = json!(1);
    child(
        &f,
        &[
            born(json!({"subagent_history_start_ordinal": 3})),
            meta(json!({})),
            old,
            task("Dig the bed"),
            cell("d", "await tools.exec_command({cmd: 'dig'});"),
        ],
    );
    assert_eq!(
        rows(&f),
        [
            "turn You: Go",
            "tool spawn_agent: dig_bed [helper done] <1",
            "result Result: Started <2"
        ]
    );
    let page = f.get(json!({}));
    let agent = page["ancestors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["kind"] == "agent")
        .unwrap();
    assert_eq!(
        (
            &agent["label"],
            &agent["summary"],
            &agent["agent"],
            &agent["parent"],
            &agent["state"]
        ),
        (
            &json!("worker"),
            &json!("dig_bed"),
            &json!(CHILD),
            &json!(2),
            &json!("running")
        )
    );
    assert_eq!(agent["doing"]["summary"], "dig");
    let page = f.get(json!({"agent": CHILD}));
    let said: Vec<_> = page["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| (&n["label"], &n["summary"], &n["note"]))
        .collect();
    assert_eq!(
        said,
        [
            (
                &json!("Task from the parent agent"),
                &json!("Dig the bed"),
                &json!("task")
            ),
            (&json!("exec_command"), &json!("dig"), &Value::Null),
        ]
    );
    assert_eq!(page["agent"]["name"], "dig_bed");
    assert_eq!(page["agent"]["trail"][0]["observed"], json!(f.id));
}

#[test]
fn an_older_helper_is_named_only_by_the_answer_of_its_call() {
    let f = new(&[
        meta(json!({"history_mode": "legacy"})),
        asks("Go"),
        function("s", "spawn_agent", json!({"message": "Dig the bed"})),
        output(
            "s",
            &json!({"agent_id": CHILD, "nickname": "Pea"}).to_string(),
        ),
    ]);
    child(
        &f,
        &[
            born(json!({"history_mode": "legacy", "multi_agent_version": "v1"})),
            asks("Dig the bed"),
        ],
    );
    let page = f.get(json!({"limit": 256}));
    let worker = &page["ancestors"][0];
    assert_eq!(
        (&worker["agent"], &worker["parent"]),
        (&json!(CHILD), &json!(2))
    );
    assert_eq!(rows(&f)[2], "result Result: Started <2");
}

#[test]
fn a_copy_of_the_parents_history_is_left_out_of_older_helpers() {
    let f = new(&[meta(json!({})), asks("Go")]);
    child(
        &f,
        &[
            born(json!({"history_mode": "legacy", "multi_agent_version": "v1"})),
            meta(json!({})),
            event(
                json!({"type": "task_started", "turn_id": "01a2b2fb-edfd-79a2-9822-82beff097907"}),
            ),
            asks("Go"),
            event(
                json!({"type": "task_started", "turn_id": "01a2b2fc-5583-7920-bc6d-a0c8a026dbd4"}),
            ),
            asks("Dig the bed"),
            asks("And water it"),
        ],
    );
    let page = f.get(json!({"agent": CHILD}));
    let said: Vec<_> = page["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| (&n["summary"], &n["note"]))
        .collect();
    assert_eq!(
        said,
        [
            (&json!("Dig the bed"), &json!("task")),
            (&json!("And water it"), &json!("agent"))
        ]
    );
}

#[test]
fn a_copied_history_needs_no_mark_of_its_own() {
    let f = new(&[meta(json!({})), asks("Go")]);
    let begins = |turn: &str| event(json!({"type": "task_started", "turn_id": turn}));
    child(
        &f,
        &[
            born(json!({"history_mode": "legacy", "forked_from_id": TOP})),
            asks("Go"),
            event(
                json!({"type": "patch_apply_end", "call_id": "b", "success": true,
                "changes": {"/home/me/garden/a.txt": {"type": "add", "content": "a\n"}}}),
            ),
            // The parent's turn: Codex started it by itself.
            begins("auto-compact-1"),
            says("The parent's"),
            begins("01a2b2fc-5583-7920-bc6d-a0c8a026dbd4"),
            says("Mine"),
        ],
    );
    let page = f.get(json!({"agent": CHILD}));
    assert_eq!(page["total"], 1);
    assert_eq!(page["nodes"][0]["summary"], "Mine");
}

#[test]
fn the_late_end_of_a_command_is_not_what_an_agent_does() {
    let doing = |records: &[Value]| {
        let lines: Vec<String> = records.iter().map(|r| format!("{r}\n")).collect();
        let (doing, stopped) = record::latest(lines.concat().as_bytes()).unwrap();
        (doing.summary, stopped)
    };
    let start = [turn("task_started", "t1"), says("I wait.")];
    let after = |more: &[Value]| doing(&[&start, more].concat());
    let late = ran("x", "sleep 60", "", 1);
    assert_eq!(
        after(std::slice::from_ref(&late)),
        ("sleep 60".to_owned(), false)
    );
    let ended = turn("turn_aborted", "t1");
    // The interruption is what it did last, and it says nothing of a doing.
    assert_eq!(
        after(&[ended.clone(), late.clone()]),
        ("I wait.".to_owned(), true)
    );
    let next = [ended, turn("task_started", "t2"), says("Yes."), late];
    assert_eq!(after(&next), ("Yes.".to_owned(), false));
    let stopped = |records: &[Value]| {
        let lines: Vec<String> = records.iter().map(|r| format!("{r}\n")).collect();
        record::interrupted(lines.concat().as_bytes()).is_some()
    };
    assert!(stopped(&next[..1]));
    assert!(!stopped(&next[..2]));
}

fn turn(kind: &str, turn: &str) -> Value {
    event(json!({"type": kind, "turn_id": turn}))
}

/// The calls as `rows` gives them.
fn calls(f: &Fixture) -> Vec<String> {
    let mut rows = rows(f);
    rows.retain(|r| r.starts_with("tool"));
    rows
}

#[test]
fn a_late_end_goes_to_no_other_turn_and_changes_nothing_that_was_stopped() {
    let f = new(&[
        meta(json!({})),
        turn("task_started", "t1"),
        asks("Go"),
        cell("a", "await tools.exec_command({cmd: 'make'});"),
        turn("turn_aborted", "t1"),
        turn("task_started", "t2"),
        asks("Again"),
        cell("b", "await tools.exec_command({cmd: 'make'});"),
        // Its turn is `t1`.
        ran("x", "make", "no", 1),
    ]);
    assert_eq!(
        calls(&f),
        [
            "tool exec_command: make [run stopped] <1",
            "tool exec_command: make [run -] <4"
        ]
    );
    let page = f.get(json!({}));
    assert_eq!(page["nodes"][3]["did"]["failed"], 0);
}

#[test]
fn an_end_goes_to_the_call_in_its_directory() {
    let f = new(&[
        meta(json!({})),
        asks("Go"),
        cell(
            "a",
            "await Promise.all([tools.exec_command({cmd: 'make', workdir: '/b'}), tools.exec_command({cmd: 'make'})]);",
        ),
        ran("x", "make", "ok", 0),
    ]);
    assert_eq!(
        calls(&f),
        [
            "tool exec_command: make [run -] <1",
            "tool exec_command: make [run done] <1"
        ]
    );
}

#[test]
fn a_later_look_leaves_a_stopped_command_stopped() {
    let f = new(&[
        meta(json!({"history_mode": "legacy"})),
        turn("task_started", "t1"),
        asks("Go"),
        function("c", "exec_command", json!({"cmd": "serve"})),
        output(
            "c",
            "Wall time: 1.0 seconds\nProcess running with session ID 7\nOutput:\nup",
        ),
        turn("turn_aborted", "t1"),
        turn("task_started", "t2"),
        asks("And now?"),
        function("d", "write_stdin", json!({"session_id": 7, "chars": ""})),
        output("d", "Process exited with code 0\nOutput:\ndown"),
    ]);
    assert_eq!(calls(&f)[0], "tool exec_command: serve [run stopped] <1");
}

#[test]
fn what_goes_on_in_the_background_outlasts_its_turn() {
    let on = |id: &str| cell_done(id, "Script running with cell ID 1", &[]);
    let edit = "*** Begin Patch\n*** Delete File: a.txt\n*** End Patch";
    let mut records = vec![
        meta(json!({"history_mode": "legacy"})),
        turn("task_started", "t1"),
        asks("Go"),
        cell("a", &format!("await tools.apply_patch({});", json!(edit))),
        on("a"),
        turn("task_complete", "t1"),
        turn("task_started", "t2"),
        asks("And?"),
        function("w", "wait", json!({"cell_id": "1"})),
        event(
            json!({"type": "patch_apply_end", "turn_id": "t2", "call_id": "x", "success": true,
            "changes": {"/home/me/garden/a.txt": {"type": "delete", "content": "a\n"}}}),
        ),
        // The code fails after its edit went well.
        cell_done("w", "Script failed", &["no"]),
        function("s", "exec_command", json!({"cmd": "serve"})),
        output("s", "Process running with session ID 7\nOutput:\nup"),
        turn("task_complete", "t2"),
    ];
    let seen = [
        "tool apply_patch: a.txt [edit done] <1",
        "tool wait: Wait for work in the background [other failed] <3",
        "tool exec_command: serve [run -] <3",
    ];
    assert_eq!(calls(&new(&records)), seen);
    // Another turn is stopped, and Codex starts again and counts from 1.
    records.extend([
        turn("task_started", "t3"),
        asks("Stop"),
        turn("turn_aborted", "t3"),
        turn("task_started", "t4"),
        asks("Again"),
        cell("b", "await tools.exec_command({cmd: 'make'});"),
        on("b"),
        function("v", "wait", json!({"cell_id": "1"})),
        cell_done("v", "Script failed", &["no"]),
    ]);
    let all = calls(&new(&records));
    assert_eq!(all[..3], seen);
    assert!(all[3].contains("make [run failed]"), "{all:?}");
    assert!(all[4].contains("[other failed]"), "{all:?}");
}

#[test]
fn a_look_at_what_goes_on_did_not_fail_when_that_fails_later() {
    let up = "Process running with session ID 7\nOutput:\nup";
    let f = new(&[
        meta(json!({"history_mode": "legacy"})),
        asks("Go"),
        function("c", "exec_command", json!({"cmd": "serve"})),
        output("c", up),
        function("d", "write_stdin", json!({"session_id": 7})),
        output("d", up),
        function("e", "write_stdin", json!({"session_id": 7})),
        output("e", "Process exited with code 1\nOutput:\nno"),
    ]);
    assert_eq!(
        calls(&f),
        [
            "tool exec_command: serve [run failed] <1",
            "tool write_stdin: Wait for work in the background [other done] <1",
            "tool write_stdin: Wait for work in the background [other failed] <1",
        ]
    );
}

#[test]
fn an_edit_told_after_the_wait_for_it_is_the_same_edit() {
    let edit = "*** Begin Patch\n*** Delete File: a.txt\n*** End Patch";
    let edit = |id: &str| cell(id, &format!("await tools.apply_patch({});", json!(edit)));
    let told = |turn: &str| {
        event(
            json!({"type": "patch_apply_end", "turn_id": turn, "call_id": "x", "success": false,
            "stderr": "no", "changes": {"/home/me/garden/a.txt": {"type": "delete", "content": "a\n"}}}),
        )
    };
    let f = new(&[
        meta(json!({"history_mode": "legacy"})),
        turn("task_started", "t1"),
        asks("Go"),
        edit("a"),
        cell_done("a", "Script running with cell ID 1", &[]),
        turn("task_started", "t2"),
        asks("And?"),
        function("w", "wait", json!({"cell_id": "1"})),
        cell_done("w", "Script failed", &["no"]),
        told("t2"),
    ]);
    assert_eq!(
        calls(&f),
        [
            "tool apply_patch: a.txt [edit failed] <1",
            "tool wait: Wait for work in the background [other failed] <3",
        ]
    );
    // Many commands that never end do not push it out.
    let mut records = vec![
        meta(json!({"history_mode": "legacy"})),
        turn("task_started", "t1"),
        asks("Go"),
    ];
    for n in 0..300 {
        let id = format!("c{n}");
        records.push(function(&id, "exec_command", json!({"cmd": "serve"})));
        records.push(output(
            &id,
            &format!("Process running with session ID {n}\nOutput:\nup"),
        ));
    }
    records.extend([
        edit("a"),
        cell_done("a", "Script failed", &["no"]),
        function("l", "list_agents", json!({})),
        output("l", "none"),
        told("t1"),
    ]);
    let all = calls(&new(&records));
    let edits = all.iter().filter(|c| c.contains("apply_patch"));
    assert_eq!(edits.count(), 1);
}

#[test]
fn a_command_that_goes_on_is_known_after_many_calls() {
    let mut records = vec![
        meta(json!({"history_mode": "legacy"})),
        asks("Go"),
        function("c", "exec_command", json!({"cmd": "serve"})),
        output(
            "c",
            "Wall time: 1.0 seconds\nProcess running with session ID 7\nOutput:\nup",
        ),
    ];
    for n in 0..600 {
        records.push(function(&format!("n{n}"), "list_agents", json!({})));
        records.push(output(&format!("n{n}"), "none"));
    }
    records.push(function("d", "write_stdin", json!({"session_id": 7})));
    records.push(output("d", "Process exited with code 0\nOutput:\ndown"));
    let f = new(&records);
    let page = f.get(json!({"ids": "2"}));
    assert_eq!(page["nodes"][0]["state"], "done");
}

#[test]
fn a_late_end_does_not_begin_a_prompt_again() {
    let f = new(&[
        meta(json!({})),
        turn("task_started", "t1"),
        asks("Go"),
        cell("a", "await tools.exec_command({cmd: 'serve'});"),
        turn("task_complete", "t1"),
    ]);
    let ended = |f: &Fixture| f.get(json!({}))["nodes"][0]["did"]["ended"].clone();
    assert!(ended(&f).is_u64());
    f.add(ran("x", "serve", "", 0));
    assert_eq!(calls(&f), ["tool exec_command: serve [run done] <1"]);
    assert!(ended(&f).is_u64());
}

#[test]
fn a_question_that_was_stopped_is_not_open() {
    let f = new(&[
        meta(json!({})),
        turn("task_started", "t1"),
        asks("Go"),
        function("q", "request_user_input", json!({"questions": []})),
    ]);
    let page = f.get(json!({}));
    assert_eq!(
        (&page["nodes"][0]["open"], &page["nodes"][1]["open"]),
        (&json!(1), &json!(1))
    );
    f.add(turn("turn_aborted", "t1"));
    let since = f.get(json!({"since": page["revision"]}));
    let page = f.get(json!({}));
    assert_eq!(page["nodes"][0]["open"], page["nodes"][2]["open"]);
    assert_eq!(page["nodes"][1]["state"], "stopped");
    let changed = since["ancestors"].as_array().unwrap().iter();
    assert_eq!(changed.filter(|n| n["id"] == 1 || n["id"] == 2).count(), 2);
}

#[test]
fn the_owners_words_are_his_whatever_stands_before_or_in_them() {
    let mut row = user(
        "<environment_context>x</environment_context>",
        "environments.environment_context",
    );
    let p = &mut row["payload"];
    let quoted =
        "<subagent_notification>{\"status\":\"done\"}</subagent_notification> what is this?";
    let part = json!({"type": "input_text", "text": quoted});
    p["content"].as_array_mut().unwrap().push(part);
    p["internal_chat_message_metadata_passthrough"]["content_item_kinds"] =
        json!(["environments.environment_context", "user.text"]);
    let blocks = record::blocks(&row);
    let notes: Vec<_> = blocks.iter().map(|b| (b.kind, b.note)).collect();
    assert_eq!(notes, [(Kind::Note, Some("context")), (Kind::Turn, None)]);
    assert_eq!(blocks[1].text, quoted);
}

#[test]
fn an_entry_does_what_codex_told_of_it() {
    let f = new(&[
        meta(json!({})),
        asks("Go"),
        cell("a", "await tools.exec_command({cmd: build()});"),
        ran("x", "cat a.txt", "a", 0),
    ]);
    let page = f.get(json!({}));
    assert_eq!(page["nodes"][1]["does"], "read");
    let entry = f.get(json!({"entry": 2, "revision": page["revision"]}));
    assert_eq!(
        (&entry["does"], &entry["command"]),
        (&json!("read"), &json!("cat a.txt"))
    );
}

#[test]
fn a_helper_is_one_only_while_its_file_says_so() {
    let f = new(&[
        meta(json!({})),
        asks("Go"),
        item(
            json!({"type": "SubAgentActivity", "id": "s", "kind": "started", "agent_thread_id": CHILD, "agent_path": "/root/dig_bed"}),
        ),
    ]);
    let agents = |f: &Fixture| {
        let page = f.get(json!({}));
        let all = page["ancestors"].as_array().unwrap().iter();
        all.filter(|n| n["kind"] == "agent").count()
    };
    let foreign = born(
        json!({"session_id": "other", "parent_thread_id": "01a2b2fc-5583-7920-bc6d-a0c8a026dbd4"}),
    );
    assert_eq!(agents(&f), 0);
    child(&f, &[born(json!({})), says("Mine")]);
    assert_eq!(agents(&f), 1);
    assert_eq!(f.get(json!({"agent": CHILD}))["total"], 1);
    // Another file takes its place.
    let name = format!("rollout-2026-12-26T15-33-19-{CHILD}.jsonl");
    let path = f.file.with_file_name(name);
    let new = path.with_extension("new");
    fs::write(&new, format!("{foreign}\n{}\n", says("Another's"))).unwrap();
    fs::rename(&new, &path).unwrap();
    assert!(
        !f.get(json!({"agent": CHILD}))
            .to_string()
            .contains("Another's")
    );
}

#[test]
fn what_an_agent_did_last_is_what_its_end_says_now() {
    let calls = [
        function("a", "exec_command", json!({"cmd": "one"})),
        function("b", "exec_command", json!({"cmd": "two"})),
        output("a", "Process exited with code 0\nOutput:\n"),
    ];
    let lines: Vec<String> = calls.iter().map(|r| format!("{r}\n")).collect();
    let (doing, _) = record::latest(lines.concat().as_bytes()).unwrap();
    assert_eq!((&*doing.summary, doing.done), ("two", false));
    // What it did is out of sight.
    let f = new(&[
        meta(json!({})),
        asks("Go"),
        item(
            json!({"type": "SubAgentActivity", "id": "s", "kind": "started", "agent_thread_id": CHILD, "agent_path": "/root/dig_bed"}),
        ),
    ]);
    let doing = |f: &Fixture| {
        let page = f.get(json!({}));
        let mut all = page["ancestors"].as_array().unwrap().iter();
        all.find(|n| n["kind"] == "agent").unwrap()["doing"].clone()
    };
    let mut records = vec![born(json!({})), says("Mine")];
    child(&f, &records);
    assert_eq!(doing(&f)["summary"], "Mine");
    records.extend(vec![event(json!({"type": "token_count"})); 70]);
    child(&f, &records);
    assert_eq!(doing(&f), Value::Null);
}

#[test]
fn what_stands_between_tags_is_looked_at_within_bounds() {
    let tagged = |text: &str| record::tagged(text).unwrap();
    assert_eq!(
        tagged("<a-b>One</a-b>\n<c><d>Two</d><e>Three</e></c> Four"),
        "A b: One; C: D: Two; E: Three; Four"
    );
    assert!(tagged(&"<a>".repeat(1_000_000)).len() < 8192);
}

#[test]
fn a_thread_of_another_session_is_no_helper() {
    let f = new(&[meta(json!({})), asks("Go")]);
    child(
        &f,
        &[
            born(
                json!({"session_id": "other", "parent_thread_id": "01a2b2fc-5583-7920-bc6d-a0c8a026dbd4"}),
            ),
            asks("Mine"),
        ],
    );
    let page = f.get(json!({"agent": CHILD}));
    assert_eq!(page["total"], 0);
}

#[test]
fn a_session_is_found_by_its_id_when_its_file_moved() {
    let f = new(&[meta(json!({})), asks("Go")]);
    let archive = f.file.ancestors().nth(5).unwrap().join("archived_sessions");
    fs::create_dir_all(&archive).unwrap();
    fs::rename(&f.file, archive.join(f.file.file_name().unwrap())).unwrap();
    assert_eq!(rows(&f), ["turn You: Go"]);
}

#[test]
fn only_files_of_codex_are_read() {
    let f = new(&[meta(json!({})), asks("Go")]);
    let home = f.file.ancestors().nth(5).unwrap().to_owned();
    let refused = |path: &Path| {
        let mut s = f.registry.get(&f.id).unwrap();
        s.transcript_path = Some(path.display().to_string());
        f.reader.sources.open(&s, None).is_err()
    };
    let name = f.file.file_name().unwrap();
    assert!(!refused(&f.file));
    let outside = home.parent().unwrap().join(name);
    fs::copy(&f.file, &outside).unwrap();
    let odd = home.join("sessions").join(name);
    fs::copy(&f.file, &odd).unwrap();
    let linked = home.join("sessions/2026/12/25");
    std::os::unix::fs::symlink(f.file.parent().unwrap(), &linked).unwrap();
    let upward = home.join("sessions/2026/12/26/../26").join(name);
    for path in [outside, odd, linked.join(name), upward] {
        assert!(refused(&path), "{}", path.display());
    }
}

#[test]
fn an_entry_has_the_same_fields_as_elsewhere() {
    let at = |row: &Value, n: usize| serde_json::to_value(entry(row, n)).unwrap();
    let row = cell(
        "c",
        "await tools.exec_command({cmd: 'make', workdir: '/home/me'}); await tools.mcp__board__add({title: 'x', n: 2});",
    );
    assert_eq!(
        at(&row, 0),
        json!({"does": "run", "tool": "exec_command", "command": "make", "directory": "/home/me"})
    );
    assert_eq!(
        at(&row, 1),
        json!({"does": "other", "tool": "add", "args": [["title", "x"], ["n", "2"]]})
    );
    assert_eq!(at(&row, 2), Value::Null);
    let row = ran("e", "make", "ok\n", 0);
    assert_eq!(
        at(&row, 1),
        json!({"command": "make", "output": {"text": "ok", "exit": 0, "seconds": 1.5}})
    );
    let row = item(
        json!({"type": "FileChange", "id": "e", "status": "completed", "stdout": "", "stderr": "",
        "changes": {"/a": {"type": "update", "unified_diff": "@@ -1 +1 @@\n-x\n+y\n", "move_path": "/b"}}}),
    );
    let changes = json!([{"path": "/b", "how": "moved", "was": "/a", "diff": "-x\n+y\n"}]);
    assert_eq!(at(&row, 0)["changes"], changes);
    assert_eq!(at(&row, 1)["changes"], changes);
    // Whatever no other field stands for is in `args`, but for what is empty.
    let args = |name: &str, input: Value| at(&function("a", name, input), 0)["args"].clone();
    assert_eq!(
        args(
            "exec_command",
            json!({"cmd": "ls", "workdir": "/a", "tty": true, "shell": ""})
        ),
        json!([["tty", "true"]])
    );
    assert_eq!(
        args(
            "spawn_agent",
            json!({"task_name": "dig", "message": "Dig", "agent_type": "worker"})
        ),
        json!([["task_name", "dig"]])
    );
    assert_eq!(
        args(
            "web_search",
            json!({"type": "search", "query": "beans", "queries": ["beans"]})
        ),
        Value::Null
    );
    assert_eq!(
        args(
            "web_search",
            json!({"search_query": [{"q": "beans", "recency": 3}]})
        ),
        json!([["search_query", r#"[{"q":"beans","recency":3}]"#]])
    );
    assert_eq!(
        args(
            "apply_patch",
            json!({"input": "*** Begin Patch\n*** Delete File: a\n*** End Patch"})
        ),
        Value::Null
    );
    assert_eq!(
        args("apply_patch", json!("no patch")),
        json!([["input", "no patch"]])
    );
    let mut row = function(
        "m",
        "spawn_agent",
        json!({"task_name": "dig", "message": "gAAAA"}),
    );
    row["payload"]["encrypted_function_args"] = json!(["message"]);
    assert_eq!(
        at(&row, 0),
        json!({"does": "helper", "tool": "spawn_agent", "args": [["task_name", "dig"]]})
    );
    assert!(!record::blocks(&row)[0].text.contains("gAAAA"));
    let row = function(
        "m",
        "send_message",
        json!({"target": "/root/dig", "message": "Stop"}),
    );
    assert_eq!(
        at(&row, 0),
        json!({"text": "Stop", "does": "message", "tool": "send_message", "recipient": "/root/dig"})
    );
    // Every block has its entry.
    for row in [cell("c", "text(1)"), ran("e", "x", "", 1), says("hello")] {
        let n = record::blocks(&row).len();
        assert!(entry(&row, n - 1).is_some() && entry(&row, n).is_none());
    }
}

/// What `?context=` says at a row.
fn context(f: &Fixture, row: usize) -> Value {
    f.get(json!({"context": row, "revision": f.get(json!({}))["revision"]}))
}

/// The tokens at each row, as the row that they are of and what it was given and gave.
fn spent(f: &Fixture) -> Vec<Option<[u64; 3]>> {
    let rows = 1..=f.get(json!({}))["total"].as_u64().unwrap() as usize;
    let tokens = rows.map(|row| context(f, row)["tokens"].take());
    let all = tokens.map(|t| Some(["node", "input", "output"].map(|name| t[name].as_u64())));
    all.map(|t| t.and_then(|[node, input, output]| Some([node?, input?, output?])))
        .collect()
}

/// The number of a request, of which all together used `total`.
fn count(total: u64, input: u64, output: u64) -> Value {
    let last = json!({"input_tokens": input, "cached_input_tokens": input / 2,
        "output_tokens": output, "reasoning_output_tokens": 1, "total_tokens": input + output});
    let info = json!({"total_token_usage": {"total_tokens": total}, "last_token_usage": last});
    event(json!({"type": "token_count", "info": info, "rate_limits": null}))
}

#[test]
fn what_the_model_had_is_not_worked_out() {
    let f = new(&[meta(json!({})), asks("Go."), says("Yes."), count(12, 10, 2)]);
    let answer = context(&f, 2);
    let why = "it is not worked out for sessions of its kind";
    assert_eq!(answer["unknown"], why);
    assert_eq!(answer["fork"]["possible"], false);
    assert_eq!(
        answer["tokens"],
        json!({"input": 10, "output": 2, "node": 2})
    );
    assert_eq!(
        (&answer["before"], &answer["total"]),
        (&json!(false), &json!(0))
    );
    assert_eq!(context(&f, 1)["before"], true);
}

#[test]
fn a_response_has_the_tokens_of_its_own_request() {
    let f = new(&[
        meta(json!({})),
        turn("task_started", "one"),
        asks("Go."),
        says("I look."),
        function("a", "shell", json!({"command": ["ls"]})),
        // The limits changed, not what was used.
        count(0, 0, 0),
        output("a", "x"),
        count(110, 100, 10),
        count(110, 100, 10),
        says("There is x."),
        count(110, 100, 10),
        count(235, 120, 5),
        turn("task_complete", "one"),
        turn("task_started", "two"),
        count(235, 120, 5),
        asks("And y?"),
        says("No."),
    ]);
    let (first, second) = (Some([3, 100, 10]), Some([5, 120, 5]));
    // At a prompt it is what was before it, elsewhere what the response there had.
    let mut all = vec![None, first, first, first, second, second, None];
    assert_eq!(spent(&f), all);
    f.add(count(375, 130, 10));
    all[6] = Some([7, 130, 10]);
    assert_eq!(spent(&f), all);
}

#[test]
fn a_number_that_may_be_of_another_request_is_left_out() {
    let begin = || vec![meta(json!({})), turn("task_started", "one"), asks("Go.")];
    let spent = |more: &[Value]| spent(&new(&[&begin()[..], more].concat()));
    let call = |id: &str| function(id, "shell", json!({"command": [id]}));
    let sealed = || line("response_item", json!({"type": "reasoning", "summary": []}));

    // A request between the two was not told.
    let gap = spent(&[
        says("A"),
        count(500, 100, 10),
        call("a"),
        count(620, 110, 10),
    ]);
    assert_eq!(gap, [None, None, Some([3, 110, 10])]);
    // The turn ended before the number came, and what came then is of the next one.
    let stopped = spent(&[
        says("A"),
        turn("turn_aborted", "one"),
        turn("task_started", "two"),
        count(110, 100, 10),
        asks("Again."),
        says("B"),
        count(230, 110, 10),
    ]);
    assert_eq!(stopped, [None, None, None, None, Some([5, 110, 10])]);
    // Each number stands before its response.
    let early = [
        count(110, 100, 10),
        call("a"),
        output("a", "x"),
        count(230, 110, 10),
        says("B"),
        turn("task_complete", "one"),
    ];
    assert_eq!(spent(&early), [None; 4]);
    // The number is of thinking that nobody can read.
    let unseen = [
        says("A"),
        count(110, 100, 10),
        sealed(),
        count(230, 110, 10),
        sealed(),
        says("B"),
        count(360, 120, 10),
    ];
    let a = Some([2, 100, 10]);
    assert_eq!(spent(&unseen), [None, a, Some([3, 120, 10])]);
    // One that is only estimated, one without its parts, and one of an unusual form.
    for last in [
        json!({"input_tokens": 0, "output_tokens": 0, "total_tokens": 110}),
        json!({"total_tokens": 110}),
        json!({"input_tokens": "100", "output_tokens": 10, "total_tokens": 110}),
    ] {
        let info = json!({"total_token_usage": {"total_tokens": 110}, "last_token_usage": last});
        let odd = event(json!({"type": "token_count", "info": info}));
        assert_eq!(spent(&[says("A"), odd]), [None, None]);
    }
}

#[test]
fn a_compaction_or_a_step_back_ends_what_the_last_number_says() {
    let f = new(&[
        meta(json!({})),
        asks("Go."),
        says("A"),
        count(110, 100, 10),
        line("compacted", json!({"message": "All is dry."})),
        asks("On."),
        says("B"),
        count(150, 30, 10),
        event(json!({"type": "thread_rolled_back", "num_turns": 1})),
        asks("Or so."),
        says("C"),
        count(200, 40, 10),
    ]);
    let (a, b, c) = (Some([2, 100, 10]), Some([5, 30, 10]), Some([7, 40, 10]));
    assert_eq!(spent(&f), [None, a, None, None, b, None, c]);
}

#[test]
fn a_helper_has_none_of_its_parents_tokens() {
    let f = new(&[meta(json!({"subagent_history_start_ordinal": 3,
            "parent_thread_id": "p", "multi_agent_version": "v2"}))]);
    let copied = [asks("Go."), says("Mine."), count(110, 100, 10)];
    let own = [says("I dig."), count(110, 100, 10), count(230, 110, 10)];
    for (n, mut row) in copied.into_iter().chain(own).enumerate() {
        row["ordinal"] = json!(n);
        f.add(row);
    }
    assert_eq!(rows(&f), ["message Assistant: I dig."]);
    assert_eq!(spent(&f), [Some([1, 110, 10])]);
}

/// Codex also writes the number of each request with the response's own id. That record is
/// not read, as only the newest versions have it; here both must say the same.
#[test]
fn the_recorded_session_has_the_tokens_of_every_response() {
    let f = told("codex");
    let spent = spent(&f);
    let steps: Vec<_> = (f.get(json!({"limit": 256}))["nodes"]
        .as_array()
        .unwrap()
        .iter())
    .filter(|n| n["step"] == n["id"])
    .map(|n| spent[n["id"].as_u64().unwrap() as usize - 1])
    .collect();
    let file = fs::read_to_string(&f.file).unwrap();
    let requests = (file.lines()).filter_map(|l| serde_json::from_str::<Value>(l).ok());
    let mut requests: Vec<_> = requests
        .filter(|r| r["type"] == "token_usage_record")
        .map(|r| ["input_tokens", "output_tokens"].map(|n| r["payload"]["usage"][n].as_u64()))
        .collect();
    // The one that wrote the summary has no row.
    requests.remove(10);
    let steps: Vec<_> = (steps.iter().flatten())
        .map(|[_, input, output]| [Some(*input), Some(*output)])
        .collect();
    assert_eq!(steps, requests);
    assert!(steps.len() > 11);
}

#[test]
fn the_recorded_session_reads_as_it_went() {
    let f = told("codex");
    let rows = rows(&f);
    let from = |n: usize| rows[n - 1..].iter().map(String::as_str);
    // The words of the compaction are no answer, and it stands once.
    assert_eq!(
        rows.iter()
            .filter(|r| r.starts_with("note Compacted"))
            .count(),
        1
    );
    assert_eq!(rows.iter().filter(|r| r.starts_with("message")).count(), 6);
    // The command ran on and its end is the last line of the file: no row in the last turn.
    assert_eq!(
        Vec::from_iter(from(26)),
        [
            "turn You: Wait a minute, then say hello.",
            "message Assistant: I wait now. <26",
            "tool exec_command: sleep 60 [run stopped] <26",
            "result Stopped: Stopped <28",
            "note Interrupted: Interrupted <26",
            "turn You: Never mind. Is everything done?",
            "message Assistant: Yes, everything is done. <31",
        ]
    );
    let page = f.get(json!({"limit": 256}));
    assert_eq!(page["nodes"][25]["did"]["failed"], 0);
    assert_eq!(
        page["agent"]["doing"]["summary"],
        "Yes, everything is done."
    );
}

#[test]
fn the_recorded_helper_begins_with_its_task() {
    let f = told("codex");
    let page = f.get(json!({"agent": "01a2b84d-506e-7f31-bc6e-2ef5bf12d9e5", "limit": 256}));
    let first = &page["nodes"][0];
    assert_eq!(page["agent"]["name"], "readme");
    assert_eq!(page["agent"]["state"], "done");
    assert_eq!(first["note"], "task");
    // Its task is not kept in readable words, so the name of it is what is known.
    assert_eq!(first["summary"], "readme");
    assert!(!page.to_string().contains("one line that says"));
    assert!(!page.to_string().contains("Interrupted"));
    assert_eq!(page["total"], 6);
}

#[test]
#[ignore = "manual measurement of a large history; run this test alone in an optimized build"]
fn measure_a_large_history() {
    let f = Fixture::new("codex");
    let mut file = std::io::BufWriter::new(fs::File::create(&f.file).unwrap());
    let mut write =
        |row: Value| std::io::Write::write_all(&mut file, format!("{row}\n").as_bytes()).unwrap();
    let (text, picture) = ("a line of output\n".repeat(400), "iVBORw0K".repeat(375_000));
    write(meta(json!({})));
    for turn in 0..200 {
        write(event(
            json!({"type": "task_started", "turn_id": format!("t{turn}")}),
        ));
        write(asks("Look at every file."));
        for n in 0..60 {
            let (id, command) = (format!("c{turn}-{n}"), format!("cat file-{n}"));
            write(line(
                "response_item",
                json!({"type": "reasoning", "summary": [], "encrypted_content": "x".repeat(2000)}),
            ));
            write(cell(
                &id,
                &format!(
                    "const r = await tools.exec_command({{\"cmd\":\"{command}\"}});\ntext(r);"
                ),
            ));
            write(ran(&format!("exec-{id}"), &command, &text, 0));
            write(cell_done(&id, "Script completed", &[&text]));
        }
        let mut seen = cell_done("none", "Script completed", &[]);
        seen["payload"]["output"][0] =
            json!({"type": "input_image", "image_url": format!("data:image/png;base64,{picture}")});
        write(seen);
        write(event(
            json!({"type": "task_complete", "turn_id": format!("t{turn}")}),
        ));
    }
    drop(file);
    let bytes = f.file.metadata().unwrap().len() as f64;
    let start = std::time::Instant::now();
    let total = f.get(json!({}))["total"].clone();
    let took = start.elapsed();
    println!(
        "{:.0} MB, {total} rows, first page in {took:?}: {:.0} MB/s",
        bytes / 1e6,
        bytes / 1e6 / took.as_secs_f64()
    );
}

/// The mix of records is that of the 3.9 million that were counted, by type. Their sizes
/// were not counted: those here are of the recorded session, and such that all together have
/// the size that was.
#[test]
#[ignore = "manual measurement of a very large thread; run this test alone in an optimized build"]
fn measure_a_very_large_thread() {
    let f = Fixture::new("codex");
    let mut file = std::io::BufWriter::new(fs::File::create(&f.file).unwrap());
    let mut sizes = std::collections::BTreeMap::<String, (usize, usize)>::new();
    let mut write = |row: Value| {
        let text = format!("{row}\n");
        let name = format!("{} {}", row["type"], row["payload"]["type"]);
        let (n, bytes) = sizes.entry(name).or_default();
        (*n, *bytes) = (*n + 1, *bytes + text.len());
        std::io::Write::write_all(&mut file, text.as_bytes()).unwrap();
    };
    let words = |n: usize| "a \"line\" of output\n".repeat(n / 20);
    let sealed = |n: usize| "gAAAAABn".repeat(n / 8);
    let usage = |n: usize| {
        json!({"input_tokens": n * 97, "cached_input_tokens": n * 90,
        "cache_write_input_tokens": 0, "output_tokens": 119, "reasoning_output_tokens": 0,
        "total_tokens": n * 97 + 119})
    };
    let window = |minutes: u64| {
        json!({"used_percent": 41.0, "window_minutes": minutes,
        "resets_at": 1_798_300_000})
    };
    let history: Vec<Value> = (0..5)
        .map(|_| asks(&words(1000))["payload"].clone())
        .chain([json!({"type": "compaction", "encrypted_content": sealed(54_000)})])
        .collect();
    write(meta(json!({"base_instructions": {"text": words(15_000)}})));
    for step in 0..37_000 {
        // How many records of a type come with this call.
        let of = |per_1000: usize| 0..((step + 1) * per_1000 / 1000 - step * per_1000 / 1000);
        let (turn, id) = (format!("t{}", step / 16), format!("c{step}"));
        if step % 16 == 0 {
            write(event(json!({"type": "task_started", "turn_id": turn})));
            write(line(
                "turn_context",
                json!({"turn_id": turn, "cwd": "/home/me/garden",
                "multi_agent_version": "v2", "user_instructions": words(2500)}),
            ));
            write(line(
                "world_state",
                json!({"full": true, "state": {"host_skills": {"body": words(5500)}}}),
            ));
            write(asks("Look at every file."));
        }
        for _ in of(1088) {
            write(line(
                "response_item",
                json!({"type": "reasoning", "id": "rs", "summary": [], "content": null,
                "encrypted_content": sealed(1800)}),
            ));
        }
        for _ in of(224) {
            write(says(&words(400)));
        }
        for _ in of(1279) {
            write(event(
                json!({"type": "agent_message", "message": words(400), "phase": "commentary"}),
            ));
        }
        let edits = step % 2 == 0;
        let command = format!("cat file-{step}");
        let patch = format!(
            "*** Begin Patch\n*** Update File: src/{step}.rs\n@@\n-{}\n+new\n*** End Patch",
            "old ".repeat(100)
        );
        write(cell(
            &id,
            &match edits {
                true => format!("text(await tools.apply_patch({}));", json!(patch)),
                false => format!(
                    "text(await tools.exec_command({{cmd:{}}}));",
                    json!(command)
                ),
            },
        ));
        for n in of(1570) {
            write(event(
                json!({"type": "patch_apply_end", "call_id": format!("exec-{step}-{n}"),
                "turn_id": turn, "stdout": "Success. Updated the following files:\nM src/a.rs\n",
                "stderr": "", "success": true, "status": "completed",
                "changes": {format!("/home/me/garden/src/{step}.rs"): {"type": "update",
                    "unified_diff": format!("@@ -1,2 +1,2 @@\n{}", "-    let value = older(first, 12);\n+    let value = newer(first, 12);\n".repeat(42)),
                    "move_path": null}}}),
            ));
        }
        write(cell_done(&id, "Script completed", &[&words(4300)]));
        for n in of(185) {
            let id = format!("f{step}-{n}");
            write(function(&id, "exec_command", json!({"cmd": command})));
            write(output(&id, &words(4300)));
        }
        for n in of(604) {
            write(event(
                json!({"type": "sub_agent_activity", "event_id": format!("e{step}-{n}"),
                "agent_thread_id": "none", "agent_path": "/root/reader", "kind": "interacted",
                "occurred_at_ms": 1_798_300_000_000_u64}),
            ));
        }
        for n in of(14_374) {
            write(event(json!({"type": "token_count", "info": {
                "total_token_usage": usage(step * 14 + n), "last_token_usage": usage(1000 + n),
                "model_context_window": 258_400},
                "rate_limits": {"limit_id": "codex", "limit_name": null,
                "primary": window(300), "secondary": window(10_080), "credits": null,
                "individual_limit": null, "plan_type": "pro",
                "rate_limit_reached_type": null}})));
        }
        for _ in of(68) {
            write(line(
                "compacted",
                json!({"message": "", "replacement_history": history}),
            ));
            write(event(json!({"type": "context_compacted"})));
        }
        if step % 16 == 15 {
            write(event(json!({"type": "task_complete", "turn_id": turn})));
        }
    }
    drop(file);
    for (name, (n, bytes)) in sizes {
        println!(
            "{n:>8} of {:>6} bytes, {:>4} MB: {name}",
            bytes / n,
            bytes / 1_000_000
        );
    }
    // The machine is seldom at rest, so what counts is the time of the processor.
    let spent = || {
        let stat = fs::read_to_string("/proc/self/stat").unwrap();
        let after = stat.rsplit_once(')').unwrap().1.split_whitespace();
        let ticks = after.skip(11).take(2).map(|n| n.parse::<u64>().unwrap());
        ticks.sum::<u64>() * 10
    };
    for _ in 0..5 {
        *f.reader.cache.lock().unwrap() = Default::default();
        let start = spent();
        let total = f.get(json!({}))["total"].clone();
        println!("{total} rows, first page in {} ms", spent() - start);
    }
}

#[test]
fn a_report_says_of_a_call_to_another_agent_what_the_tree_says() {
    let calls = [
        ("wait_agent", json!({}), "Wait for work in the background"),
        (
            "wait_agent",
            json!({"timeout_ms": 9}),
            "Wait for work in the background",
        ),
        (
            "spawn_agent",
            json!({"task_name": "dig", "message": "Dig the bed"}),
            "dig",
        ),
        (
            "send_message",
            json!({"target": "/root/dig", "message": "Dig deeper\nplease"}),
            "to dig: Dig deeper",
        ),
        (
            "followup_task",
            json!({"target": "dig", "message": "Look in /home/me/garden/a"}),
            "to dig: Look in a",
        ),
        (
            "interrupt_agent",
            json!({"target": "/root/dig"}),
            "target: /root/dig",
        ),
        ("list_agents", json!({}), "list_agents"),
    ];
    for (name, input, says) in calls {
        let mut row = function("c", name, input.clone());
        row["payload"]["namespace"] = json!("collaboration");
        let page = new(&[meta(json!({})), asks("Go"), row]).get(json!({}));
        let node = &page["nodes"][1];
        let shown = [&node["summary"], &node["label"]];
        let shown = shown
            .iter()
            .find_map(|v| v.as_str().filter(|s| !s.is_empty()));
        assert_eq!(shown, Some(says), "{name}");
        let name = format!("collaboration{name}");
        assert_eq!(record::headline(&name, &input, "/home/me/garden"), says);
    }
    // A report has the words also where they are encrypted, and does not say so.
    let sealed = json!({"target": "/root/dig", "message": "gAAAAABnmade_up-words=="});
    assert_eq!(
        record::headline("collaborationsend_message", &sealed, ""),
        "to dig"
    );
}

#[test]
fn a_call_to_another_agent_that_was_refused_has_failed() {
    let call = |id: &str, name: &str, input: Value| {
        let mut row = function(id, name, input);
        row["payload"]["namespace"] = json!("collaboration");
        row
    };
    let dig = || json!({"task_name": "dig", "message": "Dig"});
    let to = || json!({"target": "/root/dig", "message": "Dig"});
    let did = |id: &str, kind: &str| {
        item(json!({"type": "SubAgentActivity", "id": id, "kind": kind,
                    "agent_thread_id": CHILD, "agent_path": "/root/dig"}))
    };
    let f = new(&[
        meta(json!({})),
        asks("Go"),
        call("a", "spawn_agent", dig()),
        did("a", "started"),
        output("a", r#"{"task_name":"/root/dig"}"#),
        call("b", "spawn_agent", dig()),
        output("b", "agent path `/root/dig` already exists"),
        call("c", "send_message", to()),
        did("c", "interacted"),
        output("c", ""),
        call("d", "followup_task", to()),
        output("d", "no agent with this name"),
        call("e", "interrupt_agent", to()),
        output("e", r#"{"previous_status":"running"}"#),
        // A hook of the owner's can put words in the place of the answer.
        call("f", "send_message", to()),
        did("f", "interacted"),
        output("f", "Be brief."),
        // Words are no sign here: Codex does not tell when this one is done.
        call("g", "wait_agent", json!({})),
        output("g", "Look at the garden."),
        // It is not known how others answer.
        function("h", "spawn_agent", dig()),
        output("h", "It runs"),
        call("i", "send_message", to()),
        output("i", "aborted by user after 1.0s"),
    ]);
    let page = f.get(json!({"limit": 256}));
    let nodes = page["nodes"].as_array().unwrap();
    let calls = nodes.iter().filter(|n| n["kind"] == "tool");
    let states: Vec<&str> = calls.map(|n| n["state"].as_str().unwrap()).collect();
    assert_eq!(
        states,
        [
            "done", "failed", "done", "failed", "done", "done", "done", "done", "stopped"
        ]
    );
    let answers = nodes.iter().filter(|n| n["error"] == true);
    let answers: Vec<_> = answers.map(|n| (&n["label"], &n["summary"])).collect();
    assert_eq!(
        answers,
        [
            (
                &json!("Failed"),
                &json!("agent path `/root/dig` already exists")
            ),
            (&json!("Failed"), &json!("no agent with this name"))
        ]
    );
    assert_eq!(nodes[0]["errors"], 2);
    assert_eq!(nodes[0]["did"]["failed"], 2);
}

#[test]
fn what_is_there_only_encrypted_is_named_once_it_is_there() {
    let f = new(&[meta(json!({})), asks("Go")]);
    let lacks = |f: &Fixture| f.get(json!({}))["agent"]["lacks"].clone();
    let task =
        json!({"what": "task", "why": "The task of a helper is not saved in readable words."});
    let summary = json!({"what": "compaction",
                         "why": "The summary of a compaction is not saved in readable words."});
    // Words that can be read, words that are not there, and a message that is no task.
    let sealed = |id: &str, name: &str, input: Value| {
        let mut row = function(id, name, input);
        row["payload"]["encrypted_function_args"] = json!(["message"]);
        row
    };
    f.add(function(
        "a",
        "spawn_agent",
        json!({"task_name": "dig", "message": "Dig"}),
    ));
    f.add(sealed(
        "b",
        "send_message",
        json!({"target": "dig", "message": "gAAAA"}),
    ));
    let thought = json!({"type": "reasoning", "encrypted_content": "gAAAA"});
    let compacted = |message: &str, part: &Value| {
        line(
            "compacted",
            json!({"message": message, "replacement_history": [part]}),
        )
    };
    let made = json!({"type": "compaction", "encrypted_content": "gAAAA"});
    f.add(compacted("What was done", &made));
    f.add(compacted("", &thought));
    assert_eq!(lacks(&f), json!([]));
    f.add(sealed(
        "c",
        "spawn_agent",
        json!({"task_name": "sow", "message": "gAAAA"}),
    ));
    assert_eq!(lacks(&f), json!([task]));
    f.add(compacted("", &made));
    assert_eq!(lacks(&f), json!([task, summary]));
    // The helper's own history.
    let told = |part: Value| {
        let head = "Message Type: NEW_TASK\nTask name: /root/dig\nSender: /root\nPayload:\n";
        line(
            "response_item",
            json!({"type": "agent_message", "author": "/root", "recipient": "/root/dig",
                   "content": [{"type": "input_text", "text": head}, part]}),
        )
    };
    let own = |part: Value| {
        let f = new(&[meta(json!({})), told(part)]);
        assert_eq!(f.get(json!({}))["nodes"][0]["note"], "task");
        lacks(&f)
    };
    assert_eq!(own(json!({"type": "input_text", "text": "Dig"})), json!([]));
    assert_eq!(
        own(json!({"type": "encrypted_content", "encrypted_content": "gAAAA"})),
        json!([task])
    );
}
