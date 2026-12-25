//! Answers that come after their request timed out, and an agent that closed its input.

use super::*;

const LONGER: Duration = Duration::from_secs(31);

/// A session in the mode `ask` whose requests the test reads and answers itself.
struct Live {
    acp: Acp,
    rx: mpsc::Receiver<Cmd>,
    writes: mpsc::UnboundedReceiver<Vec<u8>>,
    out: Arc<OutQ>,
    _dir: tempfile::TempDir,
}

fn model(value: &str) -> Value {
    json!([{"id": "model", "name": "Model", "type": "select", "currentValue": value,
            "options": [{"value": "small", "name": "Small"}, {"value": "large", "name": "Large"}]}])
}

/// The options of [`model`] and one with this id for the mode.
fn with_mode(id: &str, value: &str) -> Value {
    let choices = json!([{"value": "ask", "name": "Ask"}, {"value": "auto", "name": "Auto"}]);
    let mut list = model("small");
    list.as_array_mut()
        .unwrap()
        .push(json!({"id": id, "name": "Mode", "category": "mode",
        "type": "select", "currentValue": value, "options": choices}));
    list
}

/// Waits on the fifo `hold` for good, with nothing but the shell.
const HOLD: &str = "exec 3<>hold; read -r _ <&3";

fn fifo(dir: &Path, name: &str) {
    let made = std::process::Command::new("mkfifo")
        .arg(dir.join(name))
        .status();
    assert!(made.unwrap().success());
}

async fn live() -> Live {
    let dir = tempfile::tempdir().unwrap();
    fifo(dir.path(), "hold");
    let (mut acp, rx) = dormant(dir.path()).await;
    configure_test_agent(&mut acp, HOLD);
    acp.spawn(SpawnVia::New).await.unwrap();
    let modes = json!({"currentModeId": "ask", "availableModes": [
        {"id": "ask", "name": "Ask"}, {"id": "auto", "name": "Auto"}, {"id": "plan", "name": "Plan"}]});
    assert!(acp.record(EventBody::Session {
        via: SessionVia::New,
        session_id: "s".into(),
        modes: Some(modes),
        config_options: Some(model("small")),
    }));
    let writes = (acp.proc.as_mut().unwrap().agent.stdin.as_mut().unwrap()).capture();
    Live {
        acp,
        rx,
        writes,
        out: Arc::default(),
        _dir: dir,
    }
}

impl Live {
    async fn act(&mut self, act: Act) {
        let reply = Reply::for_test(1, self.out.clone());
        self.acp.act(act, reply).await;
    }

    /// Asks for a mode; the id of the request to the agent.
    async fn mode(&mut self, mode: &str) -> u64 {
        self.act(Act::SetMode(mode.into())).await;
        self.sent("session/set_mode")
    }

    async fn model(&mut self, value: &str) -> u64 {
        self.act(Act::SetConfigOption {
            epoch: self.acp.created_at,
            config_id: "model".into(),
            value: value.into(),
        })
        .await;
        self.sent("session/set_config_option")
    }

    fn sent(&mut self, method: &str) -> u64 {
        let request: Value = serde_json::from_slice(&self.writes.try_recv().unwrap()).unwrap();
        assert_eq!(request["method"], method);
        request["id"].as_u64().unwrap()
    }

    /// The agent says that it is in the mode `auto` now, and nobody has read that yet.
    fn unread_mode(&mut self) -> tokio::sync::mpsc::Sender<Out> {
        let (agent, stdout) = tokio::sync::mpsc::channel(1);
        let mode = json!({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s",
            "update": {"sessionUpdate": "current_mode_update", "currentModeId": "auto"}}});
        let Value::Object(mode) = mode else {
            unreachable!()
        };
        assert!(agent.try_send(Out::Msg(mode)).is_ok());
        self.acp.proc.as_mut().unwrap().agent.stdout = stdout;
        agent
    }

    async fn reply(&self) -> Value {
        next_reply(&self.out).await
    }

    async fn silence(&mut self) {
        tokio::time::pause();
        tokio::time::advance(LONGER).await;
        tokio::time::resume();
        self.acp.rpc_timeout();
        assert_eq!(self.reply().await["code"], "timeout");
    }

    async fn answer(&mut self, id: u64, result: Value) {
        let Value::Object(msg) = json!({"jsonrpc": "2.0", "id": id, "result": result}) else {
            unreachable!()
        };
        self.acp.agent_message(msg).await;
    }

    async fn refuse(&mut self, id: u64) {
        let Value::Object(msg) =
            json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": "no"}})
        else {
            unreachable!()
        };
        self.acp.agent_message(msg).await;
    }

    async fn no_more_replies(&self) {
        self.out.push_reply(Arc::from(&br#"{"t":"sentinel"}"#[..]));
        assert_eq!(self.reply().await["t"], "sentinel");
    }

    /// What the journal, the summary for the lists and the facts say of mode and model.
    fn shown(&self) -> (String, String) {
        let summary = self.acp.published.as_ref().unwrap().0.acp.as_ref().unwrap();
        let mut stored = Facts::default();
        for event in journal(&self.acp.path("jsonl")) {
            stored.apply(&serde_json::from_value(event).unwrap());
        }
        assert_eq!(stored.mode_id, self.acp.facts.mode_id);
        assert_eq!(summary.mode_id, stored.mode_id);
        assert_eq!(summary.config_options, stored.config_options);
        let model = &stored.config_options.unwrap()[0]["currentValue"];
        (stored.mode_id.unwrap(), model.as_str().unwrap().to_owned())
    }

    /// Whether the agent is given a prompt now.
    async fn prompted(&mut self) -> bool {
        self.act(Act::Prompt(vec![json!({"type": "text", "text": "go"})]))
            .await;
        let reply = self.reply().await;
        if reply["t"] == "ok" {
            self.sent("session/prompt");
            return true;
        }
        assert_eq!(reply["code"], "conflict", "{reply}");
        assert!(self.writes.try_recv().is_err());
        false
    }
}

fn journal(path: &Path) -> Vec<Value> {
    let text = fs::read_to_string(path).unwrap();
    (text.lines())
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

fn ways(events: &[Value], kind: &str) -> usize {
    events.iter().filter(|event| event["e"] == kind).count()
}

#[tokio::test]
async fn a_change_that_the_agent_makes_after_the_timeout_is_recorded() {
    let mut s = live().await;
    let mode = s.mode("auto").await;
    s.silence().await;
    assert_eq!(s.shown(), ("ask".into(), "small".into()));
    s.answer(mode, json!({})).await;
    assert_eq!(s.shown(), ("auto".into(), "small".into()));

    let option = s.model("large").await;
    s.silence().await;
    s.answer(option, json!({"configOptions": model("large")}))
        .await;
    assert_eq!(s.shown(), ("auto".into(), "large".into()));
    // Only the first answer to a request counts.
    s.answer(option, json!({"configOptions": model("small")}))
        .await;
    assert_eq!(s.shown(), ("auto".into(), "large".into()));
    s.no_more_replies().await;
}

#[tokio::test]
async fn a_refusal_after_the_timeout_changes_nothing() {
    let mut s = live().await;
    let mode = s.mode("auto").await;
    s.silence().await;
    let option = s.model("large").await;
    s.silence().await;
    let malformed = s.model("large").await;
    s.silence().await;
    let before = journal(&s.acp.path("jsonl"));
    s.refuse(mode).await;
    s.refuse(option).await;
    s.answer(malformed, json!({"configOptions": 3})).await;
    assert_eq!(journal(&s.acp.path("jsonl")), before);
    assert_eq!(s.shown(), ("ask".into(), "small".into()));
    s.no_more_replies().await;
}

#[tokio::test]
async fn of_two_changes_the_agents_answers_decide_what_is_shown() {
    // The list says what the agent has, whichever request it answers.
    let mut s = live().await;
    let first = s.model("large").await;
    s.silence().await;
    let second = s.model("small").await;
    s.answer(second, json!({"configOptions": model("small")}))
        .await;
    assert_eq!(s.reply().await["t"], "ok");
    s.answer(first, json!({"configOptions": model("large")}))
        .await;
    assert_eq!(s.shown().1, "large");

    // In the order asked, the second is the last word.
    let first = s.mode("plan").await;
    s.silence().await;
    let second = s.mode("auto").await;
    s.answer(first, json!({})).await;
    assert_eq!(s.shown().0, "plan");
    s.answer(second, json!({})).await;
    assert_eq!(s.reply().await["t"], "ok");
    assert_eq!(s.shown().0, "auto");

    // A refused second leaves the first, whenever that is answered.
    let first = s.mode("plan").await;
    s.silence().await;
    let second = s.mode("ask").await;
    s.refuse(second).await;
    assert_eq!(s.reply().await["code"], "agent_error");
    s.answer(first, json!({})).await;
    assert_eq!(s.shown().0, "plan");

    // Such an answer names no mode, so an earlier request does not undo a later one, and
    // the session says that it is not sure.
    let first = s.mode("auto").await;
    s.silence().await;
    let second = s.mode("ask").await;
    s.answer(second, json!({})).await;
    assert_eq!(s.reply().await["t"], "ok");
    s.answer(first, json!({})).await;
    assert_eq!(s.shown().0, "ask");
    let events = journal(&s.acp.path("jsonl"));
    let last = events.last().unwrap();
    assert_eq!(
        (&last["e"], &last["level"]),
        (&json!("notice"), &json!("warn")),
        "{last}"
    );
    assert!(last["text"].as_str().unwrap().contains("auto"), "{last}");
    s.no_more_replies().await;
}

#[tokio::test]
async fn a_first_prompt_that_needs_a_mode_waits_for_every_change() {
    let mut s = live().await;
    s.acp.meta.first_prompt_mode = Some("ask".into());
    let mode = s.mode("auto").await;
    s.silence().await;
    assert!(!s.prompted().await, "the agent may still go to auto");
    s.answer(mode, json!({})).await;
    assert!(!s.prompted().await);
    // An option can change the mode too.
    let mode = s.mode("ask").await;
    s.answer(mode, json!({})).await;
    assert_eq!(s.reply().await["t"], "ok");
    let option = s.model("large").await;
    s.silence().await;
    assert!(!s.prompted().await);
    s.refuse(option).await;

    // Which of two modes the agent is in is not known when it answers the first one last.
    let first = s.mode("auto").await;
    s.silence().await;
    let second = s.mode("ask").await;
    s.answer(second, json!({})).await;
    assert_eq!(s.reply().await["t"], "ok");
    assert!(!s.prompted().await);
    s.answer(first, json!({})).await;
    assert!(!s.prompted().await, "it answered auto last");
    let again = s.mode("ask").await;
    s.answer(again, json!({})).await;
    assert_eq!(s.reply().await["t"], "ok");
    assert!(s.prompted().await);
}

#[tokio::test]
async fn an_answer_under_way_does_not_make_an_unsure_mode_known() {
    let mut s = live().await;
    s.acp.meta.first_prompt_mode = Some("ask".into());
    let first = s.mode("auto").await;
    let second = s.mode("plan").await;
    let third = s.mode("ask").await;
    // Answered as plan, auto, ask: the agent may have made them in any order.
    for id in [second, first, third] {
        s.answer(id, json!({})).await;
        assert_eq!(s.reply().await["t"], "ok");
    }
    assert!(!s.prompted().await, "asked for before the order was wrong");
    let again = s.mode("ask").await;
    s.answer(again, json!({})).await;
    assert_eq!(s.reply().await["t"], "ok");
    assert!(s.prompted().await);
}

/// It made some change, and an option can change the mode.
#[tokio::test]
async fn after_a_success_without_options_the_mode_is_not_known() {
    let mut s = live().await;
    s.acp.meta.first_prompt_mode = Some("ask".into());
    let option = s.model("large").await;
    s.answer(option, json!({})).await;
    assert_eq!(s.reply().await["code"], "agent_error");
    assert!(!s.prompted().await);
    let mode = s.mode("ask").await;
    s.answer(mode, json!({})).await;
    assert_eq!(s.reply().await["t"], "ok");
    assert!(s.prompted().await);
}

/// The answer to an option holds the whole list, and that can name the mode.
#[tokio::test]
async fn a_list_that_names_the_mode_makes_it_known() {
    let mut s = live().await;
    s.acp.meta.first_prompt_mode = Some("ask".into());
    let unclear = s.model("large").await;
    s.answer(unclear, json!({})).await;
    assert_eq!(s.reply().await["code"], "agent_error");
    for (id, value, known) in [
        ("mode", "auto", false),
        ("permissions", "auto", false),
        ("permissions", "ask", true),
    ] {
        let option = s.model("small").await;
        s.answer(option, json!({"configOptions": with_mode(id, value)}))
            .await;
        assert_eq!(s.reply().await["t"], "ok");
        assert_eq!(s.prompted().await, known, "{id} {value}");
    }
}

/// An agent need not give the older list of modes beside its options.
#[tokio::test]
async fn a_mode_that_only_the_options_name_is_known() {
    let mut s = live().await;
    s.acp.meta.first_prompt_mode = Some("ask".into());
    for (options, known) in [
        (model("small"), false),
        (with_mode("mode", "auto"), false),
        (with_mode("mode", "ask"), true),
    ] {
        assert!(s.acp.record(EventBody::Session {
            via: SessionVia::New,
            session_id: "s".into(),
            modes: None,
            config_options: Some(options),
        }));
        assert_eq!(s.acp.prompt_ready().is_ok(), known);
    }
}

#[tokio::test]
async fn a_broken_list_of_options_leaves_the_mode_open() {
    let mut s = live().await;
    s.acp.meta.first_prompt_mode = Some("ask".into());
    assert!(s.acp.record(EventBody::Session {
        via: SessionVia::New,
        session_id: "s".into(),
        modes: None,
        config_options: Some(with_mode("mode", "ask")),
    }));
    let mut broken = with_mode("mode", "auto");
    broken.as_array_mut().unwrap().push(json!({"id": "x"}));
    for (session, known) in [("another", true), ("s", false)] {
        let update = json!({"sessionUpdate": "config_option_update", "configOptions": broken});
        let params = json!({"sessionId": session, "update": update});
        s.acp.notification("session/update", params);
        assert_eq!(s.acp.prompt_ready().is_ok(), known);
    }
}

#[tokio::test]
async fn a_held_prompt_is_told_of_although_a_newer_change_has_time_left() {
    let mut s = live().await;
    s.acp.meta.first_prompt_mode = Some("ask".into());
    s.mode("auto").await;
    s.silence().await;
    s.mode("ask").await;
    s.acp.say_held("why");
    let events = journal(&s.acp.path("jsonl"));
    assert_eq!(events.last().unwrap()["e"], "notice");
}

#[tokio::test]
async fn an_accepted_first_prompt_that_is_held_back_says_so_once() {
    let mut s = live().await;
    s.acp.meta.first_prompt_mode = Some("ask".into());
    s.act(Act::SubmitPrompt {
        submission_id: "key".into(),
        content: PromptContent::Text { text: "go".into() },
    })
    .await;
    assert_eq!(s.reply().await["t"], "ok");
    // Before it goes out somebody changes the mode, and the agent never answers.
    s.mode("auto").await;
    s.silence().await;
    let (ctx, path) = (s.acp.ctx.clone(), s.acp.path("jsonl"));
    let mut writes = s.writes;
    let actor = tokio::spawn(s.acp.run(s.rx, None));
    let held = |events: &[Value]| {
        let warned = |e: &&Value| {
            e["level"] == "warn" && e["text"].as_str().unwrap().contains("first prompt")
        };
        events.iter().filter(warned).count()
    };
    let limit = tokio::time::timeout(Duration::from_secs(20), async {
        while held(&journal(&path)) == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    });
    limit.await.expect("held back without a word");
    // More turns of the loop add nothing.
    for task in ["one", "two"] {
        let q = Arc::new(OutQ::default());
        let act = Act::SetTask(Some(task.into()));
        let reply = Reply::for_test(1, q.clone());
        let epoch = None;
        (ctx.registry.deliver("a", Cmd::Act { epoch, act, reply })).await;
        assert_eq!(next_reply(&q).await["t"], "ok");
    }
    let events = journal(&path);
    assert_eq!((held(&events), ways(&events, "prompt")), (1, 0));
    assert!(writes.try_recv().is_err());
    actor.abort();
}

#[tokio::test]
async fn a_change_of_mode_that_waits_to_be_read_holds_the_first_prompt_back() {
    let mut s = live().await;
    s.acp.meta.first_prompt_mode = Some("ask".into());
    s.act(Act::SubmitPrompt {
        submission_id: "key".into(),
        content: PromptContent::Text { text: "go".into() },
    })
    .await;
    assert_eq!(s.reply().await["t"], "ok");
    // The agent changed its mode while the prompt was being accepted.
    let _agent = s.unread_mode();
    let path = s.acp.path("jsonl");
    let mut writes = s.writes;
    let actor = tokio::spawn(s.acp.run(s.rx, None));
    let limit = tokio::time::timeout(Duration::from_secs(20), async {
        while !(journal(&path).iter()).any(|e| e["update"]["currentModeId"] == "auto") {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    });
    limit.await.expect("the change of mode was not read");
    assert_eq!(ways(&journal(&path), "prompt"), 0);
    assert!(writes.try_recv().is_err());
    actor.abort();
}

#[tokio::test]
async fn a_first_prompt_without_a_receipt_is_refused_while_a_change_of_mode_waits_to_be_read() {
    let mut s = live().await;
    s.acp.meta.first_prompt_mode = Some("ask".into());
    let _agent = s.unread_mode();
    s.act(Act::Prompt(vec![json!({"type": "text", "text": "go"})]))
        .await;
    assert_eq!(s.reply().await["code"], "busy");
    assert!(s.writes.try_recv().is_err());
}

#[tokio::test]
async fn a_stop_drops_an_accepted_first_prompt_that_is_held_back() {
    let mut s = live().await;
    s.acp.meta.first_prompt_mode = Some("ask".into());
    let submit = || Act::SubmitPrompt {
        submission_id: "key".into(),
        content: PromptContent::Text { text: "go".into() },
    };
    s.act(submit()).await;
    assert_eq!(s.reply().await["t"], "ok");
    let mode = s.mode("ask").await;
    s.silence().await;
    s.acp.say_held("why");
    s.act(Act::Cancel).await;
    assert_eq!(s.reply().await["t"], "ok");
    // The next one needs the mode as this one did.
    assert!(!s.prompted().await);
    // The change succeeds, which would send the prompt.
    s.answer(mode, json!({})).await;
    // The same submission again is known, and does not bring it back.
    s.act(submit()).await;
    assert_eq!(s.reply().await["t"], "ok");
    assert!(s.acp.prompt_ready().is_ok());
    assert_eq!(s.acp.facts.activity, Activity::None);

    let (ctx, path) = (s.acp.ctx.clone(), s.acp.path("jsonl"));
    let (dir, epoch) = (ctx.acp_dir.clone(), s.acp.created_at);
    let mut writes = s.writes;
    let actor = tokio::spawn(s.acp.run(s.rx, None));
    let q = Arc::new(OutQ::default());
    let act = Act::SetTask(Some("later".into()));
    let reply = Reply::for_test(1, q.clone());
    let cmd = Cmd::Act {
        epoch: None,
        act,
        reply,
    };
    ctx.registry.deliver("a", cmd).await;
    assert_eq!(next_reply(&q).await["t"], "ok");
    assert!(writes.try_recv().is_err(), "the stopped prompt went out");
    actor.abort();

    // Its text stands in the session, with one line on what became of it.
    let events = journal(&path);
    let at = events.iter().position(|e| e["e"] == "prompt").unwrap();
    assert_eq!(events[at]["prompt"][0]["text"], "go");
    assert_eq!(events[at]["submissionId"], "key");
    let said = events[at + 1]["text"].as_str().unwrap();
    assert!(said.contains("not sent"), "{said}");
    assert_eq!(events[at + 2]["stopReason"], "cancelled");
    assert_eq!(ways(&events, "prompt"), 1);
    // Nor does a restart of the hub bring it back.
    let ledger = Ledger::load(dir, "a", epoch, false).unwrap();
    assert!(ledger.pending().is_none());
}

#[tokio::test]
async fn an_agent_that_closed_its_input_and_lives_on_is_ended() {
    let dir = tempfile::tempdir().unwrap();
    let (mut acp, rx) = dormant(dir.path()).await;
    fifo(dir.path(), "hold");
    configure_test_agent(&mut acp, &format!("exec 0<&-; {HOLD}"));
    acp.spawn(SpawnVia::New).await.unwrap();
    assert!(acp.record(EventBody::Session {
        via: SessionVia::New,
        session_id: "s".into(),
        modes: None,
        config_options: None,
    }));
    watchdog(async {
        while acp.send(&json!({})) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await;
    let (ctx, path) = (acp.ctx.clone(), acp.path("jsonl"));
    let actor = tokio::spawn(acp.run(rx, None));
    let q = Arc::new(OutQ::default());
    let cmd = Cmd::Act {
        epoch: None,
        act: Act::SubmitPrompt {
            submission_id: "key".into(),
            content: PromptContent::Text { text: "go".into() },
        },
        reply: Reply::for_test(1, q.clone()),
    };
    ctx.registry.deliver("a", cmd).await;
    let reply = next_reply(&q).await;
    let events = watchdog(async {
        loop {
            let events = journal(&path);
            let prompts = ways(&events, "prompt");
            assert!(prompts < 3, "the prompt is written again and again");
            if ways(&events, "exit") > 0 {
                break events;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    assert_eq!(reply["code"], "not_alive", "{reply}");
    assert_eq!(ways(&events, "prompt"), 0);
    let said = |e: &Value| {
        e["level"] == "error" && e["text"].as_str().unwrap().contains("closed its input")
    };
    assert!(events.iter().any(said), "{events:?}");
    actor.abort();
}

/// An agent that ends by itself right after closing its input was not ended by the hub.
#[tokio::test]
async fn an_agent_that_closes_its_input_and_exits_has_exited() {
    let dir = tempfile::tempdir().unwrap();
    let (mut acp, rx) = dormant(dir.path()).await;
    configure_test_agent(&mut acp, "exec 0<&-; read -r _ < end; exit 3");
    fifo(dir.path(), "end");
    acp.spawn(SpawnVia::New).await.unwrap();
    watchdog(async {
        while acp.send(&json!({})) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await;
    let path = acp.path("jsonl");
    let actor = tokio::spawn(acp.run(rx, None));
    let end = dir.path().join("end");
    (tokio::task::spawn_blocking(move || fs::write(end, "\n"))
        .await
        .unwrap())
    .unwrap();
    let events = watchdog(async {
        loop {
            let events = journal(&path);
            if ways(&events, "exit") > 0 {
                break events;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await;
    let exit = events.last().unwrap();
    assert_eq!(
        (&exit["code"], &exit["reason"]),
        (&json!(3), &json!("exited"))
    );
    assert_eq!(ways(&events, "notice"), 0, "{events:?}");
    actor.abort();
}
