use std::thread;

use serde_json::{Value, json};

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
