//! What a session is called, in the page, the API and the connector alike.
//!
//! An observed session is titled by [`crate::observed`], from its events and its own
//! files. A session of the hub is titled here, from what is known of it, best first.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tokio::time::{MissedTickBehavior, interval, sleep};
use uuid::Uuid;
use wb_proto::hub::{Kind, Summary};

use crate::brain::Brain;
use crate::{App, AppState, FeedMsg, basename};

/// How long the title of a task is used before it is asked for again, and how long to
/// wait when second-brain did not answer.
const TASK_AGE: Duration = Duration::from_secs(300);
const TASK_RETRY: Duration = Duration::from_secs(30);
/// When to look for a worker's name after its first event: its parent writes the file
/// that has it a moment before or after that.
const LOOKS: [Duration; 4] = [
    Duration::ZERO,
    Duration::from_millis(500),
    Duration::from_millis(1500),
    Duration::from_secs(3),
];

/// The titles of tasks by reference, `None` where one has none, and when to ask again.
#[derive(Default)]
pub struct Tasks(Mutex<HashMap<String, (Option<String>, Instant)>>);

impl Tasks {
    fn lock(&self) -> MutexGuard<'_, HashMap<String, (Option<String>, Instant)>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl App {
    /// Its task's title, the title its agent gave it, the first line of its brief, or
    /// its agent and project. An id says nothing to a reader, so it is never a title:
    /// a terminal has none.
    pub fn title(&self, s: &Summary) -> Option<String> {
        let acp = s.acp.as_ref().filter(|_| s.kind == Kind::Acp)?;
        let task = acp.task.as_deref().and_then(|task| match reference(task) {
            Some(r) => self
                .tasks
                .lock()
                .get(r)
                .and_then(|(title, _)| title.clone()),
            // Words are a title. A link or another tracker's number is not.
            None => task.contains(' ').then(|| task.to_owned()),
        });
        let observed = || {
            let registry = &self.observed.as_ref()?.registry;
            registry.title_in(&s.host, &s.sid)
        };
        let said = |t: &Option<String>| t.clone().filter(|t| !t.trim().is_empty());
        let title = task
            .or_else(|| said(&acp.title))
            .or_else(observed)
            .or_else(|| said(&acp.brief))
            .unwrap_or_else(|| {
                let project = basename(&s.cwd).unwrap_or("(no cwd)");
                format!("{} · {project}", acp.agent)
            });
        Some(title)
    }

    /// The title of the hub session `sid`.
    pub fn title_of(&self, sid: &str) -> Option<String> {
        let summary = self.hub.state().sessions.get(sid).cloned()?;
        self.title(&summary)
    }

    /// Sends the hub session `sid` to the pages again, after its title changed.
    pub fn tell(&self, sid: &str) {
        if let Some(summary) = self.hub.state().sessions.get(sid).cloned() {
            let _ = self.feed.send(FeedMsg::Session(summary));
        }
    }
}

/// The task as second-brain knows it: its name `task:` and a number, the id, or after `task:` the end of the id.
fn reference(task: &str) -> Option<&str> {
    let rest = task.strip_prefix("task:").unwrap_or(task);
    if rest.len() == 36 && Uuid::parse_str(rest).is_ok() {
        return Some(rest);
    }
    if rest.len() == task.len() || rest.is_empty() {
        return None;
    }
    if rest.len() == 8 && rest.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Some(rest);
    }
    (rest.bytes().all(|b| b.is_ascii_digit() || b == b'-')).then_some(task)
}

/// Titles the observed session `id` from its files on this host.
pub async fn find(app: &AppState, id: String) {
    for wait in LOOKS {
        sleep(wait).await;
        let (app, id) = (app.clone(), id.clone());
        let look = tokio::task::spawn_blocking(move || {
            let observed = app.observed.as_ref();
            observed.is_some_and(|o| app.trees.name(&o.registry, &id))
        });
        if !look.await.unwrap_or_default() {
            return;
        }
    }
}

/// Titles the sessions known at the start, then keeps the titles of tasks.
pub async fn follow(app: AppState) {
    if let Some(registry) = app.observed.as_ref().map(|o| o.registry.clone()) {
        let app = app.clone();
        tokio::task::spawn_blocking(move || {
            for s in registry.list() {
                if s.host == app.cfg.host {
                    app.trees.name(&registry, &s.id);
                }
            }
        });
    }
    let Some(brain) = &app.brain else { return };
    let mut tick = interval(Duration::from_secs(1));
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            () = app.stopped() => return,
            _ = tick.tick() => app.ask_tasks(brain).await,
        }
    }
}

impl App {
    /// Asks second-brain for the tasks whose title is unknown or old.
    async fn ask_tasks(&self, brain: &Brain) {
        let task = |s: &Summary| {
            let task = s.acp.as_ref()?.task.as_deref()?;
            reference(task).map(str::to_owned)
        };
        let sessions = self.hub.sessions();
        let mut used: Vec<String> = sessions.iter().filter_map(|s| task(s)).collect();
        used.sort_unstable();
        used.dedup();
        self.tasks.lock().retain(|r, _| used.contains(r));
        for r in used {
            let held = self.tasks.lock().get(&r).cloned();
            if held.as_ref().is_some_and(|(_, due)| *due > Instant::now()) {
                continue;
            }
            let old = held.and_then(|(title, _)| title);
            let (title, wait) = match brain.title(&r).await {
                Ok(title) => (title.filter(|t| !t.trim().is_empty()), TASK_AGE),
                // second-brain is away: what is known still holds.
                Err(_) => (old.clone(), TASK_RETRY),
            };
            let changed = title != old;
            let due = Instant::now() + wait;
            self.tasks.lock().insert(r.clone(), (title, due));
            if changed {
                for s in sessions.iter().filter(|s| task(s).as_ref() == Some(&r)) {
                    self.tell(&s.sid);
                }
            }
        }
    }
}
