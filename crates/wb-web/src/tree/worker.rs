//! Sessions of this host whose agent runs as another user (design §3.7.2). No hook of such
//! an agent reports it here, so there is no record: the hub alone says which sessions these
//! are, and how they stand. Their files come over the worker's socket ([`super::afar`]).
use wb_proto::hub::{AcpFacts, Activity, Summary};
use wb_proto::state::derive;

use super::{Able, ENDED};
use crate::AppState;
use crate::number::Number;
use crate::observed::{ObservedSession, Registry};

/// In place of a host's name, and no host can have it: whatever ID an agent gives its
/// session, it never meets the record or the files of another one.
pub(super) const HOST: &str = "@worker";

/// The session that `id` names, a record's id or number or the sid of a worker's session,
/// and for the latter whether it takes a message now.
pub(super) fn find(
    app: &AppState,
    registry: &Registry,
    id: &str,
) -> Option<(ObservedSession, Option<Able>)> {
    if let Some(record) = registry.get(id) {
        return Some((record, None));
    }
    if observed(id) {
        return None;
    }
    let sessions = app.hub.sessions();
    let mut workers = sessions.iter().filter_map(|s| {
        let acp = s.acp.as_ref()?;
        (acp.worker_clone == Some(true)).then_some((&**s, acp))
    });
    let named = workers.clone().find(|(s, _)| s.sid == id);
    let number = Number::read(id);
    let record = (number.as_ref()).and_then(|n| registry.get(&registry.numbered(n)?));
    let numbered =
        number.and_then(|n| workers.find(|(s, _)| app.numbers.of_hub(s).as_ref() == Some(&n)));
    let (summary, acp) = match (named, record, numbered) {
        // The session's own record, if there is one, says the same ID of its agent.
        (None, Some(record), other)
            if other.is_none_or(|(_, acp)| {
                acp.agent_session_id.as_deref() == Some(&record.session_id)
            }) =>
        {
            return Some((record, None));
        }
        // It could mean either.
        (_, Some(_), _) => return None,
        (Some(a), _, Some(b)) if a.0.sid != b.0.sid => return None,
        (a, None, b) => a.or(b)?,
    };
    let mut session = session(summary, acp);
    session.title = app.title(summary).unwrap_or_default();
    let number = app.numbers.of_hub(summary);
    session.spoken = number.as_ref().map(Number::spoken);
    session.number = number.map(|n| n.to_string());
    Some((session, Some(busy(summary, acp).into())))
}

/// Whether `id` has the form of a record's id. Then it is never a sid.
fn observed(id: &str) -> bool {
    let hex = id.strip_prefix("o_");
    hex.is_some_and(|hex| hex.len() == 16 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// What the hub knows of a session, in the form of a record.
fn session(summary: &Summary, acp: &AcpFacts) -> ObservedSession {
    // Before its agent has named the session there are no files.
    let id = acp.agent_session_id.as_deref().unwrap_or_default();
    let mut session = ObservedSession::blank(HOST, &acp.agent, id, None, summary.created_at);
    session.id.clone_from(&summary.sid);
    session.state = derive(summary);
    session.ended_at = (!summary.alive).then_some(summary.updated_at);
    session
}

/// Why the hub would take no prompt now.
fn busy(summary: &Summary, acp: &AcpFacts) -> Option<&'static str> {
    if !summary.alive {
        Some(ENDED)
    } else if summary.fault.is_some() {
        Some("the session has a fault")
    } else if acp.agent_session_id.is_none() {
        Some("it has not started yet")
    } else if acp.activity != Activity::None {
        Some("a turn is running")
    } else {
        None
    }
}
