//! Every JSON example and message shape of the hub protocol round-trips unchanged.

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use wb_proto::hub::*;
use wb_proto::journal::EventBody;
use wb_proto::line;

/// Parses `json` as `T`, encodes it again with `line::encode`, and asserts that the
/// result is the same JSON value.
fn round_trip<T: Serialize + DeserializeOwned>(json: Value) -> T {
    let text = json.to_string();
    let parsed: T = serde_json::from_str(&text).unwrap_or_else(|e| panic!("{e}: {text}"));
    let line = line::encode(&parsed);
    assert_eq!(line.last(), Some(&b'\n'));
    let back: Value = serde_json::from_slice(&line).unwrap();
    assert_eq!(back, json);
    parsed
}

fn summary_pty_alive() -> Value {
    json!({
        "sid": "n_k3m9x2", "kind": "pty", "host": "example",
        "createdAt": 1791460000000u64, "updatedAt": 1791460123000u64,
        "alive": true, "viewers": 2, "cwd": "/home/alice/proj/x", "fault": null,
        "pty": {
            "argv": ["/bin/bash"],
            "pid": 4242,
            "fg": {"comm": "nvim", "pgid": 4301, "leader": false}
        }
    })
}

fn summary_pty_dead() -> Value {
    json!({
        "sid": "n_dead", "kind": "pty", "host": "example",
        "createdAt": 1791460000000u64, "updatedAt": 1791460123000u64,
        "alive": false, "viewers": 0, "cwd": "/home/alice",
        "fault": {"code": "load_failed", "message": "bad json"},
        "pty": {
            "argv": ["/bin/bash", "-c", "make"],
            "exit": {"code": 0, "signal": null, "reason": "exited", "at": 1791460123000u64}
        }
    })
}

fn summary_acp() -> Value {
    json!({
        "sid": "n_agent1", "kind": "acp", "host": "example",
        "createdAt": 1791460000000u64, "updatedAt": 1791460123000u64,
        "alive": true, "viewers": 1, "cwd": "/home/alice/proj/x", "fault": null,
        "acp": {
            "agent": "claude",
            "agentSessionId": "c0ffee",
            "revivable": true,
            "activity": "turn",
            "pending": [{"req": 812, "kind": "permission", "title": "Run `rm -rf build`", "ts": 1791460120000u64}],
            "last": {"seq": 790, "ts": 1791460100000u64, "outcome": "end_turn", "error": null},
            "headSeq": 815, "seenSeq": 790,
            "title": "Fix flaky test",
            "modeId": "default", "configOptions": [], "task": "issue 44"
        }
    })
}

fn summary_acp_fresh_faulted() -> Value {
    json!({
        "sid": "n_agent2", "kind": "acp", "host": "example",
        "createdAt": 1791460000000u64, "updatedAt": 1791460000000u64,
        "alive": false, "viewers": 0, "cwd": "/home/alice",
        "fault": {"code": "journal_write", "message": "No space left on device"},
        "acp": {
            "agent": "codex",
            "agentSessionId": null,
            "revivable": false,
            "activity": "none",
            "pending": [{"req": 3, "kind": "elicitation", "title": "Pick a branch", "ts": 1791460000500u64}],
            "last": {"seq": 4, "ts": 1791460000600u64, "outcome": "error",
                     "error": {"code": "agent_exited", "message": "agent exited"}},
            "headSeq": 5, "seenSeq": 0,
            "title": null,
            "modeId": null, "configOptions": null
        }
    })
}

#[test]
fn server_hello() {
    let msg: HubMessage = round_trip(json!({
        "t": "hello", "proto": 1, "server": "wb-hub", "version": "0.1.0",
        "build": "0123abcd", "host": "example", "pid": 1234, "startedAt": 1791460000000u64,
        "agents": [{"name": "claude", "label": "Claude"}, {"name": "codex", "label": "Codex"}],
        "shells": ["bash", "nu", "zsh"], "defaultShell": "bash",
        "hosts": [{"name": "laptop", "agents": [{"name": "pi", "label": "pi"}]}],
        "acpConfig": true, "acpWorktree": true, "acpTask": true, "sessionActionEpoch": true
    }));
    let HubMessage::Hello {
        proto,
        build,
        started_at,
        agents,
        shells,
        default_shell,
        hosts,
        acp_config,
        acp_worktree,
        acp_task,
        ..
    } = msg
    else {
        panic!("{msg:?}")
    };
    assert_eq!(proto, PROTO);
    assert_eq!(build.as_deref(), Some("0123abcd"));
    assert_eq!(started_at, 1791460000000);
    assert_eq!(agents[1].label, "Codex");
    assert_eq!(shells, ["bash", "nu", "zsh"]);
    assert_eq!(default_shell, "bash");
    assert!(acp_config);
    assert!(acp_worktree);
    assert!(acp_task);
    assert_eq!(
        hosts,
        [Host {
            name: "laptop".into(),
            agents: vec![Agent {
                name: "pi".into(),
                label: "pi".into()
            }]
        }]
    );
}

#[test]
fn server_hello_without_build() {
    let msg: HubMessage = round_trip(json!({
        "t": "hello", "proto": 1, "server": "wb-hub", "version": "0.1.0",
        "host": "example", "pid": 1234, "startedAt": 1791460000000u64, "agents": [],
        "shells": [], "defaultShell": "bash", "hosts": [], "acpConfig": true, "acpTask": true
    }));
    assert!(matches!(msg, HubMessage::Hello { build: None, .. }));
}

#[test]
fn server_hello_from_an_older_hub_without_shells_or_hosts() {
    let msg: HubMessage = serde_json::from_str(
        r#"{"t":"hello","proto":1,"server":"wb-hub","version":"0.1.0","host":"example",
            "pid":1234,"startedAt":1791460000000,"agents":[]}"#,
    )
    .unwrap();
    let HubMessage::Hello {
        shells,
        default_shell,
        hosts,
        acp_config,
        acp_worktree,
        acp_task,
        ..
    } = &msg
    else {
        panic!("{msg:?}")
    };
    assert!(shells.is_empty());
    assert_eq!(default_shell, "");
    assert!(hosts.is_empty());
    assert!(!acp_config);
    assert!(!acp_worktree);
    assert!(!acp_task);
    // A newer hub always sends these fields.
    let back: Value = serde_json::from_slice(&line::encode(&msg)).unwrap();
    assert_eq!(back["shells"], json!([]));
    assert_eq!(back["defaultShell"], "");
    assert_eq!(back["hosts"], json!([]));
}

#[test]
fn client_hello() {
    let req: HubRequest = round_trip(json!({"t": "hello", "proto": 1, "client": "wb-web/0.1.0"}));
    assert_eq!(
        req,
        HubRequest::Hello {
            proto: 1,
            client: "wb-web/0.1.0".into()
        }
    );
}

#[test]
fn ok_envelope_keeps_reply_fields() {
    let msg: HubMessage = round_trip(json!({"t": "ok", "rid": 7}));
    assert_eq!(
        msg,
        HubMessage::Ok {
            rid: 7,
            result: Default::default()
        }
    );

    let msg: HubMessage = round_trip(json!({"t": "ok", "rid": 8, "text": "$ ls", "later": true}));
    let HubMessage::Ok { rid, result } = msg else {
        panic!("{msg:?}")
    };
    assert_eq!(rid, 8);
    assert_eq!(
        Value::Object(result),
        json!({"text": "$ ls", "later": true})
    );
}

#[test]
fn err_reply_async_and_handshake_forms() {
    let msg: HubMessage =
        round_trip(json!({"t": "err", "rid": 3, "code": "not_found", "message": "no session n_1"}));
    assert_eq!(
        msg,
        HubMessage::Err {
            rid: Some(3),
            sid: None,
            code: ErrorCode::NotFound,
            message: "no session n_1".into()
        }
    );

    let msg: HubMessage = round_trip(
        json!({"t": "err", "sid": "n_1", "code": "input_overflow", "message": "input queue full"}),
    );
    assert!(matches!(
        msg,
        HubMessage::Err {
            rid: None,
            sid: Some(_),
            code: ErrorCode::InputOverflow,
            ..
        }
    ));

    let msg: HubMessage =
        round_trip(json!({"t": "err", "code": "proto", "message": "wb-hub speaks proto 1"}));
    assert!(matches!(
        msg,
        HubMessage::Err {
            rid: None,
            sid: None,
            code: ErrorCode::Proto,
            ..
        }
    ));

    let msg: HubMessage = round_trip(
        json!({"t": "err", "sid": "n_1", "code": "internal", "message": "session reloaded"}),
    );
    assert!(matches!(
        msg,
        HubMessage::Err {
            code: ErrorCode::Internal,
            ..
        }
    ));
}

#[test]
fn every_error_code() {
    let codes = [
        ("bad_request", ErrorCode::BadRequest),
        ("not_found", ErrorCode::NotFound),
        ("kind_mismatch", ErrorCode::KindMismatch),
        ("not_alive", ErrorCode::NotAlive),
        ("busy", ErrorCode::Busy),
        ("conflict", ErrorCode::Conflict),
        ("already_resolved", ErrorCode::AlreadyResolved),
        ("bad_option", ErrorCode::BadOption),
        ("not_revivable", ErrorCode::NotRevivable),
        ("spawn_failed", ErrorCode::SpawnFailed),
        ("agent_error", ErrorCode::AgentError),
        ("timeout", ErrorCode::Timeout),
        ("unknown_agent", ErrorCode::UnknownAgent),
        ("input_overflow", ErrorCode::InputOverflow),
        ("stale", ErrorCode::Stale),
        ("faulted", ErrorCode::Faulted),
        ("proto", ErrorCode::Proto),
        ("unknown_type", ErrorCode::UnknownType),
        ("internal", ErrorCode::Internal),
    ];
    for (text, code) in codes {
        assert_eq!(round_trip::<ErrorCode>(json!(text)), code);
    }
}

#[test]
fn summaries() {
    let s: Summary = round_trip(summary_pty_alive());
    assert_eq!(s.kind, Kind::Pty);
    assert_eq!(s.fault, None);
    let pty = s.pty.unwrap();
    assert_eq!(pty.pid, Some(4242));
    assert!(!pty.fg.unwrap().leader);
    assert_eq!(pty.exit, None);
    assert!(s.acp.is_none());

    let s: Summary = round_trip(summary_pty_dead());
    assert_eq!(s.fault.unwrap().code, FaultCode::LoadFailed);
    let pty = s.pty.unwrap();
    assert_eq!((pty.pid, pty.fg), (None, None));
    let exit = pty.exit.unwrap();
    assert_eq!((exit.code, exit.signal), (Some(0), None));
    assert_eq!(exit.reason, ExitReason::Exited);

    let s: Summary = round_trip(summary_acp());
    assert_eq!(s.kind, Kind::Acp);
    assert!(s.pty.is_none());
    let acp = s.acp.unwrap();
    assert_eq!(acp.activity, Activity::Turn);
    assert_eq!(acp.pending[0].kind, PendingKind::Permission);
    assert_eq!(acp.last.unwrap().outcome, "end_turn");
    assert_eq!((acp.head_seq, acp.seen_seq), (815, 790));
    assert_eq!(acp.mode_id.as_deref(), Some("default"));
    assert_eq!(acp.task.as_deref(), Some("issue 44"));

    let s: Summary = round_trip(summary_acp_fresh_faulted());
    assert_eq!(s.fault.unwrap().code, FaultCode::JournalWrite);
    let acp = s.acp.unwrap();
    assert_eq!(acp.agent_session_id, None);
    assert_eq!(acp.activity, Activity::None);
    assert_eq!(acp.pending[0].kind, PendingKind::Elicitation);
    assert_eq!(acp.last.unwrap().error.unwrap().code, "agent_exited");
    assert_eq!((acp.title, acp.mode_id), (None, None));
}

#[test]
fn exit_reasons() {
    for (text, reason) in [
        ("exited", ExitReason::Exited),
        ("killed", ExitReason::Killed),
        ("hub_restart", ExitReason::HubRestart),
        ("spawn_failed", ExitReason::SpawnFailed),
    ] {
        assert_eq!(round_trip::<ExitReason>(json!(text)), reason);
    }
}

#[test]
fn list_and_watch() {
    let req: HubRequest = round_trip(json!({"t": "list", "rid": 1}));
    assert_eq!(
        req,
        HubRequest::List {
            rid: 1,
            stream: false
        }
    );
    let req: HubRequest = round_trip(json!({"t": "watch", "rid": 2}));
    assert_eq!(
        req,
        HubRequest::Watch {
            rid: 2,
            stream: false
        }
    );

    let msg: HubMessage = round_trip(json!({
        "t": "ok", "rid": 2,
        "sessions": [summary_pty_alive(), summary_pty_dead(), summary_acp()]
    }));
    let HubMessage::Ok { rid, result } = msg else {
        panic!("{msg:?}")
    };
    assert_eq!(rid, 2);
    let reply: SessionsReply = serde_json::from_value(Value::Object(result)).unwrap();
    assert_eq!(reply.sessions.len(), 3);
    assert_eq!(reply.sessions[2].kind, Kind::Acp);
}

#[test]
fn pty_open_requests() {
    let req: HubRequest = round_trip(json!({
        "t": "pty.open", "rid": 4, "sid": "n_k3m9x2", "cols": 120, "rows": 40,
        "spawn": {
            "argv": ["/bin/bash", "-c", "make test"],
            "cwd": "/home/alice/proj/x",
            "cwdFrom": "n_parent",
            "env": {"CANVAS_NODE": "n_k3m9x2", "FOO": "bar"}
        },
        "resume": {"stream": 1791460000000u64, "out": 5120}
    }));
    let HubRequest::PtyOpen {
        spawn: Some(spawn),
        resume: Some(resume),
        ..
    } = req
    else {
        panic!("{req:?}")
    };
    assert_eq!(spawn.cwd_from.as_deref(), Some("n_parent"));
    assert_eq!(spawn.env.unwrap()["FOO"], "bar");
    assert_eq!(
        resume,
        Resume {
            stream: 1791460000000,
            out: 5120
        }
    );

    let req: HubRequest = round_trip(json!({
        "t": "pty.open", "rid": 5, "sid": "n_k3m9x2", "cols": 80, "rows": 24,
        "spawn": {"argv": ["/bin/bash"]}
    }));
    assert!(matches!(
        req,
        HubRequest::PtyOpen {
            spawn: Some(SpawnPty {
                shell: None,
                cwd: None,
                cwd_from: None,
                env: None,
                ..
            }),
            resume: None,
            ..
        }
    ));

    let req: HubRequest = round_trip(json!({
        "t": "pty.open", "rid": 7, "sid": "n_k3m9x2", "cols": 80, "rows": 24,
        "spawn": {"argv": ["nu", "-c", "ls"], "shell": "nu"}
    }));
    let HubRequest::PtyOpen {
        spawn: Some(spawn), ..
    } = req
    else {
        panic!("{req:?}")
    };
    assert_eq!(spawn.shell.as_deref(), Some("nu"));
    assert_eq!(spawn.argv, ["nu", "-c", "ls"]);

    let req: HubRequest =
        round_trip(json!({"t": "pty.open", "rid": 6, "sid": "ghost", "cols": 80, "rows": 24}));
    assert_eq!(
        req,
        HubRequest::PtyOpen {
            rid: 6,
            sid: "ghost".into(),
            cols: 80,
            rows: 24,
            spawn: None,
            resume: None,
            expected_epoch: None,
        }
    );
}

#[test]
fn pty_open_replies() {
    let resumed = PtyOpenReply {
        new: false,
        pid: Some(4242),
        cwd: "/home/alice/proj/x".into(),
        exit: None,
        epoch: 1791460000000,
        stream: 1791460050000,
        out: 9000,
        resumed: true,
        replay: Some("tail\r\n".into()),
    };
    let fresh = PtyOpenReply {
        new: true,
        replay: None,
        resumed: false,
        out: 0,
        ..resumed.clone()
    };
    let corpse = PtyOpenReply {
        new: false,
        pid: None,
        exit: Some(Exit {
            code: None,
            signal: None,
            reason: ExitReason::HubRestart,
            at: 1791460123000,
        }),
        resumed: false,
        replay: Some(String::new()),
        ..resumed.clone()
    };
    let cases = [
        (
            resumed,
            json!({"t": "ok", "rid": 4, "new": false, "pid": 4242, "cwd": "/home/alice/proj/x",
                   "epoch": 1791460000000u64, "stream": 1791460050000u64, "out": 9000,
                   "resumed": true, "replay": "tail\r\n"}),
        ),
        (
            fresh,
            json!({"t": "ok", "rid": 4, "new": true, "pid": 4242, "cwd": "/home/alice/proj/x",
                   "epoch": 1791460000000u64, "stream": 1791460050000u64, "out": 0,
                   "resumed": false}),
        ),
        (
            corpse,
            json!({"t": "ok", "rid": 4, "new": false, "cwd": "/home/alice/proj/x",
                   "exit": {"code": null, "signal": null, "reason": "hub_restart", "at": 1791460123000u64},
                   "epoch": 1791460000000u64, "stream": 1791460050000u64, "out": 9000,
                   "resumed": false, "replay": ""}),
        ),
    ];
    for (reply, expected) in cases {
        let msg = HubMessage::ok(4, &reply);
        assert_eq!(serde_json::to_value(&msg).unwrap(), expected);
        let HubMessage::Ok { result, .. } = round_trip::<HubMessage>(expected) else {
            panic!()
        };
        let back: PtyOpenReply = serde_json::from_value(Value::Object(result)).unwrap();
        assert_eq!(back, reply);
    }
}

#[test]
fn pty_requests_without_reply_and_kill_detach_capture() {
    let req: HubRequest = round_trip(json!({"t": "pty.input", "sid": "n_1", "d": "ls\r"}));
    assert_eq!(
        req,
        HubRequest::PtyInput {
            sid: "n_1".into(),
            d: "ls\r".into(),
            epoch: None,
        }
    );
    let req: HubRequest =
        round_trip(json!({"t": "pty.resize", "sid": "n_1", "cols": 100, "rows": 30}));
    assert_eq!(
        req,
        HubRequest::PtyResize {
            sid: "n_1".into(),
            cols: 100,
            rows: 30,
            epoch: None,
        }
    );
    let req: HubRequest = round_trip(json!({"t": "pty.detach", "rid": 9, "sid": "n_1"}));
    assert_eq!(
        req,
        HubRequest::PtyDetach {
            rid: 9,
            sid: "n_1".into()
        }
    );
    let req: HubRequest =
        round_trip(json!({"t": "pty.kill", "rid": 10, "sid": "n_1", "forget": true}));
    assert_eq!(
        req,
        HubRequest::PtyKill {
            rid: 10,
            sid: "n_1".into(),
            epoch: None,
            forget: true
        }
    );
    let req: HubRequest =
        round_trip(json!({"t": "pty.capture", "rid": 11, "sid": "n_1", "lines": 50}));
    assert_eq!(
        req,
        HubRequest::PtyCapture {
            rid: 11,
            sid: "n_1".into(),
            lines: Some(50)
        }
    );
    let req: HubRequest = round_trip(json!({"t": "pty.capture", "rid": 12, "sid": "n_1"}));
    assert!(matches!(req, HubRequest::PtyCapture { lines: None, .. }));

    let msg = HubMessage::ok(
        11,
        &CaptureReply {
            text: "$ ls\nfile".into(),
        },
    );
    assert_eq!(
        round_trip::<HubMessage>(json!({"t": "ok", "rid": 11, "text": "$ ls\nfile"})),
        msg
    );
}

#[test]
fn pty_and_watch_events() {
    let msg: HubMessage =
        round_trip(json!({"t": "pty.out", "sid": "n_1", "d": "hi\u{fffd}", "out": 6}));
    assert_eq!(
        msg,
        HubMessage::PtyOut {
            sid: "n_1".into(),
            d: "hi\u{fffd}".into(),
            out: 6
        }
    );
    let msg: HubMessage = round_trip(
        json!({"t": "pty.fg", "sid": "n_1", "comm": "nvim", "cwd": "/home/alice/proj/x"}),
    );
    assert!(matches!(msg, HubMessage::PtyFg { .. }));
    let msg: HubMessage = round_trip(
        json!({"t": "pty.exit", "sid": "n_1", "code": null, "signal": 9, "reason": "killed"}),
    );
    assert_eq!(
        msg,
        HubMessage::PtyExit {
            sid: "n_1".into(),
            code: None,
            signal: Some(9),
            reason: ExitReason::Killed
        }
    );
    let msg: HubMessage = round_trip(json!({"t": "session", "session": summary_acp()}));
    let HubMessage::Session { session } = msg else {
        panic!("{msg:?}")
    };
    assert_eq!(session.sid, "n_agent1");
    let msg: HubMessage = round_trip(json!({"t": "gone", "sid": "n_1", "epoch": 1791460000000u64}));
    assert_eq!(
        msg,
        HubMessage::Gone {
            sid: "n_1".into(),
            epoch: 1791460000000
        }
    );
}

#[test]
fn unknown_t_is_unknown() {
    let req: HubRequest =
        serde_json::from_str(r#"{"t":"acp.fork","rid":5,"sid":"n_1","into":"n_2"}"#).unwrap();
    assert_eq!(req, HubRequest::Unknown);
    let msg: HubMessage =
        serde_json::from_str(r#"{"t":"acp.usage","sid":"n_1","tokens":{"used":1}}"#).unwrap();
    assert_eq!(msg, HubMessage::Unknown);
}

#[test]
fn unknown_fields_are_ignored() {
    let req: HubRequest =
        serde_json::from_str(r#"{"t":"pty.input","sid":"n_1","d":"x","prio":3}"#).unwrap();
    assert_eq!(
        req,
        HubRequest::PtyInput {
            sid: "n_1".into(),
            d: "x".into(),
            epoch: None,
        }
    );
    let req: HubRequest = serde_json::from_str(
        r#"{"t":"pty.open","rid":1,"sid":"a","cols":80,"rows":24,"respawn":true,
            "spawn":{"argv":["sh"],"nice":5},"resume":{"stream":1,"out":2,"crc":0}}"#,
    )
    .unwrap();
    assert!(matches!(
        req,
        HubRequest::PtyOpen {
            spawn: Some(_),
            resume: Some(_),
            ..
        }
    ));

    let mut summary = summary_acp();
    summary["state"] = json!("running");
    summary["acp"]["usage"] = json!({"used": 1});
    summary["acp"]["pending"][0]["extra"] = json!(true);
    summary["acp"]["last"]["tokens"] = json!(10);
    let parsed: Summary = serde_json::from_value(summary).unwrap();
    assert_eq!(serde_json::to_value(&parsed).unwrap(), summary_acp());

    let mut summary = summary_pty_alive();
    summary["pty"]["fg"]["tty"] = json!("pts/3");
    let parsed: Summary = serde_json::from_value(summary).unwrap();
    assert_eq!(serde_json::to_value(&parsed).unwrap(), summary_pty_alive());

    let msg: HubMessage = serde_json::from_str(
        r#"{"t":"hello","proto":1,"server":"wb-hub","version":"0.1.0","host":"example",
            "pid":1,"startedAt":2,"agents":[{"name":"a","label":"A","icon":"x"}],"tz":"UTC"}"#,
    )
    .unwrap();
    assert!(matches!(msg, HubMessage::Hello { .. }));
    let msg: HubMessage =
        serde_json::from_str(r#"{"t":"gone","sid":"n_1","epoch":3,"why":"forget"}"#).unwrap();
    assert!(matches!(msg, HubMessage::Gone { epoch: 3, .. }));
}

#[test]
fn unknown_enum_values_are_unknown() {
    assert_eq!(
        serde_json::from_value::<ErrorCode>(json!("rate_limited")).unwrap(),
        ErrorCode::Unknown
    );
    assert_eq!(
        serde_json::from_value::<ExitReason>(json!("oom")).unwrap(),
        ExitReason::Unknown
    );
    let mut summary = summary_acp_fresh_faulted();
    summary["kind"] = json!("board");
    summary["fault"]["code"] = json!("disk_gone");
    summary["acp"]["activity"] = json!("compacting");
    summary["acp"]["pending"][0]["kind"] = json!("question");
    let parsed: Summary = serde_json::from_value(summary).unwrap();
    assert_eq!(parsed.kind, Kind::Unknown);
    assert_eq!(parsed.fault.unwrap().code, FaultCode::Unknown);
    let acp = parsed.acp.unwrap();
    assert_eq!(acp.activity, Activity::Unknown);
    assert_eq!(acp.pending[0].kind, PendingKind::Unknown);
}

#[test]
fn missing_rid_is_an_error() {
    assert!(serde_json::from_str::<HubRequest>(r#"{"t":"list"}"#).is_err());
    assert!(serde_json::from_str::<HubRequest>(r#"{"rid":1}"#).is_err());
}

fn session_info_full() -> Value {
    json!({
        "protocolVersion": 1,
        "agentInfo": {"name": "claude-agent-acp", "version": "0.9.0"},
        "agentCapabilities": {"loadSession": true,
                              "promptCapabilities": {"image": true, "audio": false,
                                                     "embeddedContext": true},
                              "sessionCapabilities": {"resume": {}, "close": {}}},
        "promptCapabilities": {"image": true, "audio": false, "embeddedContext": true},
        "authMethods": [{"id": "login", "name": "Log in", "description": null}],
        "modes": {"currentModeId": "default",
                  "availableModes": [{"id": "default", "name": "Default"},
                                     {"id": "plan", "name": "Plan", "description": "Read only"}]},
        "configOptions": [{"id": "model", "name": "Model", "type": "select", "currentValue": "small",
                           "options": [{"value": "small", "name": "Small"}]}],
        "availableCommands": [{"name": "review", "description": "Review the diff", "input": null}],
        "plan": {"entries": [{"content": "Fix it", "priority": "high", "status": "in_progress"}]},
        "usage": {"used": 1200, "size": 200000, "cost": null}
    })
}

fn session_info_empty() -> Value {
    json!({
        "protocolVersion": null, "agentInfo": null, "agentCapabilities": null,
        "promptCapabilities": null, "authMethods": null, "modes": null, "configOptions": null,
        "availableCommands": null, "plan": null, "usage": null
    })
}

#[test]
fn acp_session_info() {
    let info: AcpSessionInfo = round_trip(session_info_full());
    assert_eq!(info.protocol_version, Some(1));
    assert_eq!(info.prompt_capabilities.unwrap()["image"], true);
    assert_eq!(info.modes.unwrap()["availableModes"][1]["id"], "plan");

    let info: AcpSessionInfo = round_trip(session_info_empty());
    assert_eq!(info, AcpSessionInfo::default());
    assert_eq!(
        serde_json::to_value(AcpSessionInfo::default()).unwrap(),
        session_info_empty()
    );

    // A peer that sends fewer fields, or more, still parses.
    let info: AcpSessionInfo =
        serde_json::from_value(json!({"protocolVersion": 1, "configOptions": []})).unwrap();
    assert_eq!(
        info,
        AcpSessionInfo {
            protocol_version: Some(1),
            config_options: Some(json!([])),
            ..AcpSessionInfo::default()
        }
    );
}

#[test]
fn config_values_are_typed() {
    for (wire, expected) in [
        (json!("small"), ConfigValue::String("small".into())),
        (json!("true"), ConfigValue::String("true".into())),
        (json!(""), ConfigValue::String(String::new())),
        (json!(true), ConfigValue::Boolean(true)),
        (json!(false), ConfigValue::Boolean(false)),
    ] {
        let value: ConfigValue = round_trip(wire.clone());
        assert_eq!(value, expected);
        assert_eq!(Value::from(value), wire);
    }
}

#[test]
fn config_values_reject_other_json_shapes() {
    for value in [
        json!(null),
        json!(0),
        json!(-1),
        json!(1.5),
        json!([]),
        json!(["small"]),
        json!({}),
        json!({"value": "small"}),
    ] {
        assert!(serde_json::from_value::<ConfigValue>(value.clone()).is_err());
        let option = json!({"id": "model", "value": value});
        assert!(serde_json::from_value::<ConfigOption>(option.clone()).is_err());
        assert!(
            serde_json::from_value::<HubRequest>(json!({
                "t": "acp.open", "rid": 8, "sid": "n_agent1", "since": 0,
                "spawn": {"agent": "claude", "cwd": "/home/alice/proj/x", "config": [option]}
            }))
            .is_err()
        );
        let error = json!({
            "id": "model", "value": value, "code": "bad_option", "error": "Not offered"
        });
        assert!(serde_json::from_value::<ConfigError>(error.clone()).is_err());
        assert!(
            serde_json::from_value::<AcpOpenReply>(json!({
                "new": true, "summary": summary_acp(), "session": session_info_empty(),
                "head": 1, "from": 1, "reset": true, "configErrors": [error]
            }))
            .is_err()
        );
    }
}

#[test]
fn acp_spawn_config_defaults_and_omits_empty() {
    let wire = json!({"agent": "claude", "cwd": "/home/alice/proj/x"});
    let absent: SpawnAcp = round_trip(wire.clone());
    assert!(absent.config.is_empty());
    let empty: SpawnAcp = serde_json::from_value(json!({
        "agent": "claude", "cwd": "/home/alice/proj/x", "config": []
    }))
    .unwrap();
    assert_eq!(empty, absent);
    assert_eq!(serde_json::to_value(empty).unwrap(), wire);
}

#[test]
fn worktree_branch_and_base_have_the_same_restricted_grammar() {
    let long = "a".repeat(256);
    for name in [
        "",
        "-x",
        "--upload-pack=x",
        "/x",
        "x/",
        "x//y",
        "..",
        "a..b",
        "a/../b",
        ".x",
        "a/.x",
        "x.lock",
        "a.lock/x",
        "HEAD",
        "a b",
        "a@{1}",
        "x^",
        "x~1",
        "x:y",
        "\0",
        "\n",
        "\u{7f}",
        "ä",
        &long,
    ] {
        for (branch, base) in [(name, "ok"), ("ok", name)] {
            assert!(
                !WorktreeRequest {
                    branch: branch.into(),
                    base: Some(base.into())
                }
                .valid(),
                "{name:?}"
            );
        }
    }
    for name in [
        "a",
        "feat/ABC_1.2-3",
        "origin/main",
        "deadbeef",
        &long[..255],
    ] {
        assert!(
            WorktreeRequest {
                branch: name.into(),
                base: Some(name.into())
            }
            .valid(),
            "{name:?}"
        );
    }
}

#[test]
fn task_reference_bounds_and_normalization() {
    let full = "é".repeat(wb_proto::limits::TASK_MAX / 2);
    let padded = format!("  {full}  ");
    assert_eq!(normalize_task(&padded), Ok(Some(full.as_str())));
    assert!(normalize_task(&format!("{full}a")).is_err());
    assert_eq!(normalize_task(" \u{2003} "), Ok(None));
    assert_eq!(normalize_task(" مهمة 44 "), Ok(Some("مهمة 44")));
    for c in [
        '\0'..='\u{1f}',
        '\u{7f}'..='\u{9f}',
        '\u{061c}'..='\u{061c}',
        '\u{200e}'..='\u{200f}',
        '\u{2028}'..='\u{202e}',
        '\u{2066}'..='\u{2069}',
    ]
    .into_iter()
    .flatten()
    {
        assert!(
            normalize_task(&format!("task{c}")).is_err(),
            "U+{:04X}",
            c as u32
        );
    }
}

#[test]
fn acp_spawn_config_preserves_order_and_duplicates() {
    let req: HubRequest = round_trip(json!({
        "t": "acp.open", "rid": 8, "sid": "n_agent1", "since": 0,
        "spawn": {
            "agent": "claude", "cwd": "/home/alice/proj/x",
            "config": [
                {"id": "model", "value": "small"},
                {"id": "thinking", "value": true},
                {"id": "model", "value": "large"},
                {"id": "thinking", "value": false}
            ]
        }
    }));
    let HubRequest::AcpOpen {
        spawn: Some(spawn), ..
    } = req
    else {
        panic!("{req:?}")
    };
    assert_eq!(
        spawn.config,
        vec![
            ConfigOption {
                id: "model".into(),
                value: ConfigValue::String("small".into()),
            },
            ConfigOption {
                id: "thinking".into(),
                value: ConfigValue::Boolean(true),
            },
            ConfigOption {
                id: "model".into(),
                value: ConfigValue::String("large".into()),
            },
            ConfigOption {
                id: "thinking".into(),
                value: ConfigValue::Boolean(false),
            },
        ]
    );
}

#[test]
fn acp_open_requests() {
    let req: HubRequest = round_trip(json!({
        "t": "acp.open", "rid": 8, "sid": "n_agent1", "since": 0,
        "spawn": {"agent": "claude", "cwd": "/home/alice/proj/x", "task": "issue 44"}
    }));
    assert_eq!(
        req,
        HubRequest::AcpOpen {
            rid: 8,
            sid: "n_agent1".into(),
            since: 0,
            epoch: None,
            spawn: Some(SpawnAcp {
                agent: "claude".into(),
                cwd: "/home/alice/proj/x".into(),
                host: None,
                config: Vec::new(),
                worktree: None,
                task: Some("issue 44".into()),
                fork: None,
                first_prompt_mode: None,
                policy: None,
            })
        }
    );

    let req: HubRequest = round_trip(json!({
        "t": "acp.open", "rid": 8, "sid": "n_agent1", "since": 0,
        "spawn": {"agent": "pi", "cwd": "/home/alice/proj/x", "host": "laptop"}
    }));
    let HubRequest::AcpOpen {
        spawn: Some(spawn), ..
    } = req
    else {
        panic!("{req:?}")
    };
    assert_eq!(spawn.host.as_deref(), Some("laptop"));

    let req: HubRequest = round_trip(json!({
        "t": "acp.open", "rid": 8, "sid": "n_agent1", "since": 0,
        "spawn": {"agent": "claude", "cwd": "/home/alice/proj/x",
                  "fork": {"session": "c0ffee", "cursor": "after:u7"},
                  "firstPromptMode": "default"}
    }));
    let HubRequest::AcpOpen {
        spawn: Some(spawn), ..
    } = req
    else {
        panic!("{req:?}")
    };
    assert_eq!(spawn.first_prompt_mode.as_deref(), Some("default"));
    let from = spawn.fork.unwrap();
    assert_eq!((&*from.session, &*from.cursor), ("c0ffee", "after:u7"));

    let req: HubRequest = round_trip(json!({
        "t": "acp.open", "rid": 9, "sid": "n_agent1", "since": 790,
        "epoch": 1791460000000u64
    }));
    assert_eq!(
        req,
        HubRequest::AcpOpen {
            rid: 9,
            sid: "n_agent1".into(),
            since: 790,
            epoch: Some(1791460000000),
            spawn: None
        }
    );

    let req: HubRequest =
        round_trip(json!({"t": "acp.open", "rid": 10, "sid": "n_agent1", "since": 0}));
    assert!(matches!(
        req,
        HubRequest::AcpOpen {
            epoch: None,
            spawn: None,
            ..
        }
    ));
}

#[test]
fn acp_open_replies() {
    let reply = AcpOpenReply {
        new: false,
        summary: serde_json::from_value(summary_acp()).unwrap(),
        session: serde_json::from_value(session_info_full()).unwrap(),
        head: 815,
        from: 120,
        reset: false,
        config_errors: Vec::new(),
    };
    let json = json!({
        "t": "ok", "rid": 9, "new": false, "summary": summary_acp(),
        "session": session_info_full(), "head": 815, "from": 120, "reset": false
    });
    assert_eq!(
        serde_json::to_value(HubMessage::ok(9, &reply)).unwrap(),
        json
    );
    let msg: HubMessage = round_trip(json);
    let HubMessage::Ok { rid: 9, result } = msg else {
        panic!("{msg:?}")
    };
    let back: AcpOpenReply = serde_json::from_value(Value::Object(result)).unwrap();
    assert_eq!(back, reply);

    let fresh: AcpOpenReply = round_trip(json!({
        "new": true, "summary": summary_acp_fresh_faulted(), "session": session_info_empty(),
        "head": 0, "from": 1, "reset": true
    }));
    assert!(fresh.new && fresh.reset);
    assert_eq!(fresh.session, AcpSessionInfo::default());
    assert!(fresh.config_errors.is_empty());
}

#[test]
fn acp_open_config_errors_default_and_omit_empty() {
    let wire = json!({
        "new": true, "summary": summary_acp(), "session": session_info_empty(),
        "head": 1, "from": 1, "reset": true
    });
    let absent: AcpOpenReply = round_trip(wire.clone());
    assert!(absent.config_errors.is_empty());
    let mut with_empty = wire.clone();
    with_empty["configErrors"] = json!([]);
    let empty: AcpOpenReply = serde_json::from_value(with_empty).unwrap();
    assert_eq!(empty, absent);
    assert_eq!(serde_json::to_value(empty).unwrap(), wire);
}

#[test]
fn acp_open_config_errors_preserve_order_and_duplicates() {
    let wire = json!({
        "new": true, "summary": summary_acp(), "session": session_info_empty(),
        "head": 1, "from": 1, "reset": true,
        "configErrors": [
            {"id": "model", "value": "missing", "code": "bad_option", "error": "Not offered"},
            {"id": "thinking", "value": true, "code": "agent_error", "error": "Rejected"},
            {"id": "model", "value": "large", "code": "timeout", "error": "No response"}
        ]
    });
    let reply: AcpOpenReply = round_trip(wire.clone());
    assert_eq!(
        reply.config_errors,
        vec![
            ConfigError {
                id: "model".into(),
                value: ConfigValue::String("missing".into()),
                code: ErrorCode::BadOption,
                error: "Not offered".into(),
            },
            ConfigError {
                id: "thinking".into(),
                value: ConfigValue::Boolean(true),
                code: ErrorCode::AgentError,
                error: "Rejected".into(),
            },
            ConfigError {
                id: "model".into(),
                value: ConfigValue::String("large".into()),
                code: ErrorCode::Timeout,
                error: "No response".into(),
            },
        ]
    );
    let mut expected = wire;
    expected["t"] = json!("ok");
    expected["rid"] = json!(8);
    assert_eq!(
        serde_json::to_value(HubMessage::ok(8, &reply)).unwrap(),
        expected
    );
}

#[test]
fn acp_requests() {
    let blocks = json!([
        {"type": "text", "text": "Fix the flaky test"},
        {"type": "resource_link", "uri": "file:///home/alice/proj/x/a.rs", "name": "a.rs"}
    ]);
    let req: HubRequest =
        round_trip(json!({"t": "acp.prompt", "rid": 11, "sid": "n_agent1", "prompt": blocks}));
    let HubRequest::AcpPrompt { prompt, .. } = req else {
        panic!("{req:?}")
    };
    assert_eq!(prompt.len(), 2);
    assert_eq!(prompt[0]["text"], "Fix the flaky test");

    let selected = json!({"outcome": "selected", "optionId": "allow"});
    let req: HubRequest = round_trip(json!({
        "t": "acp.permission", "rid": 12, "sid": "n_agent1", "req": 812,
        "epoch": 1791460000000u64, "outcome": selected
    }));
    assert_eq!(
        req,
        HubRequest::AcpPermission {
            rid: 12,
            sid: "n_agent1".into(),
            req: 812,
            epoch: 1791460000000,
            outcome: selected
        }
    );
    round_trip::<HubRequest>(json!({
        "t": "acp.permission", "rid": 13, "sid": "n_agent1", "req": 812,
        "epoch": 1791460000000u64, "outcome": {"outcome": "cancelled"}
    }));

    let accept = json!({"action": "accept", "content": {"branch": "dev", "tags": ["a"]}});
    let req: HubRequest = round_trip(json!({
        "t": "acp.elicitation", "rid": 14, "sid": "n_agent1", "req": 813,
        "epoch": 1791460000000u64, "response": accept
    }));
    assert_eq!(
        req,
        HubRequest::AcpElicitation {
            rid: 14,
            sid: "n_agent1".into(),
            req: 813,
            epoch: 1791460000000,
            response: accept
        }
    );

    let sid = || "n_agent1".to_owned();
    for (json, expected) in [
        (
            json!({"t": "acp.detach", "rid": 15, "sid": "n_agent1"}),
            HubRequest::AcpDetach {
                rid: 15,
                sid: sid(),
            },
        ),
        (
            json!({"t": "acp.cancel", "rid": 16, "sid": "n_agent1"}),
            HubRequest::AcpCancel {
                rid: 16,
                sid: sid(),
                epoch: None,
            },
        ),
        (
            json!({"t": "acp.set_mode", "rid": 17, "sid": "n_agent1", "modeId": "plan"}),
            HubRequest::AcpSetMode {
                rid: 17,
                sid: sid(),
                epoch: None,
                mode_id: "plan".into(),
            },
        ),
        (
            json!({"t": "acp.set_config_option", "rid": 22, "sid": "n_agent1",
                   "epoch": 42, "configId": "thinking", "value": true}),
            HubRequest::AcpSetConfigOption {
                rid: 22,
                sid: sid(),
                epoch: 42,
                check_epoch_first: false,
                config_id: "thinking".into(),
                value: json!(true),
            },
        ),
        (
            json!({"t": "acp.set_task", "rid": 23, "sid": "n_agent1", "task": null}),
            HubRequest::AcpSetTask {
                rid: 23,
                sid: sid(),
                task: None,
            },
        ),
        (
            json!({"t": "acp.seen", "rid": 18, "sid": "n_agent1", "seq": 815}),
            HubRequest::AcpSeen {
                rid: 18,
                sid: sid(),
                seq: 815,
            },
        ),
        (
            json!({"t": "acp.revive", "rid": 19, "sid": "n_agent1"}),
            HubRequest::AcpRevive {
                rid: 19,
                sid: sid(),
                epoch: None,
            },
        ),
        (
            json!({"t": "acp.authenticate", "rid": 20, "sid": "n_agent1", "methodId": "login"}),
            HubRequest::AcpAuthenticate {
                rid: 20,
                sid: sid(),
                method_id: "login".into(),
                epoch: None,
            },
        ),
        (
            json!({"t": "acp.kill", "rid": 21, "sid": "n_agent1", "forget": true}),
            HubRequest::AcpKill {
                rid: 21,
                sid: sid(),
                epoch: None,
                forget: true,
                idle: false,
            },
        ),
        (
            json!({"t": "acp.kill", "rid": 22, "sid": "n_agent1", "forget": false, "idle": true}),
            HubRequest::AcpKill {
                rid: 22,
                sid: sid(),
                epoch: None,
                forget: false,
                idle: true,
            },
        ),
        (
            json!({"t": "acp.remove_worktree", "rid": 23, "sid": "n_agent1"}),
            HubRequest::AcpRemoveWorktree {
                rid: 23,
                sid: sid(),
            },
        ),
    ] {
        assert_eq!(round_trip::<HubRequest>(json), expected);
    }
}

#[test]
fn acp_requests_need_their_fields() {
    for line in [
        r#"{"t":"acp.open","sid":"n_1","since":0}"#,
        r#"{"t":"acp.open","rid":1,"sid":"n_1"}"#,
        r#"{"t":"acp.open","rid":1,"sid":"n_1","since":0,"spawn":{"agent":"claude"}}"#,
        r#"{"t":"acp.prompt","rid":1,"sid":"n_1","prompt":{"type":"text"}}"#,
        r#"{"t":"acp.permission","rid":1,"sid":"n_1","req":2,"outcome":{"outcome":"cancelled"}}"#,
        r#"{"t":"acp.elicitation","rid":1,"sid":"n_1","epoch":3,"response":{"action":"cancel"}}"#,
        r#"{"t":"acp.set_mode","rid":1,"sid":"n_1"}"#,
        r#"{"t":"acp.set_config_option","rid":1,"sid":"n_1","configId":"model","value":"small"}"#,
        r#"{"t":"acp.set_config_option","rid":1,"sid":"n_1","epoch":3,"value":"small"}"#,
        r#"{"t":"acp.set_config_option","rid":1,"sid":"n_1","epoch":3,"configId":"model"}"#,
        r#"{"t":"acp.set_task","rid":1,"sid":"n_1"}"#,
        r#"{"t":"acp.seen","rid":1,"sid":"n_1"}"#,
        r#"{"t":"acp.kill","rid":1,"sid":"n_1"}"#,
    ] {
        assert!(serde_json::from_str::<HubRequest>(line).is_err(), "{line}");
    }
}

#[test]
fn acp_events() {
    let ev = json!({"seq": 812, "ts": 1791460120000u64, "e": "permission",
                    "toolCall": {"toolCallId": "c1", "title": "Run `rm -rf build`"},
                    "options": [{"optionId": "allow", "name": "Allow", "kind": "allow_once"}]});
    let msg: HubMessage = round_trip(json!({"t": "acp.ev", "sid": "n_agent1", "ev": ev}));
    let HubMessage::AcpEv { sid, ev } = msg else {
        panic!("{msg:?}")
    };
    assert_eq!(sid, "n_agent1");
    assert_eq!(ev.seq, 812);
    assert!(matches!(ev.body, EventBody::Permission { .. }));

    let msg: HubMessage = round_trip(json!({
        "t": "acp.replayed", "sid": "n_agent1", "head": 815, "truncated": true
    }));
    assert_eq!(
        msg,
        HubMessage::AcpReplayed {
            sid: "n_agent1".into(),
            head: 815,
            truncated: true
        }
    );

    let msg: HubMessage = round_trip(json!({
        "t": "acp.info", "sid": "n_agent1", "summary": summary_acp(),
        "session": session_info_full()
    }));
    let HubMessage::AcpInfo {
        sid,
        summary,
        session,
    } = msg
    else {
        panic!("{msg:?}")
    };
    assert_eq!(sid, "n_agent1");
    assert_eq!(summary.acp.unwrap().head_seq, 815);
    assert_eq!(session.usage.unwrap()["size"], 200000);
}

/// An `acp.ev` whose event kind this version does not know still arrives, with its
/// cursor, so a client can skip it and move on.
#[test]
fn acp_ev_with_an_unknown_event_kind() {
    let msg: HubMessage = serde_json::from_str(
        r#"{"t":"acp.ev","sid":"n_1","ev":{"seq":5,"ts":6,"e":"compaction","tokens":10}}"#,
    )
    .unwrap();
    let HubMessage::AcpEv { ev, .. } = msg else {
        panic!("{msg:?}")
    };
    assert_eq!((ev.seq, ev.ts, ev.body), (5, 6, EventBody::Unknown));
}

#[test]
fn acp_policy_wire_contract_and_legacy_defaults() {
    let rules = json!({"rules":[{"action":"allow","kinds":["read"],"roots":["$cwd"]}]});
    let spawn: SpawnAcp = round_trip(json!({
        "agent":"claude", "cwd":"/work", "policy":rules
    }));
    assert_eq!(serde_json::to_value(spawn.policy.unwrap()).unwrap(), rules);
    let legacy: SpawnAcp = round_trip(json!({"agent":"claude", "cwd":"/work"}));
    assert_eq!(legacy.policy, None);
    assert!(
        serde_json::from_value::<SpawnAcp>(json!({
            "agent":"claude", "cwd":"/work", "policy":null
        }))
        .is_err()
    );
    let empty: SpawnAcp = round_trip(json!({
        "agent":"claude", "cwd":"/work", "policy":{"rules":[]}
    }));
    assert!(empty.policy.unwrap().rules.is_empty());

    let req: HubRequest = round_trip(json!({
        "t":"acp.set_policy", "rid":24, "sid":"n_agent1", "epoch":42,
        "policy":rules
    }));
    assert!(matches!(
        req,
        HubRequest::AcpSetPolicy {
            rid: 24,
            epoch: 42,
            ..
        }
    ));
    let clear: HubRequest = round_trip(json!({
        "t":"acp.set_policy", "rid":25, "sid":"n_agent1", "epoch":42,
        "policy":{"rules":[]}
    }));
    let HubRequest::AcpSetPolicy { policy, .. } = clear else {
        panic!("{clear:?}")
    };
    assert!(policy.rules.is_empty());
    for malformed in [json!(null), json!({}), json!({"rules":[], "typo":true})] {
        assert!(
            serde_json::from_value::<HubRequest>(json!({
                "t":"acp.set_policy", "rid":26, "sid":"n_agent1", "epoch":42,
                "policy":malformed
            }))
            .is_err()
        );
    }
}

#[test]
fn acp_facts_policy_is_optional_and_empty_is_canonicalized() {
    let legacy: Summary = round_trip(summary_acp());
    assert_eq!(legacy.acp.unwrap().policy, None);
    let mut wire = summary_acp();
    wire["acp"]["policy"] = json!({"rules":[{"action":"reject"}]});
    let summary: Summary = round_trip(wire);
    assert_eq!(summary.acp.unwrap().policy.unwrap().rules.len(), 1);

    for empty in [json!({"rules":[]}), Value::Null] {
        let mut wire = summary_acp();
        wire["acp"]["policy"] = empty;
        let summary: Summary = serde_json::from_value(wire).unwrap();
        assert_eq!(summary.acp.as_ref().unwrap().policy, None);
        assert_eq!(serde_json::to_value(summary).unwrap(), summary_acp());
    }
}
