use std::os::unix::fs::MetadataExt;

use serde_json::json;
use tempfile::TempDir;

use super::*;

const HOST: &str = "devbox";
const T0: u64 = 1_763_300_000_000;
/// The clock of the server as the events arrive; they are dated from `T0` to it.
const NOW: u64 = T0 + 60_000;
const PID: u64 = 4242;
const START: u64 = 98_765_432;

struct Fx {
    dir: TempDir,
    proc_root: PathBuf,
    reg: Registry,
}

fn fx() -> Fx {
    let dir = tempfile::tempdir().unwrap();
    let proc_root = dir.path().join("proc");
    fs::create_dir(&proc_root).unwrap();
    let reg = Registry::load(dir.path(), HOST, &proc_root, T0, Default::default());
    Fx {
        dir,
        proc_root,
        reg,
    }
}

impl Fx {
    fn reload(&self, now: u64) -> Registry {
        Registry::load(
            self.dir.path(),
            HOST,
            &self.proc_root,
            now,
            Default::default(),
        )
    }

    /// A process `pid` started at `start`, in the fake `/proc`.
    fn process(&self, pid: u64, start: u64) {
        let dir = self.proc_root.join(pid.to_string());
        fs::create_dir_all(&dir).unwrap();
        let fields: Vec<String> = (4..22).map(|n| n.to_string()).collect();
        let stat = format!("{pid} (a) b) (c) S {} {start} 23 24\n", fields.join(" "));
        fs::write(dir.join("stat"), stat).unwrap();
    }
}

/// A claude hook event of session `sid` at `at`, from pid [`PID`].
fn claude(sid: &str, at: u64, hook: &str, extra: Value) -> Value {
    let mut payload = json!({
        "session_id": sid,
        "transcript_path": "/home/alice/.claude/projects/x/s.jsonl",
        "cwd": "/home/alice/proj/x/src",
        "hook_event_name": hook,
    });
    payload
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    json!({
        "harness": "claude", "at": at, "pid": PID, "pidStart": START,
        "projectRoot": "/home/alice/proj/x", "payload": payload,
    })
}

fn edit() -> Value {
    json!({"tool_name": "Edit", "tool_input": {"file_path": "/home/alice/proj/x/a.rs"}})
}

fn by_key(reg: &Registry, key: &str) -> ObservedSession {
    reg.list()
        .into_iter()
        .find(|s| s.key == key)
        .unwrap_or_else(|| panic!("no record {key}"))
}

fn top(reg: &Registry) -> ObservedSession {
    by_key(reg, "devbox/claude/s1")
}

fn feed(reg: &Registry, events: &[(&str, Value)]) {
    for (i, (hook, extra)) in events.iter().enumerate() {
        let ev = claude("s1", T0 + i as u64, hook, extra.clone());
        reg.ingest(HOST, ev, NOW).unwrap();
    }
}

/// Hook events by name, with their fields beyond the common ones.
type Events = Vec<(&'static str, Value)>;

/// The extra fields of a `Stop` that left `tasks`, each `(id, type)`, running.
fn left(tasks: &[(&str, &str)]) -> Value {
    let tasks: Vec<Value> = (tasks.iter())
        .map(|(id, kind)| {
            json!({"id": id, "type": kind, "status": "running",
                   "description": format!("about {id}"), "command": "SECRET=1 make"})
        })
        .collect();
    json!({"background_tasks": tasks})
}

#[test]
fn state_table() {
    use State::*;
    let none = || json!({});
    let prompt = || ("UserPromptSubmit", json!({"prompt": "go"}));
    let waiting = || ("Stop", left(&[("b1", "shell")]));
    let rows: Vec<(&str, Events, State)> = vec![
        ("started", vec![("SessionStart", none())], Idle),
        ("prompted", vec![prompt()], Running),
        ("in a tool", vec![prompt(), ("PreToolUse", edit())], Running),
        (
            "asking permission",
            vec![prompt(), ("PermissionRequest", edit())],
            WaitingPermission,
        ),
        (
            "permission prompt notification",
            vec![
                prompt(),
                (
                    "Notification",
                    json!({"message": "m", "notification_type": "permission_prompt"}),
                ),
            ],
            WaitingPermission,
        ),
        (
            "asking a question",
            vec![
                prompt(),
                (
                    "Notification",
                    json!({"message": "m", "notification_type": "elicitation_dialog"}),
                ),
            ],
            WaitingInput,
        ),
        (
            "permission granted",
            vec![
                prompt(),
                ("PermissionRequest", edit()),
                ("PostToolUse", edit()),
            ],
            Running,
        ),
        ("turn over", vec![prompt(), ("Stop", none())], Done),
        (
            "turn over, nothing in the background",
            vec![prompt(), ("Stop", left(&[]))],
            Done,
        ),
        (
            "turn over, work in the background",
            vec![prompt(), waiting()],
            Background,
        ),
        (
            "idle notification keeps waiting on the work",
            vec![
                prompt(),
                waiting(),
                (
                    "Notification",
                    json!({"message": "m", "notification_type": "idle_prompt"}),
                ),
            ],
            Background,
        ),
        (
            "asking permission comes before the work",
            vec![prompt(), waiting(), ("PermissionRequest", edit())],
            WaitingPermission,
        ),
        (
            "next prompt while the work runs",
            vec![prompt(), waiting(), prompt()],
            Running,
        ),
        (
            "woken without a prompt",
            vec![prompt(), waiting(), ("PreToolUse", edit())],
            Running,
        ),
        (
            "next stop without the work",
            vec![prompt(), waiting(), ("Stop", left(&[]))],
            Done,
        ),
        (
            "ended while the work runs",
            vec![prompt(), waiting(), ("SessionEnd", none())],
            Exited,
        ),
        (
            "next prompt",
            vec![prompt(), ("Stop", none()), prompt()],
            Running,
        ),
        (
            "idle notification keeps done",
            vec![
                prompt(),
                ("Stop", none()),
                (
                    "Notification",
                    json!({"message": "m", "notification_type": "idle_prompt"}),
                ),
            ],
            Done,
        ),
        (
            "ended while asking",
            vec![
                prompt(),
                ("PermissionRequest", edit()),
                ("SessionEnd", json!({"reason": "other"})),
            ],
            Exited,
        ),
        (
            "revived by a note after an end",
            vec![
                prompt(),
                ("PreToolUse", edit()),
                ("SessionEnd", json!({"reason": "other"})),
                ("PreCompact", none()),
            ],
            Idle,
        ),
    ];
    for (name, events, want) in rows {
        let f = fx();
        feed(&f.reg, &events);
        assert_eq!(top(&f.reg).state, want, "{name}");
    }
}

#[test]
fn background_work_is_kept_as_the_last_stop_told_it() {
    let f = fx();
    let send =
        |at: u64, hook: &str, extra: Value| f.reg.ingest(HOST, claude("s1", at, hook, extra), NOW);
    send(T0, "Stop", left(&[("b1", "shell"), ("a1", "subagent")])).unwrap();
    let task = |kind: &str, id: &str, since: u64| BackgroundTask {
        kind: kind.into(),
        description: Some(format!("about {id}")),
        since,
    };
    let s = top(&f.reg);
    let want = Background {
        at: T0,
        agents_only: false,
        total: 2,
        tasks: vec![task("shell", "b1", T0), task("subagent", "a1", T0)],
    };
    assert_eq!(s.background, Some(want));
    let v = serde_json::to_value(&s).unwrap();
    assert_eq!(v["state"], "background");
    assert_eq!(v["background"]["agentsOnly"], false);
    assert_eq!(v["background"]["tasks"][0]["type"], "shell");
    assert!(!v.to_string().contains("SECRET"));

    // A new turn hides it; the next stop still knows how long the task has been there.
    send(T0 + 1, "UserPromptSubmit", json!({"prompt": "go on"})).unwrap();
    assert_eq!(top(&f.reg).background, None);
    let agents = left(&[("a1", "subagent"), ("w1", "workflow")]);
    send(T0 + 2, "Stop", agents).unwrap();
    let want = Background {
        at: T0 + 2,
        agents_only: true,
        total: 2,
        tasks: vec![task("subagent", "a1", T0), task("workflow", "w1", T0 + 2)],
    };
    assert_eq!(top(&f.reg).background, Some(want.clone()));

    // It survives a restart, and a file from before it existed still loads.
    f.process(PID, START);
    f.reg.save().unwrap();
    let again = f.reload(T0 + 3);
    assert_eq!(top(&again).background, Some(want));
    assert_eq!(top(&again).state, State::Background);
    let path = f.dir.path().join(FILE);
    let mut file: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let old = file["sessions"][0].as_object_mut().unwrap();
    assert!(old.remove("background").is_some() && old.remove("backgroundSeen").is_some());
    old["state"] = json!("done");
    fs::write(&path, file.to_string()).unwrap();
    assert_eq!(top(&f.reload(T0 + 3)).state, State::Done);

    // The same session in another process: the work went with the old one.
    let mut resumed = claude("s1", T0 + 4, "SessionStart", json!({"source": "resume"}));
    resumed["pid"] = json!(PID + 1);
    f.reg.ingest(HOST, resumed, NOW).unwrap();
    assert_eq!(top(&f.reg).background, None);
    assert_eq!(top(&f.reg).state, State::Done);

    // At most OBS_BACKGROUND are kept, and the number of all.
    let ids: Vec<String> = (0..50).map(|i| format!("w{i}")).collect();
    let many: Vec<(&str, &str)> = ids.iter().map(|id| (id.as_str(), "workflow")).collect();
    send(T0 + 5, "Stop", left(&many)).unwrap();
    let b = top(&f.reg).background.unwrap();
    assert_eq!((b.total, b.tasks.len()), (50, OBS_BACKGROUND));

    // One that was not shown keeps its age when it is.
    send(T0 + 6, "Stop", left(&many[OBS_BACKGROUND..])).unwrap();
    let b = top(&f.reg).background.unwrap();
    assert!(b.tasks.iter().all(|t| t.since == T0 + 5), "{b:?}");
    // The ages known are bounded too.
    let ids: Vec<String> = (0..300).map(|i| format!("m{i}")).collect();
    let many: Vec<(&str, &str)> = ids.iter().map(|id| (id.as_str(), "shell")).collect();
    send(T0 + 7, "Stop", left(&many)).unwrap();
    f.reg.save().unwrap();
    let file: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let seen = file["sessions"][0]["backgroundSeen"].as_object().unwrap();
    assert_eq!(seen.len(), OBS_BACKGROUND_SEEN);
}

#[test]
fn fold_fills_the_record() {
    let f = fx();
    feed(
        &f.reg,
        &[
            (
                "SessionStart",
                json!({"source": "startup", "model": "claude-opus-4-1"}),
            ),
            (
                "UserPromptSubmit",
                json!({"prompt": "\n  Fix the test  \nplease"}),
            ),
            ("PreToolUse", edit()),
            (
                "PostToolUseFailure",
                json!({"tool_name": "Edit", "error": "nope"}),
            ),
            ("PreToolUse", edit()),
            ("PostToolUse", edit()),
            ("Stop", json!({"last_assistant_message": "Fixed."})),
        ],
    );
    let s = top(&f.reg);
    assert_eq!(s.id, id_of("devbox/claude/s1"));
    assert!(s.id.starts_with("o_") && s.id.len() == 18);
    assert_eq!(s.host, HOST);
    assert_eq!(s.project, "x");
    assert_eq!(s.cwd.as_deref(), Some("/home/alice/proj/x/src"));
    assert_eq!(s.model.as_deref(), Some("claude-opus-4-1"));
    assert_eq!(s.pid, Some(PID as u32));
    assert_eq!(s.title, "Fix the test");
    assert_eq!(s.last_prompt.as_deref(), Some("\n  Fix the test  \nplease"));
    assert_eq!(s.last_message.as_deref(), Some("Fixed."));
    assert_eq!(s.tool, None);
    assert_eq!((s.started_at, s.last_at), (T0, T0 + 6));
    assert_eq!(
        s.counts,
        Counts {
            events: 7,
            prompts: 1,
            tools: 2,
            tool_failures: 1,
            subagents: 0
        }
    );
    let kinds: Vec<ObsKind> = s.tail.iter().map(|t| t.kind).collect();
    use ObsKind::*;
    assert_eq!(
        kinds,
        [
            Start, Prompt, ToolStart, ToolFail, ToolStart, ToolEnd, TurnEnd
        ]
    );
    // The wire form is camelCase with the §3.4.6 state names.
    let v = serde_json::to_value(&s).unwrap();
    assert_eq!(v["state"], "done");
    assert_eq!(v["counts"]["toolFailures"], 1);
    assert!(v.get("pidStart").is_none() && v.get("turn").is_none());
}

#[test]
fn titles() {
    let f = fx();
    feed(&f.reg, &[("SessionStart", json!({}))]);
    assert_eq!(top(&f.reg).title, "claude · x");
    feed(&f.reg, &[("UserPromptSubmit", json!({"prompt": " \n"}))]);
    assert_eq!(top(&f.reg).title, "claude · x");
    let long = "é".repeat(100);
    feed(&f.reg, &[("UserPromptSubmit", json!({"prompt": long}))]);
    let title = top(&f.reg).title;
    assert!(title.len() <= 120 && title.ends_with('…'), "{title}");
    assert_eq!(title, format!("{}…", "é".repeat(58)));
    feed(&f.reg, &[("UserPromptSubmit", json!({"prompt": "later"}))]);
    assert_eq!(top(&f.reg).title, title);
    let text = "😀".repeat(1000);
    feed(&f.reg, &[("UserPromptSubmit", json!({"prompt": text}))]);
    let last = top(&f.reg).last_prompt.unwrap();
    assert!(last.len() <= OBS_TEXT_MAX && last.ends_with('…'));
    assert!(top(&f.reg).tail.iter().all(|t| t.text.len() <= 240));
}

#[test]
fn pending_is_cleared_by_later_events_but_notes_and_permissions() {
    let f = fx();
    let pending = |reg: &Registry| top(reg).pending.map(|p| (p.kind, p.tool, p.message));
    feed(
        &f.reg,
        &[
            ("UserPromptSubmit", json!({"prompt": "go"})),
            ("PermissionRequest", edit()),
        ],
    );
    let edit_pending = Some((PendingKind::Permission, Some("Edit".to_owned()), None));
    assert_eq!(pending(&f.reg), edit_pending);
    // A permission prompt notification while something is pending is only a note.
    feed(
        &f.reg,
        &[(
            "Notification",
            json!({"message": "needs you", "notification_type": "permission_prompt"}),
        )],
    );
    assert_eq!(pending(&f.reg), edit_pending);
    assert_eq!(top(&f.reg).tail.last().unwrap().kind, ObsKind::Note);
    feed(&f.reg, &[("PreCompact", json!({"trigger": "auto"}))]);
    assert_eq!(pending(&f.reg), edit_pending);
    feed(&f.reg, &[("PostToolUse", edit())]);
    assert_eq!(pending(&f.reg), None);
    // With nothing pending it is a permission of its own.
    feed(
        &f.reg,
        &[(
            "Notification",
            json!({"message": "needs you", "notification_type": "permission_prompt"}),
        )],
    );
    assert_eq!(
        pending(&f.reg),
        Some((PendingKind::Permission, None, Some("needs you".to_owned())))
    );
    // A subagent's event leaves the parent's pending alone.
    feed(
        &f.reg,
        &[("PreToolUse", json!({"agent_id": "a1", "tool_name": "Read"}))],
    );
    assert!(pending(&f.reg).is_some());
    feed(&f.reg, &[("Stop", json!({}))]);
    assert_eq!(pending(&f.reg), None);

    // A neutral permission_done clears it.
    let pi = |kind: &str| json!({"harness": "pi", "payload": {"session_id": "p", "kind": kind, "text": "ok?"}});
    f.reg.ingest(HOST, pi("permission"), NOW).unwrap();
    assert_eq!(
        by_key(&f.reg, "devbox/pi/p").state,
        State::WaitingPermission
    );
    f.reg.ingest(HOST, pi("permission_done"), NOW).unwrap();
    assert_eq!(by_key(&f.reg, "devbox/pi/p").pending, None);
}

/// A tool call of claude: `tool` run on `input`, with the id `id` where the hook has one.
fn on(tool: &str, input: &str, id: Option<&str>) -> Value {
    let mut call = json!({"tool_name": tool, "tool_input": {"command": input}});
    if let Some(id) = id {
        call["tool_use_id"] = json!(id);
    }
    call
}

/// What the session asks its owner now.
fn asked(reg: &Registry) -> Option<String> {
    top(reg).pending.map(|p| p.input.unwrap_or_default())
}

#[test]
fn a_question_stays_while_other_calls_go_on() {
    let f = fx();
    feed(
        &f.reg,
        &[
            ("UserPromptSubmit", json!({"prompt": "go"})),
            ("PreToolUse", on("Bash", "ls", Some("a"))),
            ("PreToolUse", on("Bash", "rm x", Some("b"))),
            ("PermissionRequest", on("Bash", "rm x", None)),
        ],
    );
    let still = |hook: &str, call: Value| {
        feed(&f.reg, &[(hook, call)]);
        let s = top(&f.reg);
        assert_eq!(s.state, State::WaitingPermission, "after {hook}");
        assert_eq!(asked(&f.reg).as_deref(), Some("rm x"), "after {hook}");
    };
    still("PostToolUse", on("Bash", "ls", Some("a")));
    still("PreToolUse", on("Read", "y", Some("c")));
    still("PostToolUseFailure", on("Read", "y", Some("c")));
    still("PermissionDenied", on("Bash", "ls", Some("d")));
    // The call that asked has run, whatever its input became.
    feed(&f.reg, &[("PostToolUse", on("Bash", "rm -i x", Some("b")))]);
    assert_eq!(asked(&f.reg), None);
}

#[test]
fn questions_of_calls_that_run_together_are_answered_one_by_one() {
    let f = fx();
    feed(
        &f.reg,
        &[
            ("UserPromptSubmit", json!({"prompt": "go"})),
            ("PreToolUse", on("Bash", "rm x", Some("a"))),
            ("PreToolUse", on("Bash", "rm y", Some("b"))),
            ("PermissionRequest", on("Bash", "rm x", None)),
            ("PermissionRequest", on("Bash", "rm y", None)),
        ],
    );
    assert_eq!(asked(&f.reg).as_deref(), Some("rm y"));
    // What is asked outlives a restart.
    f.process(PID, START);
    f.reg.save().unwrap();
    let reg = f.reload(NOW);
    feed(&reg, &[("PostToolUse", on("Bash", "rm y", Some("b")))]);
    assert_eq!(asked(&reg).as_deref(), Some("rm x"));
    feed(&reg, &[("PermissionDenied", on("Bash", "rm x", Some("a")))]);
    assert_eq!(asked(&reg), None);
}

#[test]
fn a_question_whose_call_is_not_known_goes_with_that_very_call() {
    let f = fx();
    let ask = || ("PermissionRequest", on("Bash", "rm x", None));
    feed(&f.reg, &[ask()]);
    feed(&f.reg, &[("PostToolUse", on("Read", "rm x", Some("a")))]);
    feed(&f.reg, &[("PostToolUse", on("Bash", "ls", Some("b")))]);
    feed(&f.reg, &[("PostToolUse", json!({"tool_name": "Bash"}))]);
    assert!(asked(&f.reg).is_some());
    feed(&f.reg, &[("PostToolUse", on("Bash", "rm x", Some("c")))]);
    assert_eq!(asked(&f.reg), None);
    // Two calls alike: one of them can still be waiting.
    feed(
        &f.reg,
        &[
            ("PreToolUse", on("Bash", "rm x", Some("d"))),
            ("PreToolUse", on("Bash", "rm x", Some("e"))),
            ask(),
            ("PostToolUse", on("Bash", "rm x", Some("d"))),
        ],
    );
    assert!(asked(&f.reg).is_some());
    feed(&f.reg, &[("PostToolUse", on("Bash", "rm x", Some("e")))]);
    assert_eq!(asked(&f.reg), None);
    // The end of the turn, a new prompt and the end of the session answer all.
    for (hook, extra) in [
        ("Stop", json!({})),
        ("UserPromptSubmit", json!({"prompt": "go"})),
        ("SessionEnd", json!({})),
    ] {
        feed(&f.reg, &[ask(), (hook, extra)]);
        assert_eq!(asked(&f.reg), None, "after {hook}");
        feed(&f.reg, &[("PostToolUse", on("Read", "y", None))]);
        assert_eq!(asked(&f.reg), None, "after {hook}, later");
    }
}

#[test]
fn a_permission_does_not_hide_a_question() {
    let f = fx();
    feed(
        &f.reg,
        &[
            (
                "Notification",
                json!({"message": "which one?", "notification_type": "elicitation_dialog"}),
            ),
            ("PermissionRequest", on("Bash", "rm x", None)),
        ],
    );
    let s = top(&f.reg);
    assert_eq!(s.state, State::WaitingInput);
    assert_eq!(s.pending.unwrap().message.as_deref(), Some("which one?"));
    // The next event answers the question. The permission is still open.
    feed(&f.reg, &[("PreToolUse", on("Read", "y", Some("a")))]);
    assert_eq!(top(&f.reg).state, State::WaitingPermission);
    assert_eq!(asked(&f.reg).as_deref(), Some("rm x"));
}

#[test]
fn subagent_events_go_to_the_subagent_record() {
    let f = fx();
    feed(
        &f.reg,
        &[
            ("UserPromptSubmit", json!({"prompt": "go"})),
            (
                "SubagentStart",
                json!({"agent_id": "a1", "agent_type": "general-purpose"}),
            ),
            (
                "PreToolUse",
                json!({"agent_id": "a1", "agent_type": "general-purpose", "tool_name": "Grep", "tool_input": {"pattern": "fn main"}}),
            ),
        ],
    );
    let parent = top(&f.reg);
    let sub = by_key(&f.reg, "devbox/claude/s1/a1");
    assert_eq!(sub.parent.as_deref(), Some(parent.id.as_str()));
    assert_eq!(sub.session_id, "s1");
    assert_eq!(sub.title, "general-purpose");
    assert_eq!(sub.state, State::Running);
    assert_eq!(sub.tool.as_ref().unwrap().input.as_deref(), Some("fn main"));
    assert_eq!(sub.counts.events, 2);
    assert_eq!(parent.counts.events, 1);
    assert_eq!(parent.counts.subagents, 1);
    assert_eq!(parent.last_at, T0 + 2);
    assert_eq!(parent.tool, None);

    feed(
        &f.reg,
        &[(
            "SubagentStop",
            json!({"agent_id": "a1", "agent_type": "general-purpose", "last_assistant_message": "3 hits"}),
        )],
    );
    let sub = by_key(&f.reg, "devbox/claude/s1/a1");
    assert_eq!(sub.end_reason, Some(EndReason::SessionEnd));
    assert_eq!(sub.last_message.as_deref(), Some("3 hits"));
    assert!(top(&f.reg).ended_at.is_none());

    // A session that has a reported parent still ends its own subagents.
    feed(
        &f.reg,
        &[(
            "SubagentStart",
            json!({"agent_id": "a2", "agent_type": "x"}),
        )],
    );
    let mut end = claude("s1", T0 + 5, "SessionEnd", json!({"reason": "other"}));
    end["parent"] = json!({"harness": "omp", "session_id": "launcher"});
    f.reg.ingest(HOST, end, NOW).unwrap();
    assert_eq!(top(&f.reg).parent, Some(id_of("devbox/omp/launcher")));
    let a1 = by_key(&f.reg, "devbox/claude/s1/a1");
    let a2 = by_key(&f.reg, "devbox/claude/s1/a2");
    assert_eq!(a1.end_reason, Some(EndReason::SessionEnd));
    assert_eq!(a2.end_reason, Some(EndReason::ParentEnded));
    assert_eq!(a2.ended_at, top(&f.reg).ended_at);
    assert_eq!(top(&f.reg).end_reason, Some(EndReason::SessionEnd));
}

#[test]
fn a_start_from_the_same_process_replaces_the_session() {
    let f = fx();
    let start = |sid: &str, pid: u64, pid_start: u64, host: &str| {
        let mut ev = claude(sid, T0, "SessionStart", json!({"source": "clear"}));
        ev["pid"] = json!(pid);
        ev["pidStart"] = json!(pid_start);
        ev["parent"] = json!({"harness": "omp", "session_id": "launcher"});
        f.reg.ingest(host, ev, NOW).unwrap();
    };
    start("s1", PID, START, HOST);
    feed(
        &f.reg,
        &[(
            "SubagentStart",
            json!({"agent_id": "a1", "agent_type": "x"}),
        )],
    );
    start("other-host", PID, START, "laptop");
    start("other-start", PID, START + 1, HOST);
    start("s2", PID, START, HOST);
    let s1 = top(&f.reg);
    assert_eq!(s1.end_reason, Some(EndReason::Replaced));
    assert_eq!(
        by_key(&f.reg, "devbox/claude/s1/a1").end_reason,
        Some(EndReason::ParentEnded)
    );
    for key in [
        "devbox/claude/s2",
        "laptop/claude/other-host",
        "devbox/claude/other-start",
    ] {
        assert!(by_key(&f.reg, key).ended_at.is_none(), "{key}");
    }
}

#[test]
fn a_replaced_session_that_reports_again_is_live() {
    let f = fx();
    let send = |sid: &str, at: u64, hook: &str| {
        f.reg
            .ingest(HOST, claude(sid, at, hook, json!({})), NOW)
            .unwrap();
    };
    send("s1", T0, "SessionStart");
    send("s2", T0 + 1, "SessionStart");
    assert_eq!(top(&f.reg).end_reason, Some(EndReason::Replaced));
    // Its own end comes late and changes nothing.
    send("s1", T0 + 2, "SessionEnd");
    let s1 = top(&f.reg);
    assert_eq!(
        (s1.end_reason, s1.ended_at),
        (Some(EndReason::Replaced), Some(T0 + 1))
    );
    send("s1", T0 + 3, "UserPromptSubmit");
    let s1 = top(&f.reg);
    assert_eq!((s1.end_reason, s1.state), (None, State::Running));
    assert_eq!(by_key(&f.reg, "devbox/claude/s2").ended_at, None);
}

/// The events of Codex 0.179.0 and 0.180.0-alpha.5, as both gave them to a hook: the app
/// (`codex app-server`) and the terminal each run all their threads in one process, a
/// start says "startup" for a new thread in both, and `SessionEnd` comes for each thread.
fn codex(sid: &str, at: u64, hook: &str, extra: Value) -> Value {
    let mut ev = claude(sid, at, hook, extra);
    ev["harness"] = json!("codex");
    ev
}

#[test]
fn codex_threads_in_one_process_live_side_by_side() {
    let f = fx();
    f.process(PID, START);
    let send = |sid: &str, at: u64, hook: &str, extra: Value| {
        f.reg
            .ingest(HOST, codex(sid, at, hook, extra), NOW)
            .unwrap();
    };
    let is = |sid: &str| {
        let s = by_key(&f.reg, &format!("devbox/codex/{sid}"));
        (s.state, s.end_reason)
    };
    let startup = || json!({"source": "startup"});
    send("long", T0, "SessionStart", startup());
    send(
        "long",
        T0 + 1,
        "UserPromptSubmit",
        json!({"prompt": "Build it"}),
    );
    send("second", T0 + 2, "SessionStart", startup());
    // The app asks for a title in a short thread of its own.
    let helper = json!({"source": "startup", "transcript_path": null});
    send("helper", T0 + 3, "SessionStart", helper);
    send(
        "helper",
        T0 + 4,
        "UserPromptSubmit",
        json!({"prompt": "A title", "transcript_path": null}),
    );
    assert_eq!(is("long"), (State::Running, None));
    assert_eq!(is("second"), (State::Idle, None));
    assert_eq!(is("helper"), (State::Running, None));

    send(
        "helper",
        T0 + 5,
        "SessionEnd",
        json!({"reason": "other", "transcript_path": null}),
    );
    send(
        "second",
        T0 + 6,
        "Stop",
        json!({"last_assistant_message": "Done."}),
    );
    f.reg.sweep(T0 + 7);
    assert!(f.reg.list().iter().all(|s| s.session_id != "helper"));
    assert_eq!(is("long"), (State::Running, None));
    assert_eq!(is("second"), (State::Done, None));

    // The app closes: a thread says so, or its process is gone.
    send("second", T0 + 8, "SessionEnd", json!({"reason": "other"}));
    assert_eq!(is("long"), (State::Running, None));
    fs::remove_dir_all(f.proc_root.join(PID.to_string())).unwrap();
    f.reg.sweep(T0 + 9);
    assert_eq!(is("second"), (State::Exited, Some(EndReason::SessionEnd)));
    assert_eq!(is("long"), (State::Exited, Some(EndReason::ProcessGone)));
}

#[test]
fn a_codex_thread_without_a_file_leaves_no_row_when_it_ends_without_a_tool() {
    let shell = || json!({"tool_name": "Bash", "tool_input": {"command": "ls"}});
    let worker = json!({"agent_id": "a1", "agent_type": "explorer"});
    let file = json!({"transcript_path": "/home/alice/.codex/sessions/s.jsonl"});
    let used = || ("PreToolUse", shell());
    // A call that is never reported as over, and more events than a record keeps.
    let long_ago = [used()]
        .into_iter()
        .chain((0..OBS_TAIL).map(|_| ("Stop", json!({}))));
    // The events between its prompt and its end, and whether its row stays.
    let rows: [(&str, Events, bool); 6] = [
        ("codex", vec![], false),
        ("codex", vec![used()], true),
        ("codex", long_ago.collect(), true),
        ("codex", vec![used(), ("PostToolUse", shell())], true),
        ("codex", vec![("SubagentStart", worker)], true),
        ("codex", vec![("Stop", file)], true),
    ];
    let other = [("claude", vec![], true)];
    for (harness, events, stays) in rows.into_iter().chain(other) {
        let f = fx();
        let send = |hook: &str, extra: &Value| {
            let mut ev = codex("s1", T0, hook, json!({"transcript_path": null}));
            ev["harness"] = json!(harness);
            let extra = extra.as_object().unwrap().clone();
            ev["payload"].as_object_mut().unwrap().extend(extra);
            f.reg.ingest(HOST, ev, NOW).unwrap();
        };
        let known = || f.reg.list().iter().any(|s| s.session_id == "s1");
        send("SessionStart", &json!({"source": "startup"}));
        send("UserPromptSubmit", &json!({"prompt": "A title"}));
        for (hook, extra) in &events {
            send(hook, extra);
        }
        assert!(known(), "{harness} {events:?} while it runs");
        send("SessionEnd", &json!({"reason": "other"}));
        assert_eq!(known(), stays, "{harness} {events:?}");
    }
}

#[test]
fn a_new_codex_session_in_a_terminal_leaves_the_end_of_the_old_one_to_codex() {
    for source in ["startup", "clear"] {
        let f = fx();
        let send = |sid: &str, at: u64, hook: &str, extra: Value| {
            f.reg
                .ingest(HOST, codex(sid, at, hook, extra), NOW)
                .unwrap();
        };
        let ended = |sid: &str| by_key(&f.reg, &format!("devbox/codex/{sid}")).end_reason;
        send("old", T0, "SessionStart", json!({"source": "startup"}));
        send("old", T0 + 1, "Stop", json!({}));
        send("new", T0 + 2, "SessionStart", json!({"source": source}));
        assert_eq!(ended("old"), None, "{source}");
        // A minute after the terminal left it.
        send("old", T0 + 60_000, "SessionEnd", json!({"reason": "other"}));
        assert_eq!(ended("old"), Some(EndReason::SessionEnd), "{source}");
        assert_eq!(ended("new"), None, "{source}");
        // Resumed in the same terminal.
        send(
            "old",
            T0 + 60_000,
            "SessionStart",
            json!({"source": "resume"}),
        );
        assert_eq!(ended("old"), None, "{source}");
    }
}

#[test]
fn sweep_checks_processes_of_its_own_host_only() {
    let f = fx();
    let at = |sid: &str, pid: u64, host: &str| {
        let mut ev = claude(sid, T0, "SessionStart", json!({}));
        ev["pid"] = json!(pid);
        f.reg.ingest(host, ev, NOW).unwrap();
    };
    f.process(100, START);
    f.process(101, START + 5);
    at("alive", 100, HOST);
    at("restarted", 101, HOST);
    at("gone", 102, HOST);
    at("elsewhere", 102, "laptop");
    let mut no_pid = claude("no-pid", T0, "SessionStart", json!({}));
    no_pid.as_object_mut().unwrap().remove("pid");
    f.reg.ingest(HOST, no_pid, NOW).unwrap();
    f.reg.sweep(T0 + 1);
    let reason = |key: &str| by_key(&f.reg, key).end_reason;
    assert_eq!(reason("devbox/claude/alive"), None);
    assert_eq!(
        reason("devbox/claude/restarted"),
        Some(EndReason::ProcessGone)
    );
    assert_eq!(reason("devbox/claude/gone"), Some(EndReason::ProcessGone));
    assert_eq!(reason("laptop/claude/elsewhere"), None);
    assert_eq!(reason("devbox/claude/no-pid"), None);
    assert_eq!(by_key(&f.reg, "devbox/claude/gone").ended_at, Some(T0 + 1));
}

#[test]
fn stat_start_time_survives_odd_command_names() {
    let rest: Vec<String> = (3..=21).map(|n| n.to_string()).collect();
    let rest = rest.join(" ");
    let rows = [
        (format!("1 (bash) {rest} 777 23"), Some(777)),
        (format!("1 (a) (b) ) {rest} 778 23"), Some(778)),
        (format!("1 (x y) {rest}"), None),
        ("garbage".to_owned(), None),
        (format!("1 (a) {rest} notanumber"), None),
    ];
    for (stat, want) in rows {
        assert_eq!(start_time(&stat), want, "{stat}");
    }
    // The kernel cuts a name at 15 bytes, which can be inside a letter.
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir(dir.path().join("1")).unwrap();
    let stat = [b"1 (bibliothek-pr\xc3) ", rest.as_bytes(), b" 777 23"].concat();
    fs::write(dir.path().join("1/stat"), stat).unwrap();
    assert!(!process_gone(dir.path(), 1, Some(777)));
    assert!(process_gone(dir.path(), 1, Some(778)));
}

#[test]
fn an_ended_record_comes_back_with_any_event_but_end() {
    let f = fx();
    feed(&f.reg, &[("SessionStart", json!({}))]);
    f.reg.sweep(T0 + 1);
    assert_eq!(top(&f.reg).end_reason, Some(EndReason::ProcessGone));
    feed(&f.reg, &[("SessionEnd", json!({}))]);
    let s = top(&f.reg);
    assert_eq!(
        (s.end_reason, s.ended_at),
        (Some(EndReason::ProcessGone), Some(T0 + 1))
    );
    feed(&f.reg, &[("UserPromptSubmit", json!({"prompt": "again"}))]);
    let s = top(&f.reg);
    assert_eq!((s.ended_at, s.end_reason), (None, None));
    assert_eq!(s.state, State::Running);
}

#[test]
fn silence_ends_and_the_ended_are_dropped_after_a_while() {
    let f = fx();
    let silent = OBS_SILENT_END.as_millis() as u64;
    let keep = OBS_ENDED_KEEP.as_millis() as u64;
    let mut ev = claude("s1", T0, "SessionStart", json!({}));
    ev.as_object_mut().unwrap().remove("pid");
    f.reg.ingest(HOST, ev, NOW).unwrap();
    f.reg.drain();
    f.reg.sweep(T0 + silent - 1);
    assert_eq!(top(&f.reg).ended_at, None);
    f.reg.sweep(T0 + silent);
    assert_eq!(top(&f.reg).end_reason, Some(EndReason::Silent));
    f.reg.sweep(T0 + silent + keep - 1);
    assert_eq!(f.reg.list().len(), 1);
    f.reg.drain();
    f.reg.sweep(T0 + silent + keep);
    assert!(f.reg.list().is_empty());
    let changes = f.reg.drain();
    assert!(
        matches!(&changes[..], [Change::Gone { id, key }] if *id == id_of(key) && key == "devbox/claude/s1")
    );
    // A clock far ahead or behind does not overflow.
    for at in [0, u64::MAX] {
        let mut ev = claude("skew", at, "SessionStart", json!({}));
        ev.as_object_mut().unwrap().remove("pid");
        f.reg.ingest(HOST, ev, NOW).unwrap();
        f.reg.sweep(T0);
        f.reg.sweep(u64::MAX);
    }
}

#[test]
fn eviction_takes_the_oldest_ended_then_the_quietest_live() {
    let f = fx();
    for i in 0..OBS_SESSIONS_MAX as u64 {
        let mut ev = claude(&format!("s{i}"), T0 + 10 + i, "SessionStart", json!({}));
        ev.as_object_mut().unwrap().remove("pid");
        f.reg.ingest(HOST, ev, NOW).unwrap();
    }
    for (sid, at) in [("s20", T0 + 900), ("s10", T0 + 901)] {
        f.reg
            .ingest(HOST, claude(sid, at, "SessionEnd", json!({})), NOW)
            .unwrap();
    }
    f.reg.drain();
    let mut gone = Vec::new();
    for i in 0..3 {
        let mut ev = claude(&format!("new{i}"), T0 + 1000, "SessionStart", json!({}));
        ev.as_object_mut().unwrap().remove("pid");
        f.reg.ingest(HOST, ev, NOW).unwrap();
        assert_eq!(f.reg.list().len(), OBS_SESSIONS_MAX);
        for c in f.reg.drain() {
            if let Change::Gone { key, .. } = c {
                gone.push(key);
            }
        }
    }
    assert_eq!(
        gone,
        ["devbox/claude/s20", "devbox/claude/s10", "devbox/claude/s0"]
    );
}

#[test]
fn a_host_that_floods_pushes_out_its_own_records() {
    let f = fx();
    let start = |host: &str, sid: &str, at: u64| {
        let ev =
            json!({"harness": "pi", "at": at, "payload": {"session_id": sid, "kind": "start"}});
        f.reg.ingest(host, ev, NOW).unwrap();
    };
    // The quietest records of all are the other hosts'.
    for i in 0..10 {
        start("quiet", &format!("q{i}"), T0 + i);
    }
    start("alone", "a", T0);
    for i in 0..2000 {
        start("loud", &format!("l{i}"), T0 + 100 + i);
    }
    let all = f.reg.list();
    let of = |host: &str| all.iter().filter(|s| s.host == host).count();
    assert_eq!(
        (of("quiet"), of("alone"), of("loud")),
        (10, 1, OBS_SESSIONS_MAX)
    );
    assert!(all.iter().any(|s| s.session_id == "l1999"));
}

#[test]
fn a_record_nobody_was_told_of_goes_without_a_word() {
    let f = fx();
    let start = |sid: &str, at: u64| {
        let ev =
            json!({"harness": "pi", "at": at, "payload": {"session_id": sid, "kind": "start"}});
        f.reg.ingest(HOST, ev, NOW).unwrap();
    };
    start("told", T0);
    assert_eq!(f.reg.drain().len(), 1);
    for i in 0..2000 {
        start(&format!("flood-{i}"), T0 + 1 + i);
    }
    let changes = f.reg.drain();
    let gone: Vec<&str> = changes
        .iter()
        .filter_map(|c| match c {
            Change::Gone { key, .. } => Some(key.as_str()),
            Change::Upsert(_) => None,
        })
        .collect();
    assert_eq!(gone, ["devbox/pi/told"]);
    assert_eq!(changes.len(), 1 + OBS_SESSIONS_MAX);
    // A listing tells of every record it holds.
    f.reg.list();
    start("one-more", T0 + 5000);
    assert_eq!(f.reg.drain().len(), 2);
}

#[test]
fn a_record_dropped_twice_between_drains_is_still_reported_gone() {
    let f = fx();
    let start = |sid: &str, at: u64| {
        let ev =
            json!({"harness": "pi", "at": at, "payload": {"session_id": sid, "kind": "start"}});
        f.reg.ingest(HOST, ev, NOW).unwrap();
    };
    start("x", T0);
    for i in 1..OBS_SESSIONS_MAX as u64 {
        start(&format!("s{i}"), T0 + i);
    }
    f.reg.drain();
    // Dropped for `y`, back as the quietest record again, and dropped for `z`.
    start("y", T0 + 1000);
    start("x", T0);
    start("z", T0 + 1001);
    let gone: Vec<String> = f
        .reg
        .drain()
        .into_iter()
        .filter_map(|c| match c {
            Change::Gone { key, .. } => Some(key),
            Change::Upsert(_) => None,
        })
        .collect();
    assert_eq!(gone, ["devbox/pi/s1", "devbox/pi/x"]);
}

#[test]
fn a_session_and_a_subagent_never_share_a_record() {
    let f = fx();
    let ev = |payload: Value| json!({"harness": "pi", "at": T0, "payload": payload});
    f.reg
        .ingest(HOST, ev(json!({"session_id": "s:a", "kind": "start"})), NOW)
        .unwrap();
    f.reg
        .ingest(
            HOST,
            ev(json!({"session_id": "s", "agent_id": "a", "kind": "end"})),
            NOW,
        )
        .unwrap();
    f.reg
        .ingest(
            HOST,
            ev(json!({"session_id": "s", "agent_id": "a:b", "kind": "start"})),
            NOW,
        )
        .unwrap();
    f.reg
        .ingest(
            HOST,
            ev(json!({"session_id": "s:a", "agent_id": "b", "kind": "start"})),
            NOW,
        )
        .unwrap();
    let mut keys: Vec<String> = f.reg.list().into_iter().map(|s| s.key).collect();
    keys.sort();
    assert_eq!(
        keys,
        [
            "devbox/pi/s/a",
            "devbox/pi/s/a:b",
            "devbox/pi/s:a",
            "devbox/pi/s:a/b"
        ]
    );
    assert_eq!(by_key(&f.reg, "devbox/pi/s:a").ended_at, None);
}

#[test]
fn a_flood_of_sessions_stays_at_the_cap() {
    let f = fx();
    for i in 0..2000u64 {
        let ev = json!({"harness": "pi", "at": T0 + i, "payload": {"session_id": format!("flood-{i}"), "kind": "prompt", "text": "x"}});
        f.reg.ingest(HOST, ev, NOW).unwrap();
    }
    let all = f.reg.list();
    assert_eq!(all.len(), OBS_SESSIONS_MAX);
    assert_eq!(all[0].session_id, "flood-1999");
    assert_eq!(all.last().unwrap().session_id, "flood-1744");
}

#[test]
fn drain_reports_each_record_once_in_its_latest_state() {
    let f = fx();
    feed(
        &f.reg,
        &[
            ("SessionStart", json!({})),
            ("UserPromptSubmit", json!({"prompt": "go"})),
            (
                "SubagentStart",
                json!({"agent_id": "a1", "agent_type": "x"}),
            ),
        ],
    );
    let changes = f.reg.drain();
    let ups: Vec<(String, u64)> = changes
        .iter()
        .map(|c| match c {
            Change::Upsert(s) => (s.key.clone(), s.counts.events),
            Change::Gone { .. } => panic!("nothing was dropped"),
        })
        .collect();
    assert_eq!(
        ups,
        [
            ("devbox/claude/s1".to_owned(), 2),
            ("devbox/claude/s1/a1".to_owned(), 1)
        ]
    );
    assert!(f.reg.drain().is_empty());
}

#[test]
fn list_puts_live_first_then_newest() {
    let f = fx();
    for (sid, at) in [("a", T0 + 1), ("b", T0 + 3), ("c", T0 + 2)] {
        let mut ev = claude(sid, at, "SessionStart", json!({}));
        ev.as_object_mut().unwrap().remove("pid");
        f.reg.ingest(HOST, ev, NOW).unwrap();
    }
    f.reg
        .ingest(HOST, claude("b", T0 + 4, "SessionEnd", json!({})), NOW)
        .unwrap();
    let order: Vec<String> = f.reg.list().into_iter().map(|s| s.session_id).collect();
    assert_eq!(order, ["c", "a", "b"]);
    let b = f.reg.list().pop().unwrap();
    assert_eq!(f.reg.get(&b.id), Some(b));
    assert_eq!(f.reg.get("o_0000000000000000"), None);
}

#[test]
fn neutral_events_from_an_unknown_harness() {
    let f = fx();
    let ev = |kind: &str, extra: Value| {
        let mut payload = json!({"session_id": "pi.1", "kind": kind, "cwd": "/home/alice/proj/y"});
        payload
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        json!({"harness": "pi", "at": T0, "wbSession": "n_k3m9x2", "payload": payload})
    };
    f.reg
        .ingest(HOST, ev("start", json!({"model": "m1"})), NOW)
        .unwrap();
    f.reg
        .ingest(
            HOST,
            ev(
                "tool_start",
                json!({"tool": {"name": "read", "input": {"path": "a"}}}),
            ),
            T0,
        )
        .unwrap();
    let s = by_key(&f.reg, "devbox/pi/pi.1");
    assert_eq!(s.harness, "pi");
    assert_eq!(s.project, "y");
    assert_eq!(s.wb_session.as_deref(), Some("n_k3m9x2"));
    assert_eq!(s.model.as_deref(), Some("m1"));
    assert_eq!(s.title, "pi · y");
    assert_eq!(s.state, State::Running);
    f.reg
        .ingest(HOST, ev("turn_end", json!({"text": "bye"})), NOW)
        .unwrap();
    f.reg
        .ingest(HOST, ev("end", json!({"reason": "quit"})), NOW)
        .unwrap();
    let s = by_key(&f.reg, "devbox/pi/pi.1");
    assert_eq!(s.last_message.as_deref(), Some("bye"));
    assert_eq!(s.state, State::Exited);
}

#[test]
fn neutral_batch_worker_reports_title_model_and_outcome() {
    let f = fx();
    for (sid, reason) in [("one", "ok"), ("two", "failed")] {
        f.reg
            .ingest(
                HOST,
                json!({"harness": "omp", "payload": {
                    "session_id": sid, "kind": "prompt", "text": "Build the docs", "model": "m1"
                }}),
                NOW,
            )
            .unwrap();
        let key = format!("devbox/omp/{sid}");
        let started = by_key(&f.reg, &key);
        assert_eq!(started.title, "Build the docs");
        assert_eq!(started.model.as_deref(), Some("m1"));
        assert_eq!(started.state, State::Running);
        f.reg
            .ingest(
                HOST,
                json!({"harness": "omp", "payload": {
                    "session_id": sid, "kind": "end", "reason": reason
                }}),
                NOW,
            )
            .unwrap();
        let ended = by_key(&f.reg, &key);
        assert_eq!(ended.state, State::Exited);
        assert_eq!(ended.end_reason, Some(EndReason::SessionEnd));
        assert_eq!(ended.tail.last().unwrap().text, reason);
    }
}

#[test]
fn first_valid_reported_parent_sticks_even_if_unseen() {
    let f = fx();
    let post = |parent: Value| {
        let mut ev = claude("s1", T0, "SessionStart", json!({}));
        ev["parent"] = parent;
        f.reg.ingest(HOST, ev, NOW).unwrap();
        top(&f.reg)
    };
    feed(&f.reg, &[("SessionStart", json!({}))]);
    assert_eq!(top(&f.reg).parent, None);
    for invalid in [
        json!(false),
        json!({"harness": 5, "session_id": "launcher"}),
        json!({"harness": "Omp", "session_id": "launcher"}),
        json!({"harness": "omp", "session_id": []}),
        json!({"harness": "omp", "session_id": "invalid/id"}),
        json!({"harness": "omp"}),
        json!({"harness": "omp", "session_id": "launcher", "host": null}),
        json!({"harness": "claude", "session_id": "s1"}),
    ] {
        let prev = top(&f.reg).counts.events;
        let s = post(invalid);
        assert_eq!(s.parent, None);
        assert_eq!(s.counts.events, prev + 1);
    }
    let launcher = json!({"harness": "omp", "session_id": "launcher"});
    let parent = post(launcher).parent;
    assert_eq!(parent, Some(id_of("devbox/omp/launcher")));
    assert_eq!(
        post(json!({"harness": "omp", "session_id": "another"})).parent,
        parent
    );

    // A separate session is not ended or touched when its reported parent reports.
    f.reg
        .ingest(
            HOST,
            json!({"harness": "omp", "at": T0 + 1, "payload": {
                "session_id": "launcher", "kind": "end"
            }}),
            NOW,
        )
        .unwrap();
    let child = top(&f.reg);
    assert_eq!(child.parent, parent);
    assert_eq!((child.ended_at, child.last_at), (None, T0));
}

#[test]
fn reported_parent_does_not_close_a_cycle() {
    let f = fx();
    let post = |sid: &str, parent: &str| {
        f.reg
            .ingest(
                HOST,
                json!({"harness": "omp", "parent": {"harness": "omp", "session_id": parent},
                       "payload": {"session_id": sid, "kind": "start"}}),
                NOW,
            )
            .unwrap();
        by_key(&f.reg, &format!("devbox/omp/{sid}"))
    };
    let a = post("a", "b");
    let b = post("b", "a");
    assert_eq!(a.parent.as_deref(), Some(b.id.as_str()));
    assert_eq!(b.parent, None);
    let b = post("b", "c");
    let c = post("c", "a");
    assert_eq!(b.parent.as_deref(), Some(c.id.as_str()));
    assert_eq!(c.parent, None);
}

#[test]
fn reported_parent_can_name_an_ended_or_swept_session() {
    let f = fx();
    f.reg
        .ingest(HOST, claude("s1", T0, "SessionEnd", json!({})), NOW)
        .unwrap();
    let when = T0 + OBS_ENDED_KEEP.as_millis() as u64;
    let post = |sid: &str, now| {
        f.reg
            .ingest(
                HOST,
                json!({"harness": "omp", "parent": {"harness": "claude", "session_id": "s1"},
                       "payload": {"session_id": sid, "kind": "start"}}),
                now,
            )
            .unwrap();
        by_key(&f.reg, &format!("devbox/omp/{sid}")).parent
    };
    let parent = top(&f.reg).id;
    assert_eq!(post("before", NOW).as_deref(), Some(parent.as_str()));
    // It stays while one below it lives.
    f.reg.sweep(when);
    assert!(f.reg.get(&parent).is_some());
    let end = json!({"harness": "omp", "payload": {"session_id": "before", "kind": "end"}});
    f.reg.ingest(HOST, end, NOW).unwrap();
    f.reg.sweep(when);
    assert!(f.reg.get(&parent).is_none());
    assert_eq!(post("after", when).as_deref(), Some(parent.as_str()));
}

#[test]
fn envelope_fields_are_untrusted() {
    let f = fx();
    let mut ev = claude("s1", T0, "SessionStart", json!({"host": "evil"}));
    ev["host"] = json!("evil");
    ev["wbSession"] = json!("../etc");
    ev["pid"] = json!(-1);
    ev["at"] = json!("soon");
    ev["projectRoot"] = json!(7);
    f.reg.ingest(HOST, ev, T0 + 5).unwrap();
    let s = top(&f.reg);
    assert_eq!(s.host, HOST);
    assert_eq!((s.wb_session, s.pid, s.project_root), (None, None, None));
    assert_eq!(s.started_at, T0 + 5);
    assert_eq!(s.project, "src");
}

#[test]
fn task_is_replaced_only_by_an_explicit_string() {
    let f = fx();
    f.process(PID, START);
    for (task, want) in [
        (Some(json!("  #44  ")), Some("#44")),
        (Some(json!("ship release")), Some("ship release")),
        (None, Some("ship release")),
        (Some(Value::Null), Some("ship release")),
        (Some(json!("")), None),
        (Some(json!("#45")), Some("#45")),
        (Some(json!("   ")), None),
    ] {
        let mut ev = claude("s1", T0, "SessionStart", json!({}));
        if let Some(value) = task {
            ev["task"] = value;
        }
        f.reg.ingest(HOST, ev, NOW).unwrap();
        let session = serde_json::to_value(top(&f.reg)).unwrap();
        assert_eq!(session.get("task"), want.map(|s| json!(s)).as_ref());
        f.reg.save().unwrap();
        assert_eq!(top(&f.reload(NOW)), top(&f.reg));
    }
}

#[test]
fn invalid_tasks_preserve_the_reference_without_losing_permission_or_end_events() {
    let f = fx();
    let mut ev = claude("s1", T0, "SessionStart", json!({}));
    ev["task"] = json!("keep me");
    f.reg.ingest(HOST, ev, NOW).unwrap();
    for task in [
        json!(17),
        json!(true),
        json!({}),
        json!(["a"]),
        json!("work\n"),
        json!("a\u{7f}b"),
        json!("a\u{202e}b"),
        json!("é".repeat(257)),
        json!(format!("{}x", " ".repeat(OBS_TEXT_MAX))),
    ] {
        for (hook, payload, state) in [
            ("PermissionRequest", edit(), State::WaitingPermission),
            ("SessionEnd", json!({}), State::Exited),
        ] {
            let mut ev = claude("s1", T0 + 1, hook, payload);
            ev["task"] = task.clone();
            f.reg.ingest(HOST, ev, NOW).unwrap();
            let session = top(&f.reg);
            assert_eq!(session.task.as_deref(), Some("keep me"));
            assert_eq!(session.state, state, "{hook} with {task}");
        }
    }
}

#[test]
fn absent_and_malformed_persisted_tasks_do_not_lose_old_records() {
    let f = fx();
    f.process(PID, START);
    feed(&f.reg, &[("SessionStart", json!({}))]);
    f.reg.save().unwrap();
    let path = f.dir.path().join(FILE);
    let mut saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert!(saved["sessions"][0].get("task").is_none());
    let old = top(&f.reload(NOW));
    assert_eq!(old.task, None);
    for bad in [
        json!({"oops": 7}),
        json!("bad\0task"),
        json!("a".repeat(513)),
    ] {
        saved["sessions"][0]["task"] = bad;
        fs::write(&path, serde_json::to_vec(&saved).unwrap()).unwrap();
        assert_eq!(top(&f.reload(NOW)), old);
    }
}

#[test]
fn attach_is_validated_and_sticky() {
    let good = [
        json!({"kind": "claude", "id": "0123abcd"}),
        json!({"kind": "tmux", "socket": "/tmp/tmux-1000/default", "pane": 0}),
        json!({"kind": "tmux", "socket": "/A-9._/z", "pane": 1}),
        json!({"kind": "tmux", "socket": format!("/{}", "a".repeat(200)), "pane": 999999}),
    ];
    let bad = [
        Value::Null,
        json!(true),
        json!("claude"),
        json!({}),
        json!({"kind": "claude", "id": "0123ABCd"}),
        json!({"kind": "claude", "id": "0123abc"}),
        json!({"kind": "claude", "id": "0123abcde"}),
        json!({"kind": "claude", "id": "0123abcd", "extra": 1}),
        json!({"kind": "claude", "id": "0123abc\n"}),
        json!({"kind": "other", "id": "0123abcd"}),
        json!({"kind": "tmux", "socket": "/", "pane": 0}),
        json!({"kind": "tmux", "socket": "tmp/s", "pane": 0}),
        json!({"kind": "tmux", "socket": "/tmp/a:b", "pane": 0}),
        json!({"kind": "tmux", "socket": "/tmp/../s", "pane": 0}),
        json!({"kind": "tmux", "socket": "/tmp/.../s", "pane": 0}),
        json!({"kind": "tmux", "socket": "/tmp/a..b", "pane": 0}),
        json!({"kind": "tmux", "socket": "/tmp/a b", "pane": 0}),
        json!({"kind": "tmux", "socket": "/tmp/a\n", "pane": 0}),
        json!({"kind": "tmux", "socket": "/tmp/é", "pane": 0}),
        json!({"kind": "tmux", "socket": "/tmp/$(id)", "pane": 0}),
        json!({"kind": "tmux", "socket": format!("/{}", "a".repeat(201)), "pane": 0}),
        json!({"kind": "tmux", "socket": "/tmp/s", "pane": -1}),
        json!({"kind": "tmux", "socket": "/tmp/s", "pane": 1000000}),
        json!({"kind": "tmux", "socket": "/tmp/s", "pane": 1.5}),
        json!({"kind": "tmux", "socket": "/tmp/s", "pane": 1.0}),
        json!({"kind": "tmux", "socket": "/tmp/s", "pane": "1"}),
        json!({"kind": "tmux", "socket": "/tmp/s", "pane": null}),
        json!({"kind": "tmux", "socket": "/tmp/s", "pane": true}),
        json!({"kind": "tmux", "socket": "/tmp/s", "pane": 0, "extra": 1}),
        json!({"kind": "tmux", "socket": "/tmp/s"}),
    ];
    for attach in &bad {
        let f = fx();
        let mut ev = claude("s1", T0, "SessionStart", json!({}));
        ev["attach"] = attach.clone();
        f.reg.ingest(HOST, ev, NOW).unwrap();
        assert_eq!(top(&f.reg).attach, None, "{attach}");
        assert_eq!(
            serde_json::to_value(top(&f.reg)).unwrap()["attach"],
            Value::Null
        );
    }
    for attach in good {
        let f = fx();
        let mut ev = claude("s1", T0, "SessionStart", json!({}));
        ev["attach"] = attach.clone();
        f.reg.ingest(HOST, ev, NOW).unwrap();
        assert_eq!(serde_json::to_value(top(&f.reg)).unwrap()["attach"], attach);
        f.reg
            .ingest(HOST, claude("s1", T0 + 1, "Stop", json!({})), NOW)
            .unwrap();
        assert_eq!(serde_json::to_value(top(&f.reg)).unwrap()["attach"], attach);
        for malformed in &bad {
            let mut ev = claude("s1", T0 + 2, "Stop", json!({}));
            ev["attach"] = malformed.clone();
            f.reg.ingest(HOST, ev, NOW).unwrap();
            assert_eq!(serde_json::to_value(top(&f.reg)).unwrap()["attach"], attach);
        }
        let mut ev = claude("s1", T0 + 3, "Stop", json!({}));
        ev["attach"] = json!({"kind": "claude", "id": "deadbeef"});
        f.reg.ingest(HOST, ev, NOW).unwrap();
        assert_eq!(
            top(&f.reg).attach,
            Some(Attach::Claude {
                id: "deadbeef".into()
            })
        );
    }
}

#[test]
fn every_attach_address_matches_the_shell_word_invariant() {
    let pattern = regex::Regex::new(r"^[A-Za-z0-9.-]+:[a-z]+:[A-Za-z0-9._/:-]+$").unwrap();
    let attachments = [
        Attach::Claude {
            id: "deadbeef".into(),
        },
        Attach::Tmux {
            socket: "/tmp/tmux-1000/default".into(),
            pane: 0,
        },
        Attach::Tmux {
            socket: format!("/{}", "a".repeat(200)),
            pane: 999_999,
        },
    ];
    for attach in &attachments {
        for host in ["devbox", "A-1.mesh.example", &"a".repeat(64)] {
            let address = attach.address(host).unwrap();
            assert!(pattern.is_match(&address), "{address}");
            assert!(!address.contains(".."), "{address}");
        }
        for host in [
            "",
            "dev_box",
            "host:evil",
            "host;id",
            "a b",
            "é",
            "..",
            "...",
            "host..example",
            &"a".repeat(65),
        ] {
            assert_eq!(attach.address(host), None, "{host}");
        }
    }
    for attach in [
        Attach::Claude {
            id: "deadbeef;id".into(),
        },
        Attach::Tmux {
            socket: "/tmp/a;id".into(),
            pane: 0,
        },
        Attach::Tmux {
            socket: "/tmp/../s".into(),
            pane: 0,
        },
        Attach::Tmux {
            socket: "/tmp/.../s".into(),
            pane: 0,
        },
        Attach::Tmux {
            socket: "/tmp/s".into(),
            pane: 1_000_000,
        },
    ] {
        assert_eq!(attach.address(HOST), None);
    }
}

#[test]
fn an_event_is_never_dated_after_the_servers_clock() {
    let f = fx();
    let ahead = claude("ahead", u64::MAX, "SessionStart", json!({}));
    f.reg.ingest(HOST, ahead, T0 + 5).unwrap();
    let behind = claude("behind", T0 - 9, "SessionStart", json!({"agent_id": "a"}));
    f.reg.ingest(HOST, behind, T0 + 5).unwrap();
    let at = |sid: &str| {
        let all = f.reg.list();
        all.iter().find(|s| s.session_id == sid).unwrap().last_at
    };
    assert_eq!((at("ahead"), at("behind")), (T0 + 5, T0 - 9));
}

#[test]
fn refusals_leave_the_registry_unchanged() {
    let f = fx();
    let rows = [
        (json!([]), "bad event"),
        (json!("x"), "bad event"),
        (json!({"payload": {"session_id": "s"}}), "bad harness"),
        (
            json!({"harness": "Claude", "payload": {"session_id": "s"}}),
            "bad harness",
        ),
        (
            json!({"harness": "x".repeat(33), "payload": {"session_id": "s"}}),
            "bad harness",
        ),
        (json!({"harness": "claude"}), "bad event"),
        (json!({"harness": "claude", "payload": []}), "bad event"),
        (
            json!({"harness": "claude", "payload": {"session_id": "a b"}}),
            "bad session_id",
        ),
        (
            json!({"harness": "pi", "payload": {"session_id": "s", "kind": "nap"}}),
            "unknown kind",
        ),
        (
            json!({"harness": "claude", "payload": {"session_id": "s", "agent_id": ""}}),
            "bad agent_id",
        ),
    ];
    for (ev, want) in &rows {
        assert_eq!(
            f.reg.ingest(HOST, ev.clone(), NOW),
            Err((*want).into()),
            "{ev}"
        );
    }
    assert!(f.reg.list().is_empty());
    assert!(f.reg.drain().is_empty());
    f.reg.save().unwrap();
    assert!(!f.dir.path().join(FILE).exists());

    feed(&f.reg, &[("SessionStart", json!({}))]);
    f.reg.save().unwrap();
    f.reg.drain();
    let before = f.reg.list();
    let refused = claude("s1", T0 + 9, "UserPromptSubmit", json!({"agent_id": "a/b"}));
    assert!(f.reg.ingest(HOST, refused, NOW).is_err());
    for (ev, _) in rows {
        assert!(f.reg.ingest(HOST, ev, NOW).is_err());
    }
    assert_eq!(f.reg.list(), before);
    assert!(f.reg.drain().is_empty());
    let saved = fs::metadata(f.dir.path().join(FILE)).unwrap().ino();
    f.reg.save().unwrap();
    assert_eq!(fs::metadata(f.dir.path().join(FILE)).unwrap().ino(), saved);
}

#[test]
fn save_and_load_round_trip() {
    let f = fx();
    f.process(PID, START);
    feed(
        &f.reg,
        &[
            ("UserPromptSubmit", json!({"prompt": "Ship it"})),
            ("PermissionRequest", edit()),
            ("PostToolUse", edit()),
            (
                "SubagentStart",
                json!({"agent_id": "a1", "agent_type": "x"}),
            ),
        ],
    );
    f.reg
        .ingest(HOST, claude("s2", T0, "Stop", json!({})), NOW)
        .unwrap();
    f.reg.save().unwrap();
    let path = f.dir.path().join(FILE);
    let meta = fs::metadata(&path).unwrap();
    assert_eq!(meta.mode() & 0o777, 0o600);
    let file: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(file["v"], 1);
    assert_eq!(file["sessions"].as_array().unwrap().len(), 3);

    // Nothing changed: no write.
    f.reg.save().unwrap();
    assert_eq!(fs::metadata(&path).unwrap().ino(), meta.ino());

    let again = f.reload(T0 + 10);
    assert_eq!(again.list(), f.reg.list());
    assert!(again.drain().is_empty());
    // The facts came back too: the turn, the title and the process start time.
    assert_eq!(top(&again).state, State::Running);
    again
        .ingest(
            HOST,
            claude(
                "s1",
                T0 + 11,
                "UserPromptSubmit",
                json!({"prompt": "other"}),
            ),
            T0,
        )
        .unwrap();
    assert_eq!(top(&again).title, "Ship it");
    f.process(PID, START + 1);
    again.sweep(T0 + 12);
    assert_eq!(top(&again).end_reason, Some(EndReason::ProcessGone));
}

#[test]
fn reported_parent_survives_storage_and_old_records_default_to_null() {
    let f = fx();
    f.process(PID, START);
    let parent = |sid: &str| {
        let mut ev = claude("s1", T0, "SessionStart", json!({}));
        ev["parent"] = json!({"harness": "omp", "session_id": sid});
        ev
    };
    f.reg.ingest(HOST, parent("launcher"), NOW).unwrap();
    f.reg.save().unwrap();
    let loaded = f.reload(T0 + 1);
    loaded.ingest(HOST, parent("other"), NOW).unwrap();
    assert_eq!(top(&loaded).parent, Some(id_of("devbox/omp/launcher")));

    let path = f.dir.path().join(FILE);
    let mut file: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    file["sessions"][0]
        .as_object_mut()
        .unwrap()
        .remove("parent");
    fs::write(&path, serde_json::to_vec(&file).unwrap()).unwrap();
    let old = f.reload(T0 + 1);
    assert_eq!(top(&old).parent, None);
    old.ingest(HOST, parent("other"), NOW).unwrap();
    assert_eq!(top(&old).parent, Some(id_of("devbox/omp/other")));
}

#[test]
fn attach_survives_storage_and_old_records_default_to_null() {
    let f = fx();
    f.process(PID, START);
    let mut ev = claude("s1", T0, "SessionStart", json!({}));
    ev["attach"] = json!({"kind": "tmux", "socket": "/tmp/tmux-1000/default", "pane": 7});
    f.reg.ingest(HOST, ev, NOW).unwrap();
    f.reg.save().unwrap();
    assert_eq!(top(&f.reload(T0 + 1)).attach, top(&f.reg).attach);
    let path = f.dir.path().join(FILE);
    let mut file: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    file["sessions"][0]
        .as_object_mut()
        .unwrap()
        .remove("attach");
    fs::write(&path, serde_json::to_vec(&file).unwrap()).unwrap();
    let loaded = f.reload(T0 + 1);
    assert_eq!(loaded.list().len(), 1);
    assert_eq!(top(&loaded).attach, None);
    assert_eq!(
        serde_json::to_value(top(&loaded)).unwrap()["attach"],
        Value::Null
    );
}

#[test]
fn a_failed_save_is_retried() {
    let f = fx();
    feed(&f.reg, &[("SessionStart", json!({}))]);
    fs::create_dir(f.dir.path().join(FILE)).unwrap();
    assert!(f.reg.save().is_err());
    fs::remove_dir(f.dir.path().join(FILE)).unwrap();
    f.reg.save().unwrap();
    assert!(f.dir.path().join(FILE).is_file());
}

#[test]
fn an_unusable_file_is_quarantined() {
    let rows = [
        ("not json", "{".to_owned()),
        ("another version", r#"{"v":2,"sessions":[]}"#.to_owned()),
        (
            "a bad record",
            r#"{"v":1,"sessions":[{"id":1}]}"#.to_owned(),
        ),
        ("a bad state", {
            let f = fx();
            feed(&f.reg, &[("SessionStart", json!({}))]);
            f.reg.save().unwrap();
            fs::read_to_string(f.dir.path().join(FILE))
                .unwrap()
                .replace("\"idle\"", "\"sleepy\"")
        }),
    ];
    for (name, body) in rows {
        let f = fx();
        fs::write(f.dir.path().join(FILE), body.as_bytes()).unwrap();
        let reg = f.reload(T0 + 7);
        assert!(reg.list().is_empty(), "{name}");
        assert!(!f.dir.path().join(FILE).exists(), "{name}");
        let bad = f.dir.path().join(format!("{FILE}.bad-{}", T0 + 7));
        assert_eq!(fs::read_to_string(bad).unwrap(), body, "{name}");
    }
}

#[test]
fn load_sweeps_and_caps() {
    let f = fx();
    feed(&f.reg, &[("SessionStart", json!({}))]);
    f.reg.save().unwrap();
    // The process is not in the fake /proc, so the sweep after loading ends it.
    let again = f.reload(T0 + 1);
    assert_eq!(top(&again).end_reason, Some(EndReason::ProcessGone));

    let f = fx();
    for i in 0..OBS_SESSIONS_MAX as u64 + 5 {
        let mut ev = claude(&format!("s{i}"), T0 + i, "SessionStart", json!({}));
        ev.as_object_mut().unwrap().remove("pid");
        f.reg.ingest(HOST, ev, NOW).unwrap();
    }
    f.reg.save().unwrap();
    let path = f.dir.path().join(FILE);
    let mut file: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let mut extra = file["sessions"][0].clone();
    for i in 0..10 {
        extra["key"] = json!(format!("devbox/claude/extra{i}"));
        file["sessions"].as_array_mut().unwrap().push(extra.clone());
    }
    fs::write(&path, file.to_string()).unwrap();
    assert_eq!(f.reload(T0).list().len(), OBS_SESSIONS_MAX);
}

#[test]
fn git_metadata_wire_validation_and_storage_compatibility() {
    let f = fx();
    f.process(PID, START);
    let keys = ["repoRoot", "repo", "worktree", "branch"];
    let values = ["/home/alice/proj/x", "owner/x", "topic", "feature/é"];
    let mut event = claude("s1", T0, "SessionStart", json!({}));
    for (key, value) in keys.into_iter().zip(values) {
        event[key] = json!(value);
    }
    f.reg.ingest(HOST, event, NOW).unwrap();
    // Legacy events without metadata retain the previous complete set.
    f.reg
        .ingest(HOST, claude("s1", T0 + 2, "SessionStart", json!({})), NOW)
        .unwrap();
    let session = serde_json::to_value(top(&f.reg)).unwrap();
    for (key, value) in keys.into_iter().zip(values) {
        assert_eq!(session[key], value);
    }
    f.reg.save().unwrap();
    let reloaded = serde_json::to_value(top(&f.reload(NOW))).unwrap();
    for key in keys {
        assert_eq!(reloaded[key], session[key]);
    }

    let path = f.dir.path().join(FILE);
    let mut saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    for key in keys {
        saved["sessions"][0].as_object_mut().unwrap().remove(key);
    }
    fs::write(&path, serde_json::to_vec(&saved).unwrap()).unwrap();
    let legacy = f.reload(NOW);
    assert_eq!(legacy.list().len(), 1);
    let old = serde_json::to_value(top(&legacy)).unwrap();
    for key in keys {
        assert_eq!(old[key], Value::Null);
    }
    assert_eq!(old["project"], "x");

    // Bad persisted metadata cannot quarantine otherwise valid old records.
    for key in keys {
        saved["sessions"][0][key] = json!(["not a string"]);
    }
    fs::write(&path, serde_json::to_vec(&saved).unwrap()).unwrap();
    assert_eq!(f.reload(NOW).list().len(), 1);
}

#[test]
fn git_metadata_replaces_the_complete_set_and_retains_legacy_events() {
    let f = fx();
    f.process(PID, START);
    let mut event = claude("s1", T0, "SessionStart", json!({}));
    event["repoRoot"] = json!("/home/alice/proj/x");
    event["repo"] = json!("owner/x");
    event["worktree"] = json!("topic");
    event["branch"] = json!("feature/topic");
    f.reg.ingest(HOST, event, NOW).unwrap();

    let mut event = claude("s1", T0 + 1, "SessionStart", json!({}));
    event["worktree"] = Value::Null;
    event["projectRoot"] = Value::Null;
    f.reg.ingest(HOST, event, NOW).unwrap();
    let session = top(&f.reg);
    assert_eq!(session.repo_root, None);
    assert_eq!(session.repo, None);
    assert_eq!(session.worktree, None);
    assert_eq!(session.branch, None);
    assert_eq!(session.project_root.as_deref(), Some("/home/alice/proj/x"));
    f.reg.save().unwrap();
    assert_eq!(top(&f.reload(NOW)), session);

    let mut event = claude("s1", T0 + 2, "SessionStart", json!({}));
    event["repo"] = json!("owner/other");
    event["branch"] = json!("main");
    f.reg.ingest(HOST, event, NOW).unwrap();
    let mut event = claude("s1", T0 + 3, "SessionStart", json!({}));
    event.as_object_mut().unwrap().remove("projectRoot");
    f.reg.ingest(HOST, event, NOW).unwrap();
    let session = top(&f.reg);
    assert_eq!(session.repo_root, None);
    assert_eq!(session.repo.as_deref(), Some("owner/other"));
    assert_eq!(session.worktree, None);
    assert_eq!(session.branch.as_deref(), Some("main"));
    assert_eq!(session.project_root.as_deref(), Some("/home/alice/proj/x"));
    f.reg.save().unwrap();
    assert_eq!(top(&f.reload(NOW)), session);
}

#[test]
fn git_metadata_invalid_values_replace_the_complete_set() {
    let f = fx();
    f.process(PID, START);
    let keys = ["repoRoot", "repo", "worktree", "branch"];
    for invalid in [
        Value::Null,
        json!(9),
        json!(false),
        json!({}),
        json!([]),
        json!("é".repeat(OBS_TEXT_MAX / 2 + 1)),
    ] {
        for invalid_key in keys {
            let mut event = claude("s1", T0, "SessionStart", json!({}));
            for key in keys {
                event[key] = json!("previous");
            }
            f.reg.ingest(HOST, event, NOW).unwrap();
            let mut event = claude("s1", T0 + 1, "SessionStart", json!({}));
            event[invalid_key] = invalid.clone();
            f.reg.ingest(HOST, event, NOW).unwrap();
            // An event without any metadata must not restore the replaced set.
            f.reg
                .ingest(HOST, claude("s1", T0 + 2, "SessionStart", json!({})), NOW)
                .unwrap();
            let session = serde_json::to_value(top(&f.reg)).unwrap();
            for key in keys {
                assert_eq!(session[key], Value::Null, "{invalid_key}: {invalid}");
            }
            f.reg.save().unwrap();
            assert_eq!(top(&f.reload(NOW)), top(&f.reg));
        }
    }
}

#[test]
fn git_metadata_accepts_exact_utf8_byte_limit() {
    let f = fx();
    let mut event = claude("s1", T0, "SessionStart", json!({}));
    for key in ["repoRoot", "repo", "worktree", "branch"] {
        event[key] = json!("é".repeat(OBS_TEXT_MAX / 2));
    }
    f.reg.ingest(HOST, event, NOW).unwrap();
    let session = top(&f.reg);
    for value in [
        session.repo_root,
        session.repo,
        session.worktree,
        session.branch,
    ] {
        assert_eq!(value.unwrap().len(), OBS_TEXT_MAX);
    }
}

/// `Agent` calls as Claude Code's hooks report them, with a result for a worker that
/// runs in the background.
#[test]
fn a_worker_is_named_by_the_call_that_started_it() {
    let f = fx();
    let call = |description: &str, kind: &str| {
        json!({"tool_name": "Agent", "tool_use_id": "toolu_1", "tool_input": {
        "description": description, "prompt": "SECRET brief", "subagent_type": kind, "run_in_background": true}})
    };
    let started = |description: &str, kind: &str, id: &str| {
        let mut done = call(description, kind);
        done["tool_response"] = json!({"isAsync": true, "status": "async_launched", "agentId": id,
            "description": description, "prompt": "SECRET brief", "outputFile": "/tmp/x"});
        done
    };
    let worker = |id: &str, kind: &str| json!({"agent_id": id, "agent_type": kind});
    let title = |id: &str| by_key(&f.reg, &format!("devbox/claude/s1/{id}")).title;
    let general = "general-purpose";
    feed(
        &f.reg,
        &[
            ("UserPromptSubmit", json!({"prompt": "go"})),
            ("PreToolUse", call("Read the hub", "Explore")),
            ("PreToolUse", call("Build the page", general)),
            // Only one call can have started this one.
            ("SubagentStart", worker("a1", "Explore")),
            ("PreToolUse", call("Write the tests", general)),
            // Either call can have started this one, so nothing is guessed.
            ("SubagentStart", worker("a2", general)),
        ],
    );
    assert_eq!(
        (title("a1"), title("a2")),
        ("Read the hub".into(), general.into())
    );
    feed(
        &f.reg,
        &[("PostToolUse", started("Write the tests", general, "a2"))],
    );
    assert_eq!(title("a2"), "Write the tests");
    feed(
        &f.reg,
        &[
            ("SubagentStart", worker("a3", general)),
            ("Stop", json!({})),
            // The call that never got a result is over with its turn.
            ("UserPromptSubmit", json!({"prompt": "again"})),
            ("SubagentStart", worker("a4", general)),
        ],
    );
    assert_eq!(
        (title("a3"), title("a4")),
        ("Build the page".into(), general.into())
    );
    // A reporter may send what a worker is for in the place of its type.
    let kind = |id: &str| by_key(&f.reg, &format!("devbox/claude/s1/{id}")).agent_type;
    feed(
        &f.reg,
        &[
            ("PreToolUse", call("Check the links", general)),
            ("PreToolUse", call("Check the text", general)),
            ("SubagentStart", worker("a5", "Check the text")),
            ("PreToolUse", worker("a5", "Check the text")),
            ("SubagentStart", worker("a6", "Something else")),
        ],
    );
    assert_eq!(
        (title("a5"), kind("a5")),
        ("Check the text".into(), Some(general.into()))
    );
    assert_eq!(title("a6"), "Something else");
    assert!(
        !serde_json::to_string(&f.reg.list())
            .unwrap()
            .contains("SECRET")
    );
}

#[test]
fn a_running_session_says_what_it_does() {
    let f = fx();
    let doing = || top(&f.reg).doing;
    let bash = json!({"tool_name": "Bash", "tool_input": {"command": "nix build", "description": "Building the page"}});
    feed(
        &f.reg,
        &[
            ("UserPromptSubmit", json!({"prompt": "go"})),
            ("PreToolUse", bash.clone()),
        ],
    );
    assert_eq!(doing().as_deref(), Some("Building the page"));
    // Between two calls it is still about the last one.
    feed(&f.reg, &[("PostToolUse", bash)]);
    assert_eq!(doing().as_deref(), Some("Building the page"));
    let read =
        json!({"tool_name": "Read", "tool_input": {"file_path": "/home/alice/proj/x/src/a.rs"}});
    feed(&f.reg, &[("PreToolUse", read)]);
    assert_eq!(doing().as_deref(), Some("a.rs"));
    feed(&f.reg, &[("Stop", json!({}))]);
    assert_eq!(doing(), None);
    // omp names a call's purpose in the call itself.
    let event = json!({"harness": "omp", "at": T0, "payload": {"session_id": "o1", "kind": "tool_start",
        "tool": {"name": "bash", "input": {"i": "Running the tests", "command": "cargo test"}}}});
    f.reg.ingest(HOST, event, NOW).unwrap();
    let omp = by_key(&f.reg, "devbox/omp/o1");
    assert_eq!(omp.doing.as_deref(), Some("Running the tests"));
    // Codex puts the namespace of a tool before its name.
    let wait = json!({"tool_name": "collaborationwait_agent", "tool_input": {}});
    let event = codex("c1", T0, "PreToolUse", wait);
    f.reg.ingest(HOST, event, NOW).unwrap();
    let waits = by_key(&f.reg, "devbox/codex/c1");
    assert_eq!(
        waits.doing.as_deref(),
        Some("Wait for work in the background")
    );
}

#[test]
fn a_worker_that_hands_back_its_report_has_ended() {
    let f = fx();
    let hand_back = |agent: Option<&str>, success: bool| {
        let mut call = json!({"tool_name": "SubagentHandback",
            "tool_input": {"message": "3 hits"}, "tool_response": {"success": success}});
        if let Some(agent) = agent {
            call["agent_id"] = json!(agent);
        }
        feed(&f.reg, &[("PostToolUse", call)]);
    };
    // As from a worker in the foreground: neither a start nor a stop.
    let work = (
        "PreToolUse",
        json!({"agent_id": "a1", "tool_name": "WebFetch"}),
    );
    feed(&f.reg, std::slice::from_ref(&work));
    let worker = || by_key(&f.reg, "devbox/claude/s1/a1");
    hand_back(Some("a1"), false);
    assert_eq!(worker().state, State::Running);
    hand_back(Some("a1"), true);
    assert_eq!(worker().state, State::Exited);
    assert_eq!(worker().last_message.as_deref(), Some("3 hits"));
    // The stop of one in the background comes after it.
    feed(&f.reg, &[("SubagentStop", json!({"agent_id": "a1"}))]);
    assert_eq!(worker().state, State::Exited);
    // Given new work, it runs again.
    feed(&f.reg, &[work]);
    assert_eq!(worker().state, State::Running);
    hand_back(None, true);
    assert!(top(&f.reg).ended_at.is_none());
}

#[test]
fn a_stop_of_what_never_started_is_no_worker() {
    let f = fx();
    let stop = |agent: &str| {
        (
            "SubagentStop",
            json!({"agent_id": agent, "agent_type": "", "last_assistant_message": "<summary>"}),
        )
    };
    feed(
        &f.reg,
        &[
            ("UserPromptSubmit", json!({"prompt": "go"})),
            stop("inner"),
            (
                "SubagentStart",
                json!({"agent_id": "a1", "agent_type": "x"}),
            ),
            stop("a1"),
        ],
    );
    let keys: Vec<String> = f.reg.list().into_iter().map(|s| s.key).collect();
    assert_eq!(keys, ["devbox/claude/s1", "devbox/claude/s1/a1"]);
    assert!(by_key(&f.reg, "devbox/claude/s1/a1").ended_at.is_some());
    // One with a type ran, and its start was missed.
    let missed = json!({"agent_id": "a2", "agent_type": "x"});
    feed(&f.reg, &[("SubagentStop", missed)]);
    assert!(by_key(&f.reg, "devbox/claude/s1/a2").ended_at.is_some());
}

#[test]
fn a_worker_that_is_stopped_has_ended_and_its_own_go_on() {
    let f = fx();
    let own = json!({"harness": "claude", "session_id": "s1", "agent_id": "a1"});
    feed(
        &f.reg,
        &[
            ("UserPromptSubmit", json!({"prompt": "go"})),
            (
                "SubagentStart",
                json!({"agent_id": "a1", "agent_type": "x"}),
            ),
        ],
    );
    let mut below = claude(
        "s1",
        T0 + 3,
        "SubagentStart",
        json!({"agent_id": "a2", "agent_type": "x"}),
    );
    below["parent"] = own;
    f.reg.ingest(HOST, below, NOW).unwrap();
    // A command that is stopped is no worker.
    for task in ["b0123", "a1"] {
        assert!(by_key(&f.reg, "devbox/claude/s1/a1").ended_at.is_none());
        let stop = json!({"tool_name": "TaskStop", "tool_input": {"task_id": task}, "tool_response": {"task_id": task}});
        feed(
            &f.reg,
            &[("PreToolUse", stop.clone()), ("PostToolUse", stop)],
        );
    }
    let ended = |agent: &str| by_key(&f.reg, &format!("devbox/claude/s1/{agent}")).end_reason;
    assert_eq!(
        (ended("a1"), ended("a2")),
        (Some(EndReason::SessionEnd), None)
    );
    assert_eq!(f.reg.list().len(), 3);

    // It is kept as long as one below it lives.
    let keep = OBS_ENDED_KEEP.as_millis() as u64;
    f.process(PID, START);
    f.reg.sweep(T0 + 10 + keep);
    assert_eq!(f.reg.list().len(), 3);
    let stop = json!({"agent_id": "a2", "agent_type": "x"});
    f.reg
        .ingest(HOST, claude("s1", T0 + 20, "SubagentStop", stop), NOW)
        .unwrap();
    f.reg.sweep(T0 + 10 + keep);
    let left: Vec<String> = f.reg.list().into_iter().map(|s| s.key).collect();
    assert_eq!(left, ["devbox/claude/s1", "devbox/claude/s1/a2"]);
}

#[test]
fn eviction_takes_a_parent_of_the_living_after_the_other_ended() {
    let f = fx();
    feed(
        &f.reg,
        &[
            ("UserPromptSubmit", json!({"prompt": "go"})),
            (
                "SubagentStart",
                json!({"agent_id": "a1", "agent_type": "x"}),
            ),
        ],
    );
    let mut below = claude(
        "s1",
        T0 + 3,
        "SubagentStart",
        json!({"agent_id": "a2", "agent_type": "x"}),
    );
    below["parent"] = json!({"harness": "claude", "session_id": "s1", "agent_id": "a1"});
    f.reg.ingest(HOST, below, NOW).unwrap();
    feed(&f.reg, &[("SubagentStop", json!({"agent_id": "a1"}))]);
    // The others end later, and still go first.
    for i in 0..2 * OBS_SESSIONS_MAX as u64 {
        let sid = format!("n{i}");
        for hook in ["SessionStart", "SessionEnd"] {
            let mut ev = claude(&sid, T0 + 10 + i, hook, json!({}));
            ev.as_object_mut().unwrap().remove("pid");
            f.reg.ingest(HOST, ev, NOW).unwrap();
        }
    }
    assert_eq!(f.reg.list().len(), OBS_SESSIONS_MAX);
    let a1 = by_key(&f.reg, "devbox/claude/s1/a1");
    assert_eq!(by_key(&f.reg, "devbox/claude/s1/a2").parent, Some(a1.id));
}

#[test]
fn a_worker_that_comes_back_closes_no_circle() {
    let f = fx();
    let up =
        |agent: Option<&str>| json!({"harness": "claude", "session_id": "s1", "agent_id": agent});
    let send = |at: u64, hook: &str, agent: Option<&str>, parent: Value| {
        let more = json!({"agent_id": agent, "agent_type": "x", "prompt": "go"});
        let mut ev = claude("s1", at, hook, more);
        ev["parent"] = parent;
        ev["wbSession"] = "w1".into();
        f.reg.ingest(HOST, ev, NOW).unwrap();
    };
    f.process(PID, START);
    let keep = OBS_ENDED_KEEP.as_millis() as u64;
    send(T0, "UserPromptSubmit", None, Value::Null);
    send(T0 + 1, "SubagentStart", Some("a"), up(None));
    send(T0 + 2, "SubagentStart", Some("b"), up(Some("a")));
    send(T0 + 3, "SubagentStop", Some("a"), Value::Null);
    send(T0 + 1000, "SubagentStop", Some("b"), Value::Null);
    f.reg.sweep(T0 + 10 + keep);
    assert_eq!(f.reg.list().len(), 2);
    // The session says that the helper of its lost helper started it.
    send(T0 + 1001, "UserPromptSubmit", None, up(Some("b")));
    send(T0 + 1002, "PreToolUse", Some("a"), Value::Null);
    let a = by_key(&f.reg, "devbox/claude/s1/a");
    assert_eq!((a.parent, a.wb_session), (None, None));
    let all = f.reg.list();
    for s in &all {
        let mut at = s;
        for _ in 0..all.len() {
            match all.iter().find(|p| Some(&p.id) == at.parent.as_ref()) {
                Some(up) => at = up,
                None => break,
            }
        }
        assert!(
            !all.iter().any(|p| Some(&p.id) == at.parent.as_ref()),
            "{} is in a circle",
            s.key
        );
    }
}
