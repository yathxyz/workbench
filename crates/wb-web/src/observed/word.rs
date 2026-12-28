//! What an agent says of itself at the end of its turn (design §3.8.3, "What an agent
//! says"), for what no program can see: that it is done, what it asks its owner, or what
//! it waits for. Of the last it is told once when it is there ("What wakes an agent").

use serde::{Deserialize, Serialize};

use crate::number::Number;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Says {
    Done,
    /// Only its owner can answer.
    NeedsOwner,
    Waits,
    /// It was to finish, but its owner wrote to it just before.
    Answered,
}

/// How a task in second-brain stands for one that waits for it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Is {
    Open,
    Done,
    /// It was cancelled or taken away: it will not be done.
    Dropped,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Task {
    pub id: String,
    /// As it was last seen.
    pub is: Is,
}

/// What one that waits can be told of.
#[derive(Clone, Debug, PartialEq)]
pub enum For {
    /// The agent with this number.
    Agent(Number),
    /// The task with this id, which is not done.
    Task(String),
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Said {
    pub says: Says,
    pub text: String,
    /// The id of the session it waits for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// The task it waits for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<Task>,
    /// It was told that this is there: once, whatever became of the message.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub told: bool,
    /// Its closing record: it is done for good, and ends with this turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// When it said so first, and when last.
    pub since: u64,
    pub at: u64,
}

/// By the clock of the agent's host, for reports can come late and in any order.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub(super) struct Word {
    pub last: Option<Said>,
    /// When its turn began.
    began: u64,
    /// When the turn began that it seemed to have ended before it went on.
    before: Option<u64>,
    over: u64,
    /// A hook held this turn back, and it ended without a word.
    asked: bool,
    /// So did the turn before, so this one is not held back.
    pub spared: bool,
}

impl Word {
    /// What it said in this turn.
    pub fn now(&self) -> Option<&Said> {
        self.last.as_ref().filter(|s| s.at >= self.began)
    }

    /// Whether it was asked how things stand and did not say.
    pub fn silent(&self) -> bool {
        (self.asked || self.spared) && self.now().is_none()
    }

    /// A prompt begins a turn.
    pub fn begin(&mut self, at: u64) {
        if at > self.began {
            self.spared = self.asked && self.now().is_none();
            (self.asked, self.before, self.began) = (false, None, at);
        }
    }

    /// It goes on after a stop without a prompt: what it left running woke it, which
    /// begins a turn, or a hook held it back, which the next stop tells.
    pub fn resume(&mut self, at: u64) {
        if at > self.over {
            let began = self.began;
            self.begin(at);
            self.before = Some(began);
        }
    }

    /// Its turn is over; `held` when a hook had held it back.
    pub fn end(&mut self, held: bool, at: u64) {
        if held && let Some(began) = self.before {
            self.began = began;
        }
        self.before = None;
        // One that comes late says nothing of the last.
        if at >= self.over {
            (self.over, self.asked) = (at, held);
        }
    }
}
