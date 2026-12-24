//! What Workbench tells an agent by itself (design §3.8.3, "What wakes an agent"): that
//! what it said it waits for is there, and the session that coordinates the others that
//! some are stalled. Each is told once: it is marked, and that saved, before it goes out,
//! and it is never offered again, so one may be lost but none is repeated.

use std::path::Path;

use super::word::Said;
use super::{Entry, Facts, Is, Registry, TaskIs, Turn, fs, process_gone};

/// How often one session is told something in an hour, so that no agents keep each other
/// going.
const WAKES: usize = 3;
const HOUR: u64 = 60 * 60_000;
/// How long a stall lasts before it is reported.
const LASTS: u64 = 10 * 60_000;
/// Stalls named in one report; the next has the others.
const LINES: usize = 20;

/// Whether the process `pid` runs in the systemd `unit`. No session can choose that by
/// what it says of itself.
fn runs_in(proc_root: &Path, pid: u32, unit: &str) -> bool {
    let groups = fs::read_to_string(proc_root.join(pid.to_string()).join("cgroup"));
    let groups = groups.unwrap_or_default();
    let mut of = groups.lines().filter_map(|l| l.strip_prefix("0::"));
    of.any(|path| path.rsplit('/').next() == Some(unit))
}

impl Facts {
    fn may_be_told(&self, now: u64) -> bool {
        let late = self.woken.iter().filter(|at| now < **at + HOUR);
        late.count() < WAKES
    }

    fn is_told(&mut self, now: u64) {
        self.woken.retain(|at| now < at + HOUR);
        self.woken.push(now);
    }
}

impl Registry {
    /// What Workbench itself has to say to the session of `key`, given only once. `unit` is
    /// where the session runs that coordinates the others. Saves what it marks.
    pub fn notice(&self, key: &str, unit: Option<&str>, now: u64) -> Option<String> {
        let (text, said) = match self.wake(key, now) {
            Some((text, said)) => (text, Some(said)),
            None => (self.stalls(key, unit?, now)?, None),
        };
        // Before it goes out, so that no restart repeats it.
        if let Err(e) = self.save() {
            tracing::warn!(error = %e, "an agent is not told: observed sessions not saved");
            return None;
        }
        // Much can happen while that is written.
        let inner = self.lock();
        let e = inner.records.get(key).filter(|e| e.is_live())?;
        let holds = match said {
            Some(said) => e.facts.there.is_some() && e.facts.word.now() == Some(&said),
            None => e.facts.turn != Turn::Running,
        };
        holds.then_some(text)
    }

    /// What to tell the session of `key`, when what it said it waits for is there and it
    /// was not told so, and what it said.
    fn wake(&self, key: &str, now: u64) -> Option<(String, Said)> {
        let mut inner = self.lock();
        let facts = &mut inner.records.get_mut(key).filter(|e| e.is_live())?.facts;
        let name = facts.there.clone().filter(|_| facts.may_be_told(now))?;
        let said = facts.word.last.as_mut().filter(|s| !s.told)?;
        said.told = true;
        let said = said.clone();
        let text = format!(
            "{name} is done. You said that you wait for it: \"{}\"\n\
             Look at what came of it, and go on with your work.",
            said.text
        );
        facts.is_told(now);
        inner.unsaved = true;
        Some((text, said))
    }

    /// The stalls that the session of `key` was not told of, if it is at rest and the one
    /// that coordinates the others: the only one here that runs in `unit`. None of its own.
    fn stalls(&self, key: &str, unit: &str, now: u64) -> Option<String> {
        let root = &self.0.proc_root;
        let mut inner = self.lock();
        let runs = |e: &Entry| {
            let pid = e.s.pid.filter(|_| e.s.host == self.0.host);
            e.is_live()
                && e.s.is_top_level()
                // Without its start time the process can be another one by now.
                && pid.zip(e.facts.pid_start).is_some_and(|(pid, start)| {
                    runs_in(root, pid, unit) && !process_gone(root, pid, Some(start))
                })
        };
        let own = inner.records.get(key).filter(|e| runs(e))?;
        if own.facts.turn == Turn::Running || !own.facts.may_be_told(now) {
            return None;
        }
        let own = own.s.id.clone();
        if (inner.records.values()).any(|e| e.s.id != own && runs(e)) {
            return None;
        }
        let below = format!("{key}/");
        let mut lines = Vec::new();
        for (k, e) in &mut inner.records {
            let Some(status) = e.s.status.as_ref().filter(|s| s.state == Is::Stalled) else {
                continue;
            };
            let new = now < e.facts.stands.max(status.since) + LASTS;
            let told = e.facts.reported;
            if k == key || k.starts_with(&below) || told || new || lines.len() == LINES {
                continue;
            }
            e.facts.reported = true;
            let number = e.s.number.as_deref().unwrap_or("one without a number");
            let minutes = now.saturating_sub(status.since) / 60_000;
            lines.push(format!("- {number}: {}, for {minutes} min", e.facts.wrong));
        }
        if lines.is_empty() {
            return None;
        }
        if let Some(own) = inner.records.get_mut(key) {
            own.facts.is_told(now);
        }
        inner.unsaved = true;
        Some(format!("Stalled agents:\n{}", lines.join("\n")))
    }

    /// The tasks that a session waits for. One that is done can be taken up again.
    pub fn tasks(&self) -> Vec<String> {
        let inner = self.lock();
        let live = inner.records.values().filter(|e| e.is_live());
        let tasks = live.filter_map(|e| e.facts.word.now()?.task.as_ref());
        let mut ids: Vec<String> = tasks.map(|t| t.id.clone()).collect();
        ids.sort();
        ids.dedup();
        ids
    }

    /// Files how the task `id` stands now.
    pub fn task(&self, id: &str, is: TaskIs, now: u64) {
        let mut inner = self.lock();
        let mut changed = false;
        for e in inner.records.values_mut() {
            let task = e.facts.word.last.as_mut().and_then(|s| s.task.as_mut());
            if let Some(task) = task.filter(|t| t.id == id && t.is != is) {
                task.is = is;
                changed = true;
            }
        }
        if changed {
            inner.unsaved = true;
            inner.judge(&self.0.host, now);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use serde_json::{Value, json};
    use tempfile::TempDir;

    use super::super::{For, Says};
    use super::*;
    use crate::number::{Number, Numbers};
    use crate::steer::Steer;

    const T0: u64 = 1_800_000_000_000;
    const UNIT: &str = "lead.service";

    struct World {
        dir: TempDir,
        reg: Registry,
        steer: Steer,
    }

    fn load(dir: &Path) -> Registry {
        let numbers = Arc::new(Numbers::load(dir));
        numbers.all(&[], &[]);
        Registry::load(&dir.join("state"), "here", &dir.join("proc"), T0, numbers)
    }

    /// The sessions `s1` to `s3` of this host, each in its own scope and at work.
    fn world() -> World {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("state")).unwrap();
        let (reg, steer) = (load(dir.path()), Steer::default());
        let w = World { dir, reg, steer };
        for n in 1..=3 {
            w.runs(n, &format!("project-{n}.scope"));
            w.begins(n, T0);
        }
        w
    }

    impl World {
        fn runs(&self, n: u32, unit: &str) {
            let dir = self.dir.path().join("proc").join(n.to_string());
            fs::create_dir_all(&dir).unwrap();
            let stat = format!("{n} (claude) S 1{} 100 0\n", " 0".repeat(17));
            fs::write(dir.join("stat"), stat).unwrap();
            let group = format!("0::/user.slice/user@1.service/app.slice/{unit}\n");
            fs::write(dir.join("cgroup"), group).unwrap();
        }

        fn event(&self, n: u32, at: u64, name: &str, more: Value) {
            let sid = format!("s{n}");
            let mut payload = json!({"session_id": sid, "hook_event_name": name});
            let more = more.as_object().unwrap().clone();
            payload.as_object_mut().unwrap().extend(more);
            let event = json!({
                "harness": "claude", "at": at, "pid": n, "pidStart": 100, "payload": payload
            });
            self.reg.ingest("here", event, at).unwrap();
        }

        fn begins(&self, n: u32, at: u64) {
            self.event(n, at, "UserPromptSubmit", json!({"prompt": "go"}));
        }

        fn stops(&self, n: u32, at: u64) {
            self.event(n, at, "Stop", json!({}));
        }

        fn number(&self, n: u32) -> String {
            let key = format!("here/claude/s{n}");
            let s = self.reg.list().into_iter().find(|s| s.key == key);
            s.unwrap().number.unwrap()
        }

        fn say(&self, n: u32, at: u64, says: Says, waits: Option<For>) -> Result<(), String> {
            let word = Some((says, "the review".to_owned()));
            let said = (self.reg).say(&format!("here/claude/s{n}"), word, waits, (at, at));
            said.map(|_| ())
        }

        /// `n` begins a turn, says that it waits for `on` and stops.
        fn waits(&self, n: u32, on: u32, at: u64) {
            self.begins(n, at);
            let on = Number::read(&self.number(on)).unwrap();
            (self.say(n, at + 1, Says::Waits, Some(For::Agent(on)))).unwrap();
            self.stops(n, at + 2);
        }

        fn finishes(&self, n: u32, at: u64) {
            self.begins(n, at);
            self.say(n, at + 1, Says::Done, None).unwrap();
            self.stops(n, at + 2);
        }

        /// What the mod of `n` is given: the id, the kind and the text of each.
        fn ask(&self, n: u32, at: u64, more: Value) -> Vec<(String, String, String)> {
            let mut ask = json!({"sessionId": format!("s{n}"), "held": [], "kinds": true});
            let more = more.as_object().unwrap().clone();
            ask.as_object_mut().unwrap().extend(more);
            let ask = serde_json::from_value(ask).unwrap();
            let got = (self.steer).exchange(&self.reg, "here", Some(UNIT), &ask, at);
            let got = serde_json::to_value(got).unwrap();
            let text = |m: &Value, k: &str| m[k].as_str().unwrap().to_owned();
            (got.as_array().unwrap().iter())
                .map(|m| (text(m, "id"), text(m, "kind"), text(m, "text")))
                .collect()
        }

        fn reason(&self, n: u32) -> String {
            let s = self
                .reg
                .get(&super::super::id_of(&format!("here/claude/s{n}")));
            s.unwrap().status.unwrap().reason.unwrap()
        }

        fn told(&self, n: u32, at: u64) -> Vec<String> {
            let got = self.ask(n, at, json!({})).into_iter();
            got.map(|(_, _, text)| text).collect()
        }
    }

    #[test]
    fn one_that_waits_is_told_once_that_the_other_is_done() {
        let w = world();
        w.waits(1, 2, T0 + 10);
        assert!(w.told(1, T0 + 20).is_empty());
        w.finishes(2, T0 + 30);
        // An older mod would call it a message from the owner.
        assert!(w.ask(1, T0 + 40, json!({"kinds": false})).is_empty());
        let got = w.ask(1, T0 + 41, json!({}));
        let [(id, kind, text)] = &got[..] else {
            panic!("{got:?}");
        };
        assert_eq!(kind, "workbench");
        let start = format!("{} is done. You said", w.number(2));
        assert!(text.starts_with(&start) && text.contains("\"the review\""));
        let held = json!({"held": [{"id": id, "agent": "handed"}]});
        assert!(w.ask(1, T0 + 42, held).is_empty());
        // Nor again should that answer be lost, the mod start anew or the web server.
        assert!(w.told(1, T0 + 43).is_empty());
        let w = World {
            reg: load(w.dir.path()),
            steer: Steer::default(),
            dir: w.dir,
        };
        w.stops(2, T0 + 50);
        assert_eq!(w.reason(1), format!("{} is done: the review", w.number(2)));
        assert!(w.told(1, T0 + 51).is_empty());
        // Nor a report of its wait that comes once more.
        w.begins(2, T0 + 60);
        let two = For::Agent(Number::read(&w.number(2)).unwrap());
        w.say(1, T0 + 11, Says::Waits, Some(two)).unwrap();
        w.finishes(2, T0 + 70);
        assert!(w.told(1, T0 + 80).is_empty());
    }

    #[test]
    fn it_is_looked_at_again_when_it_is_handed_over() {
        let w = world();
        w.waits(1, 2, T0 + 10);
        w.finishes(2, T0 + 20);
        // Its owner was faster.
        w.begins(1, T0 + 30);
        assert!(w.told(1, T0 + 31).is_empty());
        // The other goes on to something else.
        w.waits(1, 3, T0 + 40);
        w.finishes(3, T0 + 50);
        w.begins(3, T0 + 60);
        assert!(w.told(1, T0 + 61).is_empty());
        w.stops(3, T0 + 70);
        assert!(w.told(1, T0 + 71).is_empty());
        // It asks its owner, or its own helper still runs, with a row or without.
        let left = |id: &str| {
            json!({"background_tasks": [
                {"id": id, "type": "workflow", "status": "running", "description": "x"}
            ]})
        };
        for (says, more) in [
            (Says::NeedsOwner, json!({})),
            (Says::Waits, left("a1")),
            (Says::Waits, left("w1")),
        ] {
            w.begins(1, T0 + 100);
            w.begins(3, T0 + 100);
            if more == left("a1") {
                w.event(1, T0 + 101, "SubagentStart", json!({"agent_id": "a1"}));
            }
            let three = Number::read(&w.number(3)).unwrap();
            let waits = (says == Says::Waits).then_some(For::Agent(three));
            w.say(1, T0 + 102, says, waits).unwrap();
            w.event(1, T0 + 103, "Stop", more);
            w.finishes(3, T0 + 104);
            assert!(w.told(1, T0 + 110).is_empty(), "{says:?}");
            w.event(
                1,
                T0 + 111,
                "SubagentStop",
                json!({"agent_id": "a1", "agent_type": "x"}),
            );
        }
    }

    #[test]
    fn what_the_owner_wrote_goes_first_and_alone() {
        let w = world();
        w.waits(1, 2, T0 + 10);
        w.stops(2, T0 + 20);
        w.runs(3, UNIT);
        w.event(3, T0 + 20, "SubagentStart", json!({"agent_id": "a1"}));
        w.stops(3, T0 + 21);
        let late = T0 + 30 + LASTS;
        w.ask(3, late, json!({"kinds": false}));
        let helper = super::super::id_of("here/claude/s3/a1");
        let message = serde_json::from_value(json!({"text": "stop", "key": "k"})).unwrap();
        assert!((w.steer.send(&w.reg, &helper, message, late)).is_ok());
        let got = w.ask(3, late + 1, json!({}));
        let [(id, kind, _)] = &got[..] else {
            panic!("{got:?}");
        };
        assert_eq!(kind, "owner");
        let held = json!({"held": [{"id": id, "agent": "queued", "parent": "queued"}]});
        assert_eq!(w.ask(3, late + 2, held)[0].1, "workbench");
    }

    #[test]
    fn nothing_goes_out_that_is_not_saved() {
        let w = world();
        w.waits(1, 2, T0 + 10);
        w.finishes(2, T0 + 20);
        fs::remove_dir_all(w.dir.path().join("state")).unwrap();
        fs::write(w.dir.path().join("state"), "").unwrap();
        assert!(w.told(1, T0 + 30).is_empty());
        assert!(w.told(1, T0 + 31).is_empty());
    }

    #[test]
    fn a_session_is_woken_three_times_an_hour() {
        let w = world();
        for i in 0..4 {
            let at = T0 + 1000 * (i + 1);
            w.begins(2, at);
            w.waits(1, 2, at + 10);
            w.finishes(2, at + 20);
            assert_eq!(w.told(1, at + 30).len(), usize::from(i < 3));
        }
        // The last one is still untold when there is room again.
        assert_eq!(w.told(1, T0 + 1031 + HOUR).len(), 1);
    }

    #[test]
    fn one_that_closed_with_its_record_is_done_and_one_that_only_ended_is_not() {
        let w = world();
        w.waits(1, 2, T0 + 10);
        w.waits(3, 2, T0 + 10);
        w.begins(2, T0 + 20);
        let record = ("n1".into(), "The map loads".into());
        w.reg
            .finish("here/claude/s2", None, record, (T0 + 21, T0 + 21))
            .unwrap();
        w.stops(2, T0 + 22);
        w.event(2, T0 + 23, "SessionEnd", json!({}));
        assert_eq!(w.told(1, T0 + 30).len(), 1);
        let two = || For::Agent(Number::read(&w.number(2)).unwrap());
        w.begins(1, T0 + 40);
        let refused = w.say(1, T0 + 41, Says::Waits, Some(two())).unwrap_err();
        assert!(refused.contains("is done"), "{refused}");

        w.waits(1, 3, T0 + 50);
        w.event(3, T0 + 60, "SessionEnd", json!({}));
        assert!(w.told(1, T0 + 61).is_empty());
    }

    #[test]
    fn a_task_wakes_when_it_is_done() {
        let w = world();
        let task = |id: &str| Some(For::Task(id.into()));
        for (n, id) in [(1, "t1"), (2, "t2")] {
            w.say(n, T0 + 1, Says::Waits, task(id)).unwrap();
            w.stops(n, T0 + 2);
        }
        assert_eq!(w.reg.tasks(), ["t1", "t2"]);
        assert!(w.told(1, T0 + 3).is_empty());
        w.reg.task("t1", TaskIs::Done, T0 + 4);
        w.reg.task("t2", TaskIs::Dropped, T0 + 4);
        // Somebody took it up again.
        assert_eq!(w.reg.tasks(), ["t1", "t2"]);
        w.reg.task("t1", TaskIs::Open, T0 + 4);
        assert!(w.told(1, T0 + 4).is_empty());
        w.reg.task("t1", TaskIs::Done, T0 + 4);
        assert!(w.told(1, T0 + 5)[0].starts_with("The task is done. "));
        assert!(w.told(2, T0 + 5).is_empty());
        let reason = |n: u32| w.reg.list()[n as usize].status.clone().unwrap().reason;
        let reasons: Vec<_> = (0..3).filter_map(reason).collect();
        assert!(reasons.contains(&"The task was cancelled: the review".to_owned()));
        // That it still waits for it is no longer true.
        let same = w.reg.say("here/claude/s1", None, None, (T0 + 6, T0 + 6));
        assert!(same.unwrap_err().contains("the task is done"));
    }

    #[test]
    fn stalls_are_reported_once_to_the_one_session_in_the_unit() {
        let w = world();
        w.waits(1, 2, T0 + 10);
        w.stops(2, T0 + 20);
        w.event(3, T0 + 21, "StopFailure", json!({"error": "rate_limit"}));
        let late = T0 + 30 + LASTS;
        assert!(w.told(3, late).is_empty());
        w.runs(3, UNIT);
        assert!(w.told(3, T0 + 25).is_empty());
        // Not to one of two, and not to another.
        w.runs(2, UNIT);
        assert!(w.told(3, late).is_empty() && w.told(2, late).is_empty());
        w.runs(2, &format!("{UNIT}/x.scope"));
        assert!(w.told(1, late).is_empty() && w.told(2, late).is_empty());
        let (one, two) = (w.number(1), w.number(2));
        let report = format!(
            "Stalled agents:\n- {one}: it waits: {two} ended its turn without saying done, for 10 min"
        );
        // Its own stall is no news to it.
        // Nor is it told in the middle of a turn.
        w.begins(3, late - 3);
        assert!(w.told(3, late - 2).is_empty());
        w.stops(3, late - 1);
        assert_eq!(w.told(3, late), [report]);
        assert!(w.told(3, late + 1).is_empty());
        let w = World {
            reg: load(w.dir.path()),
            steer: Steer::default(),
            dir: w.dir,
        };
        w.stops(2, late + 60_001);
        assert!(w.told(3, late + 60_002).is_empty());
        // Another stall of the same session is another report.
        w.waits(1, 2, late + 70_000);
        assert_eq!(w.told(3, 2 * late - T0 + 70_000).len(), 1);
        // The third fills the hour, and the fourth waits for the next.
        for (i, told) in [(3, 1), (4, 0)] {
            w.waits(1, 2, i * late - (i - 1) * T0 + 80_000);
            let at = (i + 1) * late - i * T0 + 80_000;
            assert_eq!(w.told(3, at).len(), told);
        }
        assert_eq!(w.told(3, late + HOUR).len(), 1);
    }

    #[test]
    fn silence_is_reported_once_the_stall_has_lasted_not_the_silence() {
        let w = world();
        w.runs(3, UNIT);
        w.stops(3, T0 + 1);
        // No transcript is known, so an hour without news is a stall.
        let stalls = T0 + HOUR;
        w.event(2, stalls, "PostToolUse", json!({}));
        assert_eq!(w.reason(1), "no news");
        assert!(w.told(3, stalls + LASTS - 1).is_empty());
        let [report] = &w.told(3, stalls + LASTS)[..] else {
            panic!("no report");
        };
        assert!(report.ends_with("no news, for 70 min"), "{report}");
    }

    #[test]
    fn a_process_without_its_start_time_may_be_another() {
        let w = world();
        w.waits(1, 2, T0 + 10);
        w.stops(2, T0 + 20);
        w.stops(3, T0 + 20);
        w.runs(3, UNIT);
        // One that died unseen, before its process number was given to the coordinator.
        let old = json!({
            "harness": "claude", "at": T0, "pid": 3,
            "payload": {"session_id": "s0", "hook_event_name": "UserPromptSubmit", "prompt": "x"}
        });
        w.reg.ingest("here", old, T0 + 21).unwrap();
        assert_eq!(w.told(3, T0 + 30 + LASTS).len(), 1);
    }
}
