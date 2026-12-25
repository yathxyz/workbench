use std::thread;

use serde_json::{Value, json};
use wb_proto::hub::{Fault, FaultCode};

use super::*;
use crate::observed::Registry;

struct Fx {
    dir: tempfile::TempDir,
    numbers: Arc<Numbers>,
    reg: Registry,
}

fn fx() -> Fx {
    let dir = tempfile::tempdir().unwrap();
    let (numbers, reg) = start(dir.path(), 1);
    numbers.all(&[], &[]);
    Fx { dir, numbers, reg }
}

fn start(dir: &Path, now: u64) -> (Arc<Numbers>, Registry) {
    let numbers = Arc::new(Numbers::load(dir));
    let reg = Registry::load(dir, "h", &dir.join("proc"), now, numbers.clone());
    (numbers, reg)
}

/// Reports that `name` (`SESSION` or `SESSION/WORKER`) starts at `at`, and gives its number.
fn starts(reg: &Registry, name: &str, at: u64, more: Value) -> Option<String> {
    let (session, agent) = name
        .split_once('/')
        .map_or((name, None), |(s, a)| (s, Some(a)));
    let kind = if agent.is_some() {
        "subagent_start"
    } else {
        "start"
    };
    let payload = json!({"session_id": session, "agent_id": agent, "kind": kind});
    let mut event = json!({"harness": "pi", "at": at, "payload": payload});
    (event.as_object_mut().unwrap()).extend(more.as_object().unwrap().clone());
    let id = reg.ingest("h", event, at).unwrap();
    reg.get(&id).unwrap().number
}

fn by(parent: &str) -> Value {
    json!({"parent": {"harness": "pi", "session_id": parent}})
}

pub fn hub(sid: &str, epoch: u64) -> Arc<Summary> {
    let (acp, pty) = (
        json!({"agent": "claude", "agentSessionId": null, "revivable": true, "activity": "none", "pending": [],
            "last": null, "headSeq": 0, "seenSeq": 0, "title": null, "modeId": null, "configOptions": null}),
        Value::Null,
    );
    let s = json!({"sid": sid, "kind": "acp", "host": "h", "createdAt": epoch, "updatedAt": epoch, "alive": true,
        "viewers": 0, "cwd": "/", "fault": null, "pty": pty, "acp": acp});
    Arc::new(serde_json::from_value(s).unwrap())
}

fn of(numbers: &Numbers, s: &Summary) -> Option<String> {
    numbers.of_hub(s).map(|n| n.to_string())
}

#[test]
fn a_number_is_read_as_written_or_as_spoken() {
    let table: Vec<(String, Option<String>)> =
        serde_json::from_str(include_str!("said.json")).unwrap();
    for (said, want) in table {
        assert_eq!(Number::read(&said).map(|n| n.to_string()), want, "{said:?}");
    }
    for (levels, written, spoken) in [
        (vec![12], "12", "12"),
        (vec![12, 1, 1], "12a1", "12 Alpha 1"),
        (vec![3, 26], "3z", "3 Zulu"),
        (vec![3, 27, 10, 24], "3aa10x", "3 Alpha Alpha 10 X-ray"),
        (vec![3, 702], "3zz", "3 Zulu Zulu"),
        (vec![3, 703], "3aaa", "3 Alpha Alpha Alpha"),
    ] {
        let n = Number(levels);
        assert_eq!(
            (n.to_string().as_str(), n.spoken().as_str()),
            (written, spoken)
        );
        assert_eq!(Number::read(written).as_ref(), Some(&n));
        assert_eq!(Number::read(spoken).as_ref(), Some(&n));
    }
}

#[test]
fn numbers_and_letters_take_turns_and_outlive_restart_and_pruning() {
    let f = fx();
    let n = |name: &str, more: Value| starts(&f.reg, name, 10, more).unwrap();
    assert_eq!(
        (n("a", json!({})), n("b", json!({}))),
        ("1".into(), "2".into())
    );
    assert_eq!(
        (n("b/w", json!({})), n("b/x", json!({}))),
        ("2a".into(), "2b".into())
    );
    // A session of its own that another started, and what that one started.
    assert_eq!(n("c", by("a")), "1a");
    assert_eq!(
        (n("c/w", json!({})), n("d", by("c"))),
        ("1a1".into(), "1a2".into())
    );
    assert_eq!(n("d/w", json!({})), "1a2a");
    // Known by what its worker says of it, before it reports itself.
    assert_eq!(
        (n("late/w", json!({})), n("late", json!({}))),
        ("3a".into(), "3".into())
    );
    // A parent that is told of later changes nothing.
    assert_eq!(
        (n("e", json!({})), n("e", by("a"))),
        ("4".into(), "4".into())
    );
    for i in 3..=27 {
        n(&format!("b/w{i}"), json!({}));
    }
    assert_eq!(n("b/w28", json!({})), "2ab");
    f.reg.save().unwrap();

    // Long after, every record is gone, but not the numbers.
    let (_, reg) = start(f.dir.path(), 10 + 24 * 3600 * 1000);
    let late = 10 + 48 * 3600 * 1000;
    reg.sweep(late);
    assert!(reg.list().is_empty());
    assert_eq!(starts(&reg, "new", late, json!({})).unwrap(), "5");
    assert_eq!(starts(&reg, "b/new", late, json!({})).unwrap(), "2ac");
    assert_eq!(starts(&reg, "b/w", late, json!({})).unwrap(), "2a");
}

#[test]
fn two_reports_at_once_get_two_numbers_and_one_session_gets_one() {
    let f = fx();
    let got: Vec<String> = thread::scope(|scope| {
        let reg = &f.reg;
        let all: Vec<_> = (0..40)
            .map(|i| {
                scope.spawn(move || starts(reg, &format!("s{}", i / 2), 5, json!({})).unwrap())
            })
            .collect();
        all.into_iter().map(|t| t.join().unwrap()).collect()
    });
    let mut each: Vec<u32> = got.iter().map(|n| n.parse().unwrap()).collect();
    assert!(got.chunks(2).all(|two| two[0] == two[1]));
    each.sort_unstable();
    each.dedup();
    assert_eq!(each, (1..=20).collect::<Vec<_>>());
}

#[test]
fn a_session_of_the_hub_and_its_record_are_one_agent() {
    let f = fx();
    let runs_in = |sid: &str| json!({"wbSession": sid});
    let one = hub("one", 5);
    f.numbers.hub(&one);
    assert_eq!(of(&f.numbers, &one).unwrap(), "1");
    assert_eq!(starts(&f.reg, "a", 6, runs_in("one")).unwrap(), "1");
    assert_eq!(starts(&f.reg, "a/w", 6, runs_in("one")).unwrap(), "1a");
    // Another agent in there is not the same one.
    assert_eq!(starts(&f.reg, "b", 7, runs_in("one")).unwrap(), "2");
    // The record can come first, also by its worker.
    assert_eq!(starts(&f.reg, "c/w", 8, runs_in("two")).unwrap(), "3a");
    let two = hub("two", 8);
    f.numbers.hub(&two);
    f.numbers.hub(&two);
    assert_eq!(of(&f.numbers, &two).unwrap(), "3");
    assert_eq!(starts(&f.reg, "c", 9, runs_in("two")).unwrap(), "3");
    // Another session under the same name is another session.
    let again = hub("one", 50);
    f.numbers.hub(&again);
    assert_eq!(of(&f.numbers, &again).unwrap(), "4");
    assert_eq!(starts(&f.reg, "d", 51, runs_in("one")).unwrap(), "4");
    let kept = Numbers::load(f.dir.path());
    assert_eq!(
        (of(&kept, &one).unwrap(), of(&kept, &again).unwrap()),
        ("1".into(), "4".into())
    );
    // Lines written before they told what runs where are all good.
    let path = f.dir.path().join(FILE);
    let text = std::fs::read_to_string(&path).unwrap();
    let old = (text.lines()).map(|l| {
        format!(
            "{}}}\n",
            l.split_once(",\"in\"")
                .map_or(&l[..l.len() - 1], |(l, _)| l)
        )
    });
    std::fs::write(&path, old.collect::<String>()).unwrap();
    let book = Numbers::load(f.dir.path());
    let book = book.lock();
    assert_eq!((book.floor, book.given.len()), (0, text.lines().count()));
}

#[test]
fn a_record_waits_for_its_session_of_the_hub_over_restarts_and_failures() {
    let f = fx();
    let runs_in = json!({"wbSession": "job"});
    assert_eq!(starts(&f.reg, "a", 1, runs_in.clone()).unwrap(), "1");
    let (numbers, _) = start(f.dir.path(), 2);
    let job = hub("job", 1);
    let file = numbers.lock().file.take();
    assert!(!numbers.hub(&job));
    numbers.lock().file = file;
    assert!(numbers.hub(&job));
    assert_eq!(of(&numbers, &job).unwrap(), "1");

    // The other way: the record comes before the hub has said again what runs in it.
    let next = hub("next", 3);
    numbers.hub(&next);
    let (numbers, reg) = start(f.dir.path(), 4);
    assert_eq!(
        starts(&reg, "b", 4, json!({"wbSession": "next"})).unwrap(),
        "2"
    );
    assert!(!numbers.hub(&next));
    assert_eq!(starts(&reg, "c", 5, json!({})).unwrap(), "3");
}

#[test]
fn a_session_that_the_hub_cannot_read_keeps_its_number() {
    let f = fx();
    f.numbers.hub(&hub("job", 5));
    let unread = |epoch: u64| {
        let mut s = Summary::clone(&hub("job", epoch));
        s.fault = Some(Fault {
            code: FaultCode::LoadFailed,
            message: "cannot open job.jsonl".into(),
        });
        s
    };
    // Each start of the hub gives it another time of creation.
    for epoch in [50, 60] {
        f.numbers.hub(&unread(epoch));
        assert_eq!(of(&f.numbers, &unread(epoch)).unwrap(), "1");
    }
    // The agent in it reports only now: it is the same one.
    let job = json!({"wbSession": "job"});
    assert_eq!(starts(&f.reg, "in", 61, job).unwrap(), "1");
    let (numbers, reg) = start(f.dir.path(), 70);
    numbers.hub(&unread(60));
    assert_eq!(of(&numbers, &unread(60)).unwrap(), "1");
    assert_eq!(starts(&reg, "a", 71, json!({})).unwrap(), "2");
    // Read again, it is the same one; a new session under its name is another.
    numbers.hub(&hub("job", 5));
    assert_eq!(of(&numbers, &hub("job", 5)).unwrap(), "1");
    numbers.hub(&hub("job", 80));
    assert_eq!(of(&numbers, &hub("job", 80)).unwrap(), "3");
}

#[test]
fn a_damaged_line_gives_no_number_out_again() {
    for (from, to) in [
        // Not to be read, not a number, another's number, another number for the first.
        ("\"number\":[3]", "\"number\":[#]"),
        ("\"number\":[3]", "\"number\":[3,0]"),
        ("\"number\":[3]", "\"number\":[1]"),
        ("LAST", "FIRST"),
    ] {
        let f = fx();
        for name in ["a", "b", "c"] {
            starts(&f.reg, name, 1, json!({}));
        }
        let id = |name: &str| crate::observed::id_of(&format!("h/pi/{name}"));
        let (from, to) = (
            from.replace("LAST", &id("c")),
            to.replace("FIRST", &id("a")),
        );
        let path = f.dir.path().join(FILE);
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains(&from));
        std::fs::write(&path, text.replace(&from, &to)).unwrap();
        std::fs::remove_file(f.dir.path().join("observed.json")).ok();
        for (at, name, want) in [(2, "d", "4"), (3, "e", "5"), (4, "a", "1"), (5, "b", "2")] {
            let (_, reg) = start(f.dir.path(), at);
            assert_eq!(starts(&reg, name, at, json!({})).unwrap(), want, "{to}");
        }
    }
}

#[test]
fn what_is_there_at_the_first_start_is_numbered_by_age() {
    let dir = tempfile::tempdir().unwrap();
    let (numbers, reg) = start(dir.path(), 1);
    for (name, at, more) in [
        ("young", 30, json!({})),
        ("old", 10, json!({})),
        // Its clock is behind that of its parent.
        ("young/w", 5, json!({})),
        ("in", 21, json!({"wbSession": "hub"})),
    ] {
        assert_eq!(starts(&reg, name, at, more), None);
    }
    let own = hub("hub", 20);
    numbers.hub(&own);
    assert_eq!(of(&numbers, &own), None);
    numbers.all(std::slice::from_ref(&own), &reg.list());
    reg.number();
    let number = |name: &str| {
        reg.get(&crate::observed::id_of(&format!("h/pi/{name}")))
            .unwrap()
            .number
            .unwrap()
    };
    let four = [
        number("old"),
        number("in"),
        number("young"),
        number("young/w"),
    ];
    assert_eq!(four, ["1", "2", "3", "3a"]);
    assert_eq!(of(&numbers, &own).unwrap(), "2");
}

#[test]
fn a_torn_line_is_dropped_and_no_number_is_given_that_cannot_be_kept() {
    let f = fx();
    assert_eq!(starts(&f.reg, "a", 1, json!({})).unwrap(), "1");
    let path = f.dir.path().join(FILE);
    let mut data = std::fs::read(&path).unwrap();
    data.extend(b"{\"id\":\"o_1\",\"num");
    std::fs::write(&path, data).unwrap();
    let (_, reg) = start(f.dir.path(), 2);
    assert_eq!(starts(&reg, "b", 2, json!({})).unwrap(), "2");
    let (_, reg) = start(f.dir.path(), 3);
    assert_eq!(starts(&reg, "c", 3, json!({})).unwrap(), "3");

    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join(FILE)).unwrap();
    let (numbers, reg) = start(dir.path(), 1);
    numbers.all(&[], &[]);
    assert_eq!(starts(&reg, "a", 1, json!({})), None);
}

/// A hook of Claude Code in the session `s`, by its helper `agent` or by itself.
fn hook(reg: &Registry, agent: Option<&str>, name: &str, more: Value) -> String {
    let mut payload = json!({"session_id": "s", "agent_id": agent, "agent_type": "general-purpose", "hook_event_name": name});
    (payload.as_object_mut().unwrap()).extend(more.as_object().unwrap().clone());
    let event = json!({"harness": "claude", "at": 9, "payload": payload});
    reg.ingest("h", event, 9).unwrap()
}

/// The two hooks of a call by `caller` that starts `worker`, as `what`.
fn call(reg: &Registry, caller: Option<&str>, worker: &str, what: &str) -> [Value; 2] {
    let input = json!({"description": what, "subagent_type": "general-purpose", "prompt": "x"});
    let before = json!({"tool_name": "Agent", "tool_input": input});
    let mut after = before.clone();
    after["tool_response"] = json!({"status": "async_launched", "agentId": worker});
    hook(reg, caller, "PreToolUse", before.clone());
    [before, after]
}

/// `NUMBER<PARENT'S NUMBER` of the helper `agent`.
fn place_of(reg: &Registry, agent: &str) -> String {
    let all = reg.list();
    let s = (all.iter().find(|s| s.key == format!("h/claude/s/{agent}"))).unwrap();
    let up = all.iter().find(|p| Some(&p.id) == s.parent.as_ref());
    let number = |s: &ObservedSession| s.number.clone().unwrap_or_default();
    format!("{}<{}", number(s), up.map(number).unwrap_or_default())
}

#[test]
fn helpers_of_helpers_are_numbered_at_any_depth() {
    let f = fx();
    hook(&f.reg, None, "UserPromptSubmit", json!({"prompt": "go"}));
    let chain = ["l1", "l2", "l3", "l4", "l5", "l6", "l7"];
    let mut caller = None;
    for (i, worker) in chain.into_iter().enumerate() {
        // In turn: the result names the worker before its first report, or not until later.
        let [_, after] = call(&f.reg, caller, worker, &format!("Level {}", i + 1));
        let mut hooks = [
            ("PostToolUse", caller, after),
            ("SubagentStart", Some(worker), json!({})),
        ];
        if i % 2 == 1 {
            hooks.reverse();
        }
        for (name, agent, more) in hooks {
            hook(&f.reg, agent, name, more);
        }
        caller = Some(worker);
    }
    // A second one at the third level, and at the first.
    for (caller, worker) in [(Some("l2"), "m3"), (None, "m1")] {
        let [_, after] = call(&f.reg, caller, worker, "Beside it");
        hook(&f.reg, caller, "PostToolUse", after);
        hook(&f.reg, Some(worker), "SubagentStart", json!({}));
    }
    let want = [
        ("l1", "1a<1"),
        ("l2", "1a1<1a"),
        ("l3", "1a1a<1a1"),
        ("l4", "1a1a1<1a1a"),
        ("l5", "1a1a1a<1a1a1"),
        ("l6", "1a1a1a1<1a1a1a"),
        ("l7", "1a1a1a1a<1a1a1a1"),
        ("m3", "1a1b<1a1"),
        ("m1", "1b<1"),
    ];
    let places = |reg: &Registry| want.map(|(agent, _)| (agent, place_of(reg, agent)));
    let want = want.map(|(agent, at)| (agent, at.to_owned()));
    assert_eq!(places(&f.reg), want);
    f.reg.save().unwrap();
    assert_eq!(places(&start(f.dir.path(), 9).1), want);
    // A helper in the middle ends, and what is below it stays where it is.
    hook(&f.reg, Some("l3"), "SubagentStop", json!({}));
    assert_eq!(places(&f.reg), want);
}

#[test]
fn a_helper_has_a_number_at_its_first_report_whoever_started_it() {
    let f = fx();
    hook(&f.reg, None, "UserPromptSubmit", json!({"prompt": "go"}));
    // Nothing says who started it: the session, and a number at once.
    hook(&f.reg, Some("a"), "SubagentStart", json!({}));
    assert_eq!(place_of(&f.reg, "a"), "1a<1");
    // The session and a helper both start one of this kind: neither is guessed.
    let [_, late] = call(&f.reg, Some("a"), "b", "One");
    let [_, other] = call(&f.reg, None, "c", "Two");
    hook(&f.reg, Some("b"), "SubagentStart", json!({}));
    assert_eq!(place_of(&f.reg, "b"), "1b<1");
    // The result says it later, also after a restart. The row moves; a number never changes.
    f.reg.save().unwrap();
    let reg = start(f.dir.path(), 9).1;
    assert_eq!(place_of(&reg, "b"), "1b<1");
    hook(&reg, Some("a"), "PostToolUse", late);
    assert_eq!(place_of(&reg, "b"), "1b<1a");
    hook(&reg, None, "PostToolUse", other);
    hook(&reg, Some("c"), "SubagentStart", json!({}));
    assert_eq!(place_of(&reg, "c"), "1c<1");
    // What is known is not told anew by a later call that names it.
    let [_, wrong] = call(&reg, Some("c"), "b", "Three");
    hook(&reg, Some("c"), "PostToolUse", wrong);
    assert_eq!(place_of(&reg, "b"), "1b<1a");
}

#[test]
fn a_report_can_name_the_helper_that_started_it() {
    let f = fx();
    hook(&f.reg, None, "UserPromptSubmit", json!({"prompt": "go"}));
    hook(&f.reg, Some("a"), "SubagentStart", json!({}));
    let named = |agent: &str, parent: Value| {
        let payload =
            json!({"session_id": "s", "agent_id": agent, "hook_event_name": "SubagentStart"});
        let event = json!({"harness": "claude", "at": 9, "parent": parent, "payload": payload});
        f.reg.ingest("h", event, 9).unwrap();
        place_of(&f.reg, agent)
    };
    let by = |sid: &str, agent: Value| json!({"harness": "claude", "session_id": sid, "agent_id": agent});
    assert_eq!(named("b", by("s", json!("a"))), "1a1<1a");
    assert_eq!(named("c", by("s", json!("b"))), "1a1a<1a1");
    // Itself, one that is not known, another session and no name at all: the session.
    for (i, (agent, parent)) in [
        ("d", by("s", json!("d"))),
        ("e", by("s", json!("nobody"))),
        ("f", by("other", json!("a"))),
        ("g", by("s", json!(null))),
    ]
    .into_iter()
    .enumerate()
    {
        let letter = ["b", "c", "d", "e"][i];
        assert_eq!(named(agent, parent), format!("1{letter}<1"), "{agent}");
    }
    // A worker of another program below a helper, or below the session if that is unknown.
    let worker =
        |sid: &str, agent: &str| starts(&f.reg, sid, 9, json!({"parent": by("s", json!(agent))}));
    assert_eq!(worker("x", "c"), Some("1a1a1".into()));
    assert_eq!(worker("y", "nobody"), Some("1f".into()));
}

#[test]
fn what_a_report_says_goes_before_what_a_call_says() {
    let f = fx();
    hook(&f.reg, None, "UserPromptSubmit", json!({"prompt": "go"}));
    for agent in ["a", "b"] {
        hook(&f.reg, Some(agent), "SubagentStart", json!({}));
    }
    // The turn of a helper is over before the one it started reports.
    for worker in ["c", "d"] {
        let [_, after] = call(&f.reg, Some("b"), worker, worker);
        hook(&f.reg, Some("b"), "PostToolUse", after);
    }
    hook(&f.reg, Some("b"), "SubagentStop", json!({}));
    hook(&f.reg, Some("c"), "SubagentStart", json!({}));
    assert_eq!(place_of(&f.reg, "c"), "1b1<1b");
    let payload = json!({"session_id": "s", "agent_id": "d", "hook_event_name": "SubagentStart"});
    let parent = json!({"harness": "claude", "session_id": "s", "agent_id": "a"});
    let event = json!({"harness": "claude", "at": 9, "parent": parent, "payload": payload});
    f.reg.ingest("h", event, 9).unwrap();
    assert_eq!(place_of(&f.reg, "d"), "1a1<1a");
}

fn terminal(sid: &str, epoch: u64) -> Arc<Summary> {
    let mut s = (*hub(sid, epoch)).clone();
    s.kind = Kind::Pty;
    s.acp = None;
    Arc::new(s)
}

/// A session of the hub and a terminal under one name are not one agent.
#[test]
fn an_agent_in_a_terminal_shares_no_number_with_a_session_under_the_same_name() {
    let runs_in = |sid: &str| json!({"wbSession": sid});
    let f = fx();
    // First the terminal, then a session, whichever of the terminal and its agent is
    // known first; also after a restart.
    f.numbers.hub(&terminal("one", 5));
    assert_eq!(starts(&f.reg, "a", 6, runs_in("one")).unwrap(), "1");
    assert_eq!(starts(&f.reg, "b/w", 7, runs_in("two")).unwrap(), "2a");
    f.numbers.hub(&terminal("two", 6));
    let two = hub("two", 20);
    f.numbers.hub(&two);
    assert_eq!(of(&f.numbers, &two).unwrap(), "3");
    let (numbers, reg) = start(f.dir.path(), 21);
    let one = hub("one", 22);
    numbers.hub(&one);
    assert_eq!(of(&numbers, &one).unwrap(), "4");
    // What runs in the session is the session.
    assert_eq!(starts(&reg, "c", 23, runs_in("one")).unwrap(), "4");

    // First the session, then a terminal.
    numbers.hub(&terminal("two", 30));
    assert_eq!(starts(&reg, "d", 31, runs_in("two")).unwrap(), "5");
}

#[test]
fn the_first_numbering_knows_the_terminals() {
    let dir = tempfile::tempdir().unwrap();
    let (numbers, reg) = start(dir.path(), 1);
    starts(&reg, "a", 2, json!({"wbSession": "t"}));
    numbers.all(&[terminal("t", 5)], &reg.list());
    let later = hub("t", 9);
    let kept = Numbers::load(dir.path());
    kept.hub(&later);
    assert_eq!(of(&kept, &later).unwrap(), "2");
}
