//! The owner's messages to observed sessions (design §3.8.3): held in memory until the
//! mod inside that session, `owner-steer` in Claude Code and an extension in omp, fetches
//! them and says what became of each. A restart drops them all. Workbench's own messages go
//! the same way, with another kind, which decides the heading that the mod gives them.

use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use axum::extract::State as AxumState;
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use crate::AppState;
use crate::http::{ApiError, Body, Param};
use crate::observed::{ObservedSession, Registry, id_of};
use crate::tree::ENDED;
use crate::util::now_ms;

/// Longest message, in bytes.
pub const STEER_TEXT_MAX: usize = 8 << 10;
const STEER_KEY_MAX: usize = 128;
/// Messages of one session that may wait for their agent.
pub const STEER_WAITING_MAX: usize = 16;
/// Messages held in all; the oldest settled ones make room.
pub const STEER_MESSAGES_MAX: usize = 512;
/// A mod that has not asked for this long is taken to be gone. It asks every 3 s.
pub const STEER_SILENT: Duration = Duration::from_secs(20);

/// What became of a message.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Fate {
    /// Waits for the agent's next step.
    Queued,
    /// A request of the agent to its model carried it.
    Handed,
    /// The agent ended first.
    Missed,
    Unknown,
}

/// A fate and since when it stands.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Leg {
    pub state: Fate,
    pub at: u64,
}

impl Leg {
    /// Handed and missed are final: a report that comes late does not undo them.
    fn set(&mut self, state: Fate, at: u64) {
        if self.state != state && !matches!(self.state, Fate::Handed | Fate::Missed) {
            *self = Leg { state, at };
        }
    }
}

/// One message as its sender sees it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub id: String,
    pub key: String,
    pub text: String,
    pub at: u64,
    /// When the mod said it holds the message.
    pub taken_at: Option<u64>,
    pub agent: Leg,
    /// The notice to the agent that started this one; `None` for a session itself.
    pub parent: Option<Leg>,
}

impl Receipt {
    /// Whether the mod is still to fetch it.
    fn waits(&self) -> bool {
        self.taken_at.is_none() && self.agent.state == Fate::Queued
    }
}

struct Entry {
    /// The record the message is for, and the one of its session.
    target: String,
    session: String,
    agent_id: Option<String>,
    /// Whether a mod was given it, which may have it without having said so yet.
    offered: bool,
    receipt: Receipt,
}

#[derive(Default)]
struct Inner {
    /// When a mod last asked for a session's messages, by the session's record id.
    asked: HashMap<String, u64>,
    entries: VecDeque<Entry>,
    next: u64,
}

#[derive(Default)]
pub struct Steer(Mutex<Inner>);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Message {
    text: String,
    key: String,
}

/// The messages sent to one record, and why it takes no more when it does not.
#[derive(Debug, Serialize)]
pub struct Receipts {
    pub steerable: bool,
    pub reason: Option<&'static str>,
    pub messages: Vec<Receipt>,
}

/// The programs whose sessions have a mod that asks.
#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Harness {
    #[default]
    Claude,
    Omp,
}

/// The mod's request: its session, and everything it still holds with its fate so far.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Ask {
    /// The mod of Claude Code does not say it.
    #[serde(default)]
    harness: Harness,
    session_id: String,
    held: Vec<Held>,
    /// Whether this mod tells the kinds apart. One that does not is given only messages of
    /// the owner, as it would call each of them that.
    #[serde(default)]
    kinds: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Held {
    id: String,
    agent: Fate,
    parent: Option<Fate>,
}

/// Whose message it is. Only this decides what the agent is told of that, never the text.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Owner,
    /// Workbench's own: nobody wrote it, and it approves nothing.
    Workbench,
}

/// A message on its way to the mod.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Handover {
    id: String,
    kind: Kind,
    /// The sub-agent it is for; `None` for the session itself.
    agent_id: Option<String>,
    text: String,
}

fn refuse(status: StatusCode, message: impl Into<String>) -> ApiError {
    ApiError::new(status, message)
}

fn find(registry: &Registry, id: &str) -> Result<ObservedSession, ApiError> {
    registry
        .get(id)
        .ok_or_else(|| refuse(StatusCode::NOT_FOUND, "no such observed session"))
}

/// The record id of the session `record` belongs to, and the agent's own id when it is a
/// sub-agent. The key says so: a session's `parent` may be one that merely started it.
fn session_of(record: &ObservedSession) -> (String, Option<&str>) {
    let session = format!("{}/{}/{}", record.host, record.harness, record.session_id);
    let agent = record
        .key
        .strip_prefix(&session)
        .and_then(|rest| rest.strip_prefix('/'));
    (id_of(&session), agent)
}

impl Inner {
    fn asks(&self, session: &str, now: u64) -> bool {
        self.asked
            .get(session)
            .is_some_and(|at| now.saturating_sub(*at) <= STEER_SILENT.as_millis() as u64)
    }

    /// Why `record`, of the session `session`, cannot be steered.
    fn reason(&self, record: &ObservedSession, session: &str, now: u64) -> Option<&'static str> {
        if record.ended_at.is_some() {
            Some(ENDED)
        } else if !self.asks(session, now) {
            Some("nothing in the running session asks for messages")
        } else {
            None
        }
    }

    /// Drops what no longer belongs to a record, and settles what no mod can any more:
    /// one that was given to a mod may have arrived, one that was not has not.
    fn settle(&mut self, registry: &Registry, now: u64) {
        self.asked.retain(|id, _| registry.get(id).is_some());
        self.entries.retain(|e| registry.get(&e.target).is_some());
        for i in 0..self.entries.len() {
            let entry = &self.entries[i];
            let ended = registry
                .get(&entry.session)
                .is_none_or(|s| s.ended_at.is_some());
            let fate = match (entry.receipt.taken_at, ended) {
                // At once: the session may be resumed while its mod still counts as asking.
                (None, true) if entry.offered => Fate::Unknown,
                (None, true) => Fate::Missed,
                (Some(_), _) if !self.asks(&entry.session, now) => Fate::Unknown,
                // The mod can still say, or the host may only be out of reach.
                _ => continue,
            };
            let receipt = &mut self.entries[i].receipt;
            for leg in [Some(&mut receipt.agent), receipt.parent.as_mut()] {
                if let Some(leg) = leg.filter(|leg| leg.state == Fate::Queued) {
                    leg.set(fate, now);
                }
            }
        }
    }
}

impl Steer {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Makes a `change` to the registry and settles at once what it leaves waiting for a
    /// session that has ended, so that none is handed to that session when it is resumed.
    pub fn after<T>(&self, registry: &Registry, now: u64, change: impl FnOnce() -> T) -> T {
        let mut inner = self.lock();
        let changed = change();
        if inner.entries.iter().any(|e| e.receipt.waits()) {
            inner.settle(registry, now);
        }
        changed
    }

    /// Queues `message` for the record `id`; the same key and text again is the same message.
    pub fn send(
        &self,
        registry: &Registry,
        id: &str,
        message: Message,
        now: u64,
    ) -> Result<Receipt, ApiError> {
        let Message { text, key } = message;
        if text.trim().is_empty() || text.len() > STEER_TEXT_MAX {
            return Err(refuse(
                StatusCode::BAD_REQUEST,
                format!("text must be 1 to {STEER_TEXT_MAX} bytes"),
            ));
        }
        if key.is_empty() || key.len() > STEER_KEY_MAX {
            return Err(refuse(
                StatusCode::BAD_REQUEST,
                format!("key must be 1 to {STEER_KEY_MAX} bytes"),
            ));
        }
        // Locked first: a session that ends meanwhile would not settle this one.
        let mut inner = self.lock();
        let record = find(registry, id)?;
        inner.settle(registry, now);
        let known = |e: &&Entry| e.target == record.id && e.receipt.key == key;
        if let Some(entry) = inner.entries.iter().find(known) {
            return if entry.receipt.text == text {
                Ok(entry.receipt.clone())
            } else {
                Err(refuse(
                    StatusCode::CONFLICT,
                    "this key was used for another text",
                ))
            };
        }
        let (session, agent_id) = session_of(&record);
        if let Some(reason) = inner.reason(&record, &session, now) {
            return Err(refuse(
                StatusCode::CONFLICT,
                format!("cannot be steered: {reason}"),
            ));
        }
        let waiting = |e: &&Entry| e.session == session && e.receipt.agent.state == Fate::Queued;
        if inner.entries.iter().filter(waiting).count() >= STEER_WAITING_MAX {
            return Err(refuse(
                StatusCode::TOO_MANY_REQUESTS,
                "too many messages wait for this session",
            ));
        }
        if inner.entries.len() >= STEER_MESSAGES_MAX {
            // The notice to a parent at rest may never settle, so it does not count here.
            let settled = |e: &Entry| e.receipt.agent.state != Fate::Queued;
            let Some(oldest) = inner.entries.iter().position(settled) else {
                return Err(refuse(
                    StatusCode::TOO_MANY_REQUESTS,
                    "too many messages wait",
                ));
            };
            inner.entries.remove(oldest);
        }
        inner.next += 1;
        let queued = Leg {
            state: Fate::Queued,
            at: now,
        };
        let receipt = Receipt {
            // Unique across restarts, so a mod never takes one for another.
            id: format!("m_{now:x}_{:x}", inner.next),
            key,
            text,
            at: now,
            taken_at: None,
            agent: queued,
            parent: agent_id.is_some().then_some(queued),
        };
        inner.entries.push_back(Entry {
            session,
            agent_id: agent_id.map(str::to_owned),
            target: record.id,
            offered: false,
            receipt: receipt.clone(),
        });
        Ok(receipt)
    }

    pub fn receipts(&self, registry: &Registry, id: &str, now: u64) -> Result<Receipts, ApiError> {
        let record = find(registry, id)?;
        let mut inner = self.lock();
        inner.settle(registry, now);
        let reason = inner.reason(&record, &session_of(&record).0, now);
        Ok(Receipts {
            steerable: reason.is_none(),
            reason,
            messages: inner
                .entries
                .iter()
                .filter(|e| e.target == record.id)
                .map(|e| e.receipt.clone())
                .collect(),
        })
    }

    /// Files what the mod says of the messages it holds, and hands over the others. A
    /// message is offered until the mod says it holds it, so a lost answer loses nothing;
    /// one it held and no longer lists was lost with the mod. Workbench's own is offered
    /// once. `unit` is where the session runs that coordinates the others.
    pub fn exchange(
        &self,
        registry: &Registry,
        host: &str,
        unit: Option<&str>,
        ask: &Ask,
        now: u64,
    ) -> Vec<Handover> {
        // Only `host`'s own sessions: the id is made from the client's host.
        let harness = match ask.harness {
            Harness::Claude => "claude",
            Harness::Omp => "omp",
        };
        let key = format!("{host}/{harness}/{}", ask.session_id);
        let session = id_of(&key);
        if registry.get(&session).is_none() {
            return Vec::new();
        }
        let mut inner = self.lock();
        // First, so that what a session missed is not handed to it when it is resumed.
        inner.settle(registry, now);
        inner.asked.insert(session.clone(), now);
        let mut handover = Vec::new();
        for entry in inner.entries.iter_mut().filter(|e| e.session == session) {
            let receipt = &mut entry.receipt;
            if let Some(held) = ask.held.iter().find(|h| h.id == receipt.id) {
                receipt.taken_at.get_or_insert(now);
                receipt.agent.set(held.agent, now);
                if let Some((leg, state)) = receipt.parent.as_mut().zip(held.parent) {
                    leg.set(state, now);
                }
            } else if receipt.waits() {
                entry.offered = true;
                handover.push(Handover {
                    id: receipt.id.clone(),
                    kind: Kind::Owner,
                    agent_id: entry.agent_id.clone(),
                    text: receipt.text.clone(),
                });
            } else {
                for leg in [Some(&mut receipt.agent), receipt.parent.as_mut()] {
                    if let Some(leg) = leg.filter(|leg| leg.state == Fate::Queued) {
                        leg.set(Fate::Unknown, now);
                    }
                }
            }
        }
        // What the owner wrote to the session itself comes first, and begins a turn.
        let mut own = (inner.entries.iter()).filter(|e| e.target == session);
        let queued = own.any(|e| e.receipt.agent.state == Fate::Queued);
        // Nor does a message to a helper wait until this is saved: the mod asks again.
        if !ask.kinds || queued || !handover.is_empty() {
            return handover;
        }
        inner.next += 1;
        let id = format!("w_{now:x}_{:x}", inner.next);
        // This writes to the disk, and nobody else is to wait for that.
        drop(inner);
        let notice = registry.notice(&key, unit, now).map(|text| Handover {
            id,
            kind: Kind::Workbench,
            agent_id: None,
            text,
        });
        notice.into_iter().collect()
    }
}

/// A request body as `T`, or 400.
pub fn parse<T: serde::de::DeserializeOwned>(body: &[u8]) -> Result<T, ApiError> {
    serde_json::from_slice(body).map_err(|_| refuse(StatusCode::BAD_REQUEST, "bad body"))
}

/// The page's two operations, behind the browser's floor (relative to `/api`).
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/observed/{id}/message", post(send))
        .route("/observed/{id}/messages", get(receipts))
}

fn registry(app: &AppState) -> Result<&Registry, ApiError> {
    match &app.observed {
        Some(observed) => Ok(&observed.registry),
        None => Err(refuse(StatusCode::NOT_FOUND, "no such observed session")),
    }
}

async fn send(
    AxumState(app): AxumState<AppState>,
    Param(id): Param<String>,
    Body(body): Body,
) -> Result<Json<Receipt>, ApiError> {
    let receipt = app
        .steer
        .send(registry(&app)?, &id, parse(&body)?, now_ms())?;
    Ok(Json(receipt))
}

async fn receipts(
    AxumState(app): AxumState<AppState>,
    Param(id): Param<String>,
) -> Result<Json<Receipts>, ApiError> {
    Ok(Json(app.steer.receipts(registry(&app)?, &id, now_ms())?))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const SILENT: u64 = STEER_SILENT.as_millis() as u64;

    struct World {
        steer: Steer,
        registry: Registry,
        _dir: tempfile::TempDir,
    }

    /// The host `devbox` runs the session `s` and its sub-agent `a1`.
    fn world() -> World {
        let dir = tempfile::tempdir().unwrap();
        let registry = Registry::load(dir.path(), "hub", dir.path(), 0, Default::default());
        let w = World {
            steer: Steer::default(),
            registry,
            _dir: dir,
        };
        w.event("SessionStart", json!({"source": "startup"}), 0);
        w.event("SubagentStart", json!({"agent_id": "a1"}), 0);
        w
    }

    impl World {
        fn event(&self, name: &str, more: serde_json::Value, at: u64) {
            let mut payload = json!({"session_id": "s", "hook_event_name": name, "cwd": "/x"});
            let more = more.as_object().unwrap().clone();
            payload.as_object_mut().unwrap().extend(more);
            self.registry
                .ingest(
                    "devbox",
                    json!({"harness": "claude", "payload": payload}),
                    at,
                )
                .unwrap();
        }

        fn ask(&self, held: serde_json::Value, now: u64) -> Vec<String> {
            let ask = json!({"sessionId": "s", "held": held});
            let ask = serde_json::from_value(ask).unwrap();
            self.steer
                .exchange(&self.registry, "devbox", None, &ask, now)
                .into_iter()
                .map(|m| m.id)
                .collect()
        }

        fn send(&self, id: &str, key: &str, now: u64) -> Result<Receipt, StatusCode> {
            let message = Message {
                text: "stop that".into(),
                key: key.into(),
            };
            self.steer
                .send(&self.registry, id, message, now)
                .map_err(|e| axum::response::IntoResponse::into_response(e).status())
        }

        fn fates(&self, id: &str, now: u64) -> Vec<(Fate, Option<Fate>)> {
            let Ok(receipts) = self.steer.receipts(&self.registry, id, now) else {
                panic!("no receipts of {id}");
            };
            let fates = |r: &Receipt| (r.agent.state, r.parent.map(|p| p.state));
            receipts.messages.iter().map(fates).collect()
        }
    }

    fn session() -> String {
        id_of("devbox/claude/s")
    }

    fn agent() -> String {
        id_of("devbox/claude/s/a1")
    }

    #[test]
    fn a_message_is_offered_until_the_mod_holds_it() {
        let w = world();
        w.ask(json!([]), 1);
        let id = w.send(&agent(), "k", 2).unwrap().id;
        assert_eq!(w.ask(json!([]), 3), std::slice::from_ref(&id));
        // The answer was lost: it is offered again.
        assert_eq!(w.ask(json!([]), 4), std::slice::from_ref(&id));
        let held = json!([{"id": id, "agent": "queued", "parent": "queued"}]);
        assert!(w.ask(held, 5).is_empty());
        // The mod was loaded anew and forgot it: it may have arrived, so it is not sent twice.
        assert!(w.ask(json!([]), 6).is_empty());
        let lost = (Fate::Unknown, Some(Fate::Unknown));
        assert_eq!(w.fates(&agent(), 7), [lost]);
    }

    #[test]
    fn a_mod_asks_for_a_session_of_its_own_program() {
        let w = world();
        let omp = |kind: &str, agent: Option<&str>| {
            let payload = json!({"session_id": "s", "kind": kind, "agent_id": agent, "cwd": "/x"});
            let event = json!({"harness": "omp", "payload": payload});
            w.registry.ingest("devbox", event, 0).unwrap();
        };
        omp("start", None);
        omp("subagent_start", Some("Scout"));
        let ask = |more: serde_json::Value| {
            let mut ask = json!({"sessionId": "s", "held": []});
            ask.as_object_mut()
                .unwrap()
                .extend(more.as_object().unwrap().clone());
            let ask = serde_json::from_value(ask).ok()?;
            let given = w.steer.exchange(&w.registry, "devbox", None, &ask, 1);
            Some(given.into_iter().map(|m| (m.id, m.agent_id)).collect())
        };
        let none = Some(Vec::new());
        assert_eq!(ask(json!({"harness": "omp"})), none);
        // The session of the same name in the other program is not asked for by that.
        assert_eq!(w.send(&session(), "k", 1), Err(StatusCode::CONFLICT));
        let own = w.send(&id_of("devbox/omp/s"), "k", 1).unwrap().id;
        let helper = w.send(&id_of("devbox/omp/s/Scout"), "k", 1).unwrap();
        assert!(helper.parent.is_some());
        assert_eq!(ask(json!({})), none);
        let both = vec![(own, None), (helper.id, Some("Scout".to_owned()))];
        assert_eq!(ask(json!({"harness": "omp"})), Some(both));
        assert_eq!(ask(json!({"harness": "codex"})), None);
    }

    #[test]
    fn a_silent_mod_leaves_what_it_fetched_unknown_and_a_late_word_corrects_it() {
        let w = world();
        w.ask(json!([]), 1);
        let id = w.send(&session(), "k", 1).unwrap().id;
        let held = |agent: &str| json!([{"id": id, "agent": agent}]);
        w.ask(held("queued"), 2);
        assert_eq!(w.fates(&session(), 2 + SILENT), [(Fate::Queued, None)]);
        assert_eq!(w.fates(&session(), 3 + SILENT), [(Fate::Unknown, None)]);
        w.ask(held("handed"), 4 + SILENT);
        assert_eq!(w.fates(&session(), 5 + SILENT), [(Fate::Handed, None)]);
    }

    #[test]
    fn a_message_never_fetched_is_missed_once_its_session_has_ended() {
        let w = world();
        w.ask(json!([]), 1);
        w.send(&agent(), "k", 1).unwrap();
        // The host may be out of reach for a while.
        let queued = (Fate::Queued, Some(Fate::Queued));
        assert_eq!(w.fates(&agent(), 10 * SILENT), [queued]);
        w.event("SessionEnd", json!({"reason": "other"}), 10 * SILENT);
        let missed = (Fate::Missed, Some(Fate::Missed));
        assert_eq!(w.fates(&agent(), 10 * SILENT), [missed]);
    }

    #[test]
    fn a_message_given_to_a_mod_that_never_said_so_may_have_arrived() {
        let w = world();
        w.ask(json!([]), 1);
        let id = w.send(&session(), "k", 1).unwrap().id;
        assert_eq!(w.ask(json!([]), 2), std::slice::from_ref(&id));
        w.event("SessionEnd", json!({"reason": "other"}), 3);
        assert_eq!(w.fates(&session(), 3), [(Fate::Unknown, None)]);
        // The mod's last word can still come, and one from before it changes nothing.
        w.ask(json!([{"id": id, "agent": "handed"}]), 4);
        w.ask(json!([{"id": id, "agent": "queued"}]), 5);
        w.ask(json!([]), 6);
        assert_eq!(w.fates(&session(), 6), [(Fate::Handed, None)]);
    }

    #[test]
    fn a_resumed_session_is_not_handed_what_it_missed() {
        let resume = |w: &World, at| {
            w.event("SessionStart", json!({"source": "resume"}), at);
        };
        // Also within the time that its mod counts as asking.
        for back in [3, 2 * SILENT] {
            let w = world();
            w.ask(json!([]), 1);
            for i in 0..STEER_WAITING_MAX {
                w.send(&session(), &format!("k{i}"), 1).unwrap();
            }
            w.steer.after(&w.registry, 2, || {
                w.event("SessionEnd", json!({"reason": "other"}), 2)
            });
            // Nobody looked at the receipts in between.
            resume(&w, back);
            assert!(w.ask(json!([]), back).is_empty());
            assert_eq!(w.fates(&session(), back)[0], (Fate::Missed, None));
            // What was missed does not wait, so there is room again.
            let id = w.send(&session(), "new", back).unwrap().id;
            assert_eq!(w.ask(json!([]), back), [id]);
        }
    }

    #[test]
    fn waiting_messages_and_receipts_are_bounded() {
        let w = world();
        w.ask(json!([]), 1);
        for i in 0..STEER_WAITING_MAX {
            w.send(&agent(), &format!("k{i}"), 1).unwrap();
        }
        let refused = Err(StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(w.send(&session(), "more", 1), refused);
        // The same message again takes no room.
        assert!(w.send(&agent(), "k0", 1).is_ok());
        // One that the mod holds still waits, until its agent has it.
        let ids = w.ask(json!([]), 1);
        w.ask(json!([{"id": ids[0], "agent": "queued"}]), 1);
        assert_eq!(w.send(&session(), "more", 1), refused);
        w.ask(json!([{"id": ids[0], "agent": "handed"}]), 1);
        assert!(w.send(&session(), "more", 1).is_ok());

        let w = world();
        for i in 0..=STEER_MESSAGES_MAX {
            w.ask(json!([]), 1);
            // Its parent never wakes to hear of it.
            let id = w.send(&agent(), &format!("k{i}"), 1).unwrap().id;
            let held = json!([{"id": id, "agent": "handed", "parent": "queued"}]);
            w.ask(held, 1);
        }
        let Ok(kept) = w.steer.receipts(&w.registry, &agent(), 1) else {
            panic!("no receipts");
        };
        assert_eq!(kept.messages.len(), STEER_MESSAGES_MAX);
        assert_eq!(kept.messages[0].key, "k1");
    }
}
