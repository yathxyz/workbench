use axum::extract::State;
use axum::http::{Method, StatusCode};
use axum::routing::{get, patch};
use axum::{Json, Router};
use futures_util::{StreamExt, stream};
use serde::de::{DeserializeOwned, IgnoredAny};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use tokio::time::timeout;
use uuid::Uuid;

use super::{
    Brain, Error, NoQuery, REQUEST_TIMEOUT, configured, empty_if_null, present, response_bytes,
    write_body,
};
use crate::AppState;
use crate::http::{ApiQuery, Body, Param};
use crate::observed::TaskIs;

const SEARCH: &str = "v1/search";
const TITLES: &str = "v1/titles";
const NODES: &str = "v1/nodes";
const JOURNAL: &str = "v1/journal";
const QUERY_MAX: usize = 200;
const RECORD_LIMIT: usize = 50;
const TITLE_LIMIT: usize = 200; // Brain's maximum; many of these may be projections.
const NODE_READS: usize = 4; // at a time
const SNIPPET_CHARS: usize = 240; // Brain's journal excerpt; a shorter one is the whole text.
const JOURNAL_CHARS: usize = 16_000; // of one entry's text
const HISTORY_LIMIT: usize = 20;
const LIST_BYTES: usize = 1 << 20;
const NODE_BYTES: usize = 4 << 20;
const HISTORY_BYTES: usize = 8 << 20;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/brain/records", get(search))
        .route("/brain/records/by-org-id", get(by_org_id))
        .route("/brain/records/by-markdown-id", get(by_markdown_id))
        .route("/brain/records/{id}", get(detail))
        .route("/brain/journal", get(journal))
        .route("/brain/held-notes", get(held))
        .route("/brain/held-notes/{id}", patch(save))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchQuery {
    q: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IdentifierQuery {
    value: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct JournalQuery {
    date: String,
    to: Option<String>,
    tz: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct NoteWrite {
    body: String,
    expect_revision: i32,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct RecordId(Uuid);

impl RecordId {
    pub(super) fn parse(value: &str) -> Result<Self, Error> {
        // Unlike Brain's generic resolver, accept only the full UUID, never
        // a short id or scheme:value, here or in the write preflight.
        if value.len() != 36 {
            return Err(Error::BadRequest("bad Brain record id"));
        }
        Uuid::parse_str(value)
            .map(Self)
            .map_err(|_| Error::BadRequest("bad Brain record id"))
    }

    pub(super) fn url(self, brain: &Brain) -> reqwest::Url {
        node_url(
            brain,
            self.0.hyphenated().encode_lower(&mut Uuid::encode_buffer()),
        )
    }
}

impl<'de> Deserialize<'de> for RecordId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Self::parse(&String::deserialize(deserializer)?)
            .map_err(|_| serde::de::Error::custom("expected a full Brain record id"))
    }
}

impl Serialize for RecordId {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(&self.0)
    }
}

#[derive(Deserialize, Serialize)]
struct RecordRow {
    id: RecordId,
    kind: String,
    title: Option<String>,
    tags: Vec<String>,
    trust: String,
    updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    snippet: Option<String>,
}

#[derive(Serialize)]
struct RecordList {
    records: Vec<RecordRow>,
    truncated: bool,
}

#[derive(Serialize)]
struct RecordDetail {
    #[serde(flatten)]
    row: RecordRow,
    body: String,
    revision: i32,
    held: bool,
    page: bool,
    links: Vec<Link>,
    history: Option<Vec<Revision>>,
}

#[derive(Deserialize)]
struct WireJournal {
    entries: Vec<JournalRow>,
    next_cursor: Option<IgnoredAny>,
}

#[derive(Deserialize)]
struct JournalRow {
    id: RecordId,
    date: String,
    occurred_at: String,
    title: Option<String>,
    #[serde(default, deserialize_with = "empty_if_null")]
    snippet: String,
}

#[derive(Serialize)]
struct Journal {
    entries: Vec<JournalEntry>,
    truncated: bool,
}

#[derive(Serialize)]
struct JournalEntry {
    id: RecordId,
    date: String,
    occurred_at: String,
    title: Option<String>,
    body: String,
    truncated: bool,
}

#[derive(Deserialize)]
struct WireResults<T> {
    results: Vec<T>,
}

#[derive(Deserialize)]
struct TitleCandidate {
    id: RecordId,
    path: Option<IgnoredAny>,
}

#[derive(Deserialize)]
struct WireRecord<B = String, L = Vec<Link>, I = IgnoredAny> {
    #[serde(flatten)]
    row: RecordRow,
    revision: i32,
    body: Option<B>,
    props: WireProps,
    deleted_at: Option<IgnoredAny>,
    links: L,
    identifiers: Option<I>,
}

type Summary = WireRecord<IgnoredAny, IgnoredAny>;

#[derive(Deserialize)]
struct WireProps {
    // Merely having this key means projected, including an empty array or null.
    #[serde(default, deserialize_with = "present")]
    sources: Option<IgnoredAny>,
    // Brain reads the text of such a note from its HTML page, and refuses to have it written.
    #[serde(default, deserialize_with = "present")]
    page: Option<IgnoredAny>,
}

#[derive(Deserialize)]
struct Identifier {
    scheme: String,
    value: String,
}

#[derive(Deserialize, Serialize)]
struct Link {
    id: RecordId,
    kind: String,
    title: Option<String>,
    rel: String,
    forward: bool,
}

#[derive(Deserialize, Serialize)]
struct Revision {
    revision: i32,
    title: Option<String>,
    trust: String,
    written_at: String,
}

#[derive(Deserialize)]
struct History {
    revisions: Vec<Revision>,
}

impl<B, L, I> WireRecord<B, L, I> {
    fn require_id(&self, id: RecordId) -> Result<(), Error> {
        if self.row.id != id {
            return Err(Error::Unavailable);
        }
        self.require_live()
    }

    fn require_live(&self) -> Result<(), Error> {
        if self.deleted_at.is_some() {
            return Err(Error::RecordNotFound);
        }
        Ok(())
    }

    fn held(&self) -> bool {
        self.row.kind == "note" && self.props.sources.is_none()
    }

    fn require_held(&self) -> Result<(), Error> {
        if !self.held() {
            return Err(Error::RecordNotFound);
        }
        Ok(())
    }
}

impl<I> WireRecord<String, Vec<Link>, I> {
    fn into_detail(self, history: Option<Vec<Revision>>) -> RecordDetail {
        let held = self.held();
        let page = self.props.page.is_some();
        RecordDetail {
            row: self.row,
            body: self.body.unwrap_or_default(),
            revision: self.revision,
            held,
            page,
            links: self.links,
            history,
        }
    }
}

fn search_expression(q: &str) -> Result<&str, Error> {
    if q.chars().take(QUERY_MAX + 1).count() > QUERY_MAX || q.contains('\0') {
        return Err(Error::BadRequest("bad Brain search query"));
    }
    // Brain rejects a blank expression. '*' has no text to rank and returns recent records.
    Ok(if q.trim().is_empty() { "*" } else { q })
}

fn org_value(value: &str) -> Result<&str, Error> {
    if value.is_empty()
        || value.chars().take(QUERY_MAX + 1).count() > QUERY_MAX
        || value.chars().any(|c| {
            c.is_whitespace() || c.is_control() || matches!(c, '/' | '\\' | '?' | '#' | '%')
        })
    {
        return Err(Error::BadRequest("bad Brain Org id"));
    }
    Ok(value)
}

fn node_url(brain: &Brain, reference: &str) -> reqwest::Url {
    let mut url = brain.url(NODES);
    url.path_segments_mut()
        .expect("Brain base URL is HTTP(S)")
        .push(reference);
    url
}

async fn ask<T: DeserializeOwned>(
    brain: &Brain,
    token: &str,
    url: reqwest::Url,
    max: usize,
    write: Option<&NoteWrite>,
) -> Result<T, Error> {
    let method = if write.is_some() {
        Method::PATCH
    } else {
        Method::GET
    };
    let mut request = brain.request(method, url)?.bearer_auth(token.trim());
    if let Some(fields) = write {
        request = request.json(fields);
    }
    let response = request.send().await.map_err(|_| Error::Unavailable)?;
    // Never return the upstream refusal body. It may echo private details or
    // name records that aren't visible when the request finishes.
    match response.status() {
        StatusCode::OK => {}
        StatusCode::NOT_FOUND => return Err(Error::RecordNotFound),
        StatusCode::CONFLICT if write.is_some() => return Err(Error::NoteConflict),
        StatusCode::BAD_REQUEST => return Err(Error::BadRequest("Brain rejected the request")),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            return Err(Error::FixedRefusal(
                StatusCode::FORBIDDEN,
                "Brain access denied",
            ));
        }
        StatusCode::PAYLOAD_TOO_LARGE if write.is_some() => {
            return Err(Error::FixedRefusal(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Brain note body is too large",
            ));
        }
        _ => return Err(Error::Unavailable),
    }
    let bytes = response_bytes(response, max).await?;
    serde_json::from_slice(&bytes).map_err(|_| Error::Unavailable)
}

/// The title of the record that `reference` names: an id, or `scheme:value`.
pub(super) async fn title(brain: &Brain, reference: &str) -> Result<Option<String>, Error> {
    #[derive(Deserialize)]
    struct Titled {
        title: Option<String>,
    }
    let token = brain.token().await?;
    let url = node_url(brain, reference);
    let node: Titled = ask(brain, &token, url, NODE_BYTES, None).await?;
    Ok(node.title)
}

/// How a task stands.
pub(crate) struct Task {
    pub id: String,
    pub is: TaskIs,
    /// It is never done, but moves on to its next date.
    pub repeats: bool,
}

/// The task with the id `name`, which may be a short one or the time it was made at.
pub(super) async fn task(brain: &Brain, name: &str) -> Result<Task, Error> {
    #[derive(Deserialize)]
    struct Node {
        id: String,
        kind: String,
        props: Props,
        deleted_at: Option<IgnoredAny>,
    }
    #[derive(Deserialize)]
    struct Props {
        state: Option<String>,
        recur: Option<String>,
    }
    if name.is_empty() || !(name.bytes()).all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err(Error::RecordNotFound);
    }
    let made = name.len() == 15 && name.as_bytes()[8] == b'-';
    let reference = if made {
        format!("task:{name}")
    } else {
        name.to_owned()
    };
    let token = brain.token().await?;
    let url = node_url(brain, &reference);
    let node: Node = ask(brain, &token, url, NODE_BYTES, None).await?;
    if node.kind != "task" {
        return Err(Error::RecordNotFound);
    }
    let is = match node.props.state.as_deref() {
        _ if node.deleted_at.is_some() => TaskIs::Dropped,
        Some("done") => TaskIs::Done,
        Some("cancelled") => TaskIs::Dropped,
        _ => TaskIs::Open,
    };
    Ok(Task {
        id: node.id,
        is,
        repeats: node.props.recur.is_some(),
    })
}

async fn search(
    State(app): State<AppState>,
    ApiQuery(query): ApiQuery<SearchQuery>,
) -> Result<Json<RecordList>, Error> {
    let q = search_expression(query.q.as_deref().unwrap_or_default())?;
    let brain = configured(&app)?;
    let limit = RECORD_LIMIT.to_string();
    let url = brain.filtered_url(SEARCH, [("q", Some(q)), ("limit", Some(&limit))]);
    let token = brain.token().await?;
    let WireResults { mut results } = ask(brain, &token, url, LIST_BYTES, None).await?;
    let truncated = results.len() >= RECORD_LIMIT;
    results.truncate(RECORD_LIMIT);
    Ok(Json(RecordList {
        records: results,
        truncated,
    }))
}

async fn get_record<B: DeserializeOwned, L: DeserializeOwned>(
    brain: &Brain,
    token: &str,
    id: RecordId,
) -> Result<WireRecord<B, L>, Error> {
    let node: WireRecord<B, L> = ask(brain, token, id.url(brain), NODE_BYTES, None).await?;
    node.require_id(id)?;
    Ok(node)
}

async fn get_history<I>(
    brain: &Brain,
    token: &str,
    node: WireRecord<String, Vec<Link>, I>,
) -> Result<Json<RecordDetail>, Error> {
    let mut url = node.row.id.url(brain);
    url.path_segments_mut()
        .expect("Brain base URL is HTTP(S)")
        .push("history");
    // Brain returns all accessible versions, including their bodies. Keep
    // an independent byte/time cap and only disclose the previous metadata.
    let history = match timeout(
        std::time::Duration::from_secs(3),
        ask::<History>(brain, token, url, HISTORY_BYTES, None),
    )
    .await
    {
        Ok(Ok(History { mut revisions })) => {
            // A write between both requests is newer than our detail snapshot.
            revisions.retain(|version| version.revision < node.revision);
            revisions.truncate(HISTORY_LIMIT);
            Some(revisions)
        }
        Ok(Err(Error::RecordNotFound)) => return Err(Error::RecordNotFound),
        // A scoped credential or a long history may still allow the current record.
        _ => None,
    };
    Ok(Json(node.into_detail(history)))
}

async fn detail(
    State(app): State<AppState>,
    Param(id): Param<String>,
    ApiQuery(_): ApiQuery<NoQuery>,
) -> Result<Json<RecordDetail>, Error> {
    let id = RecordId::parse(&id)?;
    let brain = configured(&app)?;
    let token = brain.token().await?;
    let node = get_record(brain, &token, id).await?;
    get_history(brain, &token, node).await
}

async fn by_org_id(
    State(app): State<AppState>,
    ApiQuery(query): ApiQuery<IdentifierQuery>,
) -> Result<Json<RecordDetail>, Error> {
    by_identifier(&app, "org-id", org_value(&query.value)?).await
}

async fn by_markdown_id(
    State(app): State<AppState>,
    ApiQuery(query): ApiQuery<IdentifierQuery>,
) -> Result<Json<RecordDetail>, Error> {
    let value = &query.value;
    if value.is_empty()
        || value.len() > QUERY_MAX
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err(Error::BadRequest("bad Brain Markdown id"));
    }
    by_identifier(&app, "markdown-id", value).await
}

async fn by_identifier(
    app: &AppState,
    scheme: &str,
    value: &str,
) -> Result<Json<RecordDetail>, Error> {
    let brain = configured(app)?;
    let reference = format!("{scheme}:{value}");
    let token = brain.token().await?;
    let node: WireRecord<String, Vec<Link>, Vec<Identifier>> =
        ask(brain, &token, node_url(brain, &reference), NODE_BYTES, None).await?;
    node.require_live()?;
    if !node.identifiers.as_ref().is_some_and(|ids| {
        ids.iter()
            .any(|id| id.scheme == scheme && id.value == value)
    }) {
        return Err(Error::RecordNotFound);
    }
    get_history(brain, &token, node).await
}

async fn journal(
    State(app): State<AppState>,
    ApiQuery(query): ApiQuery<JournalQuery>,
) -> Result<Json<Journal>, Error> {
    let brain = configured(&app)?;
    let limit = RECORD_LIMIT.to_string();
    let url = brain.filtered_url(
        JOURNAL,
        [
            ("date", Some(&query.date)),
            ("to", query.to.as_deref()),
            ("tz", query.tz.as_deref()),
            ("limit", Some(&limit)),
        ],
    );
    let token = brain.token().await?;
    timeout(REQUEST_TIMEOUT, async {
        let WireJournal {
            entries: mut rows,
            next_cursor,
        } = ask(brain, &token, url, LIST_BYTES, None).await?;
        let truncated = next_cursor.is_some() || rows.len() > RECORD_LIMIT;
        rows.truncate(RECORD_LIMIT);
        let mut reads = stream::iter(
            rows.into_iter()
                .map(|row| journal_entry(brain, &token, row)),
        )
        .buffered(NODE_READS);
        let mut entries = Vec::new();
        while let Some(entry) = reads.next().await {
            match entry {
                Ok(entry) => entries.push(entry),
                // Deleted or hidden since the list was read.
                Err(Error::RecordNotFound) => {}
                Err(error) => return Err(error),
            }
        }
        Ok(Json(Journal { entries, truncated }))
    })
    .await
    .map_err(|_| Error::Unavailable)?
}

/// Brain lists an excerpt. Only an entry that fills it needs a read of its own.
async fn journal_entry(brain: &Brain, token: &str, row: JournalRow) -> Result<JournalEntry, Error> {
    let mut body = row.snippet;
    if body.chars().count() >= SNIPPET_CHARS {
        let node: WireRecord<String, IgnoredAny> = get_record(brain, token, row.id).await?;
        body = node.body.unwrap_or_default();
    }
    let cut = body.char_indices().nth(JOURNAL_CHARS).map(|(at, _)| at);
    if let Some(at) = cut {
        body.truncate(at);
    }
    Ok(JournalEntry {
        id: row.id,
        date: row.date,
        occurred_at: row.occurred_at,
        title: row.title,
        body,
        truncated: cut.is_some(),
    })
}

async fn held(
    State(app): State<AppState>,
    ApiQuery(_): ApiQuery<NoQuery>,
) -> Result<Json<RecordList>, Error> {
    let brain = configured(&app)?;
    let limit = TITLE_LIMIT.to_string();
    let url = brain.filtered_url(TITLES, [("kind", Some("note")), ("limit", Some(&limit))]);
    let token = brain.token().await?;
    timeout(REQUEST_TIMEOUT, async {
        let WireResults {
            results: mut candidates,
        }: WireResults<TitleCandidate> = ask(brain, &token, url, LIST_BYTES, None).await?;
        let full = candidates.len() >= TITLE_LIMIT;
        candidates.truncate(TITLE_LIMIT);
        // The finder supplies a source path for ordinary projections, but
        // a null path alone doesn't prove the note is held or still visible.
        candidates.retain(|candidate| candidate.path.is_none());
        let truncated = full || candidates.len() > RECORD_LIMIT;
        let mut reads =
            stream::iter(candidates.into_iter().take(RECORD_LIMIT).map(|candidate| {
                get_record::<IgnoredAny, IgnoredAny>(brain, &token, candidate.id)
            }))
            .buffered(NODE_READS);
        let mut records = Vec::new();
        while let Some(node) = reads.next().await {
            match node {
                Ok(node) if node.held() => records.push(node.row),
                Ok(_) | Err(Error::RecordNotFound) => {}
                Err(error) => return Err(error),
            }
        }
        Ok(Json(RecordList { records, truncated }))
    })
    .await
    .map_err(|_| Error::Unavailable)?
}

async fn save(
    State(app): State<AppState>,
    Param(id): Param<String>,
    ApiQuery(_): ApiQuery<NoQuery>,
    Body(body): Body,
) -> Result<Json<RecordDetail>, Error> {
    let id = RecordId::parse(&id)?;
    let input: NoteWrite = write_body(&body, "bad Brain note body")?;
    if input.expect_revision <= 0 || input.body.contains('\0') {
        return Err(Error::BadRequest("bad Brain note body"));
    }
    let brain = configured(&app)?;
    // Use the same credential snapshot for the check and the write.
    let token = brain.token().await?;
    let current: Summary = get_record(brain, &token, id).await?;
    current.require_held()?;
    if current.props.page.is_some() {
        return Err(Error::BadRequest(
            "This note is an HTML page, so its text cannot be edited here.",
        ));
    }
    if current.revision != input.expect_revision {
        return Err(Error::NoteConflict);
    }
    // The preflight narrows the write to held notes. Brain still checks the
    // revision atomically and refuses writes to its projections.
    let saved: WireRecord = ask(brain, &token, id.url(brain), NODE_BYTES, Some(&input)).await?;
    saved.require_id(id)?;
    saved.require_held()?;
    Ok(Json(saved.into_detail(None)))
}

#[cfg(test)]
mod tests {
    use super::{Error, QUERY_MAX, WireProps, org_value, search_expression};

    #[test]
    fn brain_query_uses_a_recent_expression_only_for_blank_text() {
        let text = format!(" {} ", "🧠".repeat(QUERY_MAX - 2));
        assert_eq!(search_expression(&text).ok(), Some(text.as_str()));
        assert!(matches!(
            search_expression(&(text + "é")),
            Err(Error::BadRequest(_))
        ));
        assert_eq!(search_expression(" \t\n").ok(), Some("*"));
    }

    #[test]
    fn org_id_is_one_literal_identifier() {
        for bad in [
            "", "a b", "a\u{85}", "a\u{1f}", "a/b", "a\\b", "a?b", "a#b", "a%2fb",
        ] {
            assert!(
                matches!(org_value(bad), Err(Error::BadRequest(_))),
                "{bad:?}"
            );
        }
        assert_eq!(org_value("livré+2026").ok(), Some("livré+2026"));
    }

    #[test]
    fn a_projection_is_not_held_even_if_its_sources_are_empty() {
        for props in [r#"{"sources":null}"#, r#"{"sources":[]}"#] {
            assert!(
                serde_json::from_str::<WireProps>(props)
                    .unwrap()
                    .sources
                    .is_some()
            );
        }
        assert!(
            serde_json::from_str::<WireProps>(r#"{"aliases":["label"]}"#)
                .unwrap()
                .sources
                .is_none()
        );
    }
}
