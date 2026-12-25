//! What an agent does while its turn runs, call by call. Kept in memory only: what
//! happened while wb-web was away is not known, and is not made up.

use std::collections::VecDeque;

/// Of how many minutes the calls are counted.
const MINUTES: usize = 10;
const MINUTE: u64 = 60_000;
/// How many calls a turn is remembered to have open at once.
const OPEN_MAX: usize = 64;

/// A call that has started and whose end was not reported.
#[derive(Clone, Debug, PartialEq)]
pub struct Open {
    id: Option<String>,
    pub tool: String,
    pub label: Option<String>,
    pub since: u64,
}

impl Open {
    pub fn is_command(&self) -> bool {
        let shells = ["bash", "shell", "exec", "exec_command", "powershell"];
        shells.iter().any(|t| self.tool.eq_ignore_ascii_case(t))
    }

    pub fn is_helper(&self) -> bool {
        matches!(self.tool.as_str(), "Agent" | "Task")
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Work {
    /// Oldest first.
    pub open: Vec<Open>,
    /// Since when none is open: the end of the last one, or of the turn, or its begin.
    pub still: Option<u64>,
    /// The calls started in each minute from the first one heard of on, the newest last.
    calls: VecDeque<u32>,
    /// The minute of the newest count.
    minute: u64,
}

impl Work {
    /// Whether anything was heard of the agent since the web started.
    pub fn is_known(&self) -> bool {
        !self.calls.is_empty()
    }

    /// Takes note that the agent was heard of at `at`.
    pub fn heard(&mut self, at: u64) {
        let minute = at / MINUTE;
        if self.calls.is_empty() {
            self.calls.push_back(0);
        } else {
            for _ in 0..minute.saturating_sub(self.minute).min(MINUTES as u64) {
                self.calls.push_back(0);
            }
        }
        self.minute = self.minute.max(minute);
        while self.calls.len() > MINUTES {
            self.calls.pop_front();
        }
    }

    pub fn start(&mut self, id: Option<String>, tool: String, label: Option<String>, at: u64) {
        self.heard(at);
        // The same call reported twice.
        if id.is_some() && self.open.iter().any(|c| c.id == id) {
            return;
        }
        if let Some(n) = self.calls.back_mut() {
            *n += 1;
        }
        if self.open.len() == OPEN_MAX {
            self.open.remove(0);
        }
        self.open.push(Open {
            id,
            tool,
            label,
            since: at,
        });
    }

    /// Ends the call `id`. A harness that gives its calls no ids ends its newest one.
    pub fn end(&mut self, id: Option<&str>, at: u64) {
        if let Some(i) = self.open.iter().rposition(|c| c.id.as_deref() == id) {
            self.open.remove(i);
        }
        if self.open.is_empty() {
            self.still = Some(at);
        }
    }

    /// The calls that a question about `tool` doing `label` can be of; without a tool,
    /// any that is open. Two calls that do the same cannot be told apart.
    pub fn asking(&self, tool: Option<&str>, label: Option<&str>) -> Vec<String> {
        let calls = self.open.iter();
        calls
            .filter(|c| tool.is_none_or(|t| c.tool == t && c.label.as_deref() == label))
            .filter_map(|c| c.id.clone())
            .collect()
    }

    /// A turn begins or is over: no call of the one before is open.
    pub fn turn(&mut self, at: u64) {
        self.open.clear();
        self.still = Some(at);
    }

    /// The calls started in each of the last ten minutes, oldest first; fewer when it is
    /// not known for so long, and none when nothing is.
    pub fn calls(&self, now: u64) -> Vec<u32> {
        let mut known = self.clone();
        if !known.calls.is_empty() {
            known.heard(now);
        }
        known.calls.into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn start(w: &mut Work, id: &str, tool: &str, at: u64) {
        w.start(Some(id.into()), tool.into(), None, at);
    }

    #[test]
    fn calls_that_run_together_end_one_by_one() {
        let mut w = Work::default();
        w.turn(1);
        start(&mut w, "a", "Read", 2);
        start(&mut w, "b", "Bash", 3);
        start(&mut w, "b", "Bash", 3);
        w.end(Some("b"), 4);
        assert_eq!(w.open.len(), 1);
        assert_eq!((w.open[0].tool.as_str(), w.open[0].since), ("Read", 2));
        // The end of a call from before wb-web came back ends no other.
        w.end(Some("lost"), 5);
        assert_eq!(w.open.len(), 1);
        w.end(Some("a"), 6);
        assert_eq!((w.open.len(), w.still), (0, Some(6)));
        assert_eq!(w.calls(6), [2]);
    }

    #[test]
    fn a_turn_leaves_no_call_open() {
        let mut w = Work::default();
        start(&mut w, "a", "Bash", 2);
        w.turn(9);
        assert_eq!((w.open.len(), w.still), (0, Some(9)));
    }

    #[test]
    fn calls_without_an_id_end_the_newest_first() {
        let mut w = Work::default();
        w.start(None, "bash".into(), None, 1);
        w.start(None, "read".into(), None, 2);
        w.end(None, 3);
        assert_eq!(w.open.len(), 1);
        assert!(w.open[0].is_command());
    }

    #[test]
    fn minutes_that_are_not_known_are_left_out() {
        let mut w = Work::default();
        assert!(w.calls(5 * MINUTE).is_empty());
        w.heard(5 * MINUTE);
        assert_eq!(w.calls(5 * MINUTE), [0]);
        start(&mut w, "a", "Read", 6 * MINUTE);
        start(&mut w, "b", "Read", 6 * MINUTE + 1);
        assert_eq!(w.calls(8 * MINUTE), [0, 2, 0, 0]);
        // Asking counts nothing.
        assert_eq!(w.calls(6 * MINUTE), [0, 2]);
        assert_eq!(w.calls(15 * MINUTE), [2, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        assert_eq!(w.calls(900 * MINUTE), [0; 10]);
        // An event dated back does not turn the count back.
        w.heard(MINUTE);
        assert_eq!(w.calls(6 * MINUTE), [0, 2]);
    }
}
