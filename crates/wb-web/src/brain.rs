//! The browser's narrow interface to Brain. The upstream origin and
//! credential are server-side; only the fields needed by the views cross it.

use std::collections::{BTreeMap, BTreeSet};
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use axum::extract::State;
use axum::http::{Method, StatusCode, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch};
use axum::{Json, Router};
use futures_util::stream;
use serde::de::{DeserializeOwned, IgnoredAny};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::json;
use tokio::fs::File;
use tokio::io::AsyncReadExt;
use tokio::sync::watch;
use tokio::time::{Instant, sleep, sleep_until, timeout};
use uuid::Uuid;

use crate::AppState;
use crate::config::BrainConfig;
use crate::http::{ApiError, ApiQuery, Body, Param};

mod artifacts;
mod finished;
mod records;

const TASKS: &str = "v1/tasks";
const AGENDA: &str = "v1/agenda";
const DUE: &str = "v1/due";
const CHANGES: &str = "v1/changes";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const POLL_TIMEOUT: Duration = Duration::from_secs(60); // Brain waits at most 50 seconds.
const RETRY_INITIAL: Duration = Duration::from_secs(1);
const RETRY_MAX: Duration = Duration::from_secs(30);
const EMPTY_POLL_INTERVAL: Duration = Duration::from_millis(250);
const TOKEN_MAX: usize = 4 << 10;
const ERROR_MAX: usize = 64 << 10;
const RESPONSE_MAX: usize = 16 << 20;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/brain/tasks", get(list).post(create))
        .route("/brain/tasks/{id}", patch(update))
        .route("/brain/agenda", get(agenda))
        .route("/brain/due", get(due))
        .route("/brain/changes", get(changes))
        .merge(records::routes())
        .merge(finished::routes())
        .merge(artifacts::routes())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListQuery {
    state: Option<String>,
    tag: Option<String>,
    q: Option<String>,
    limit: Option<String>,
    offset: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AgendaQuery {
    from: Option<String>,
    days: Option<String>,
    tag: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DueQuery {
    limit: Option<String>,
    tz: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NoQuery {}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Create {
    title: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    body: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    tags: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    priority: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    due: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    scheduled: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Update {
    expect_revision: u64,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    title: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    body: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    add_tags: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    remove_tags: Option<Vec<String>>,
    // Brain distinguishes an omitted prop (leave as is) from `null` (clear).
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    state: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    priority: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    due: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    scheduled: Option<Option<String>>,
}

fn present<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

fn write_body<T: DeserializeOwned>(body: &[u8], message: &'static str) -> Result<T, Error> {
    // Serde also accepts structs as positional arrays; these routes accept named fields only.
    if body.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
        return Err(Error::BadRequest(message));
    }
    serde_json::from_slice(body).map_err(|_| Error::BadRequest(message))
}

#[derive(Deserialize, Serialize)]
struct Task {
    #[serde(deserialize_with = "task_id")]
    id: String,
    #[serde(deserialize_with = "task_number")]
    number: String,
    title: String,
    #[serde(default, deserialize_with = "empty_if_null")]
    body: String,
    props: TaskProps,
    tags: Vec<String>,
    revision: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    created_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    created_by_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    owner: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    owner_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    trust: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    date_list_ended: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    why: Option<String>,
}

fn task_id<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let id = String::deserialize(deserializer)?;
    Uuid::parse_str(&id).map_err(serde::de::Error::custom)?;
    Ok(id)
}

fn task_number<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Number {
        Text(String),
        Legacy(u64),
    }

    Ok(match Number::deserialize(deserializer)? {
        Number::Text(text) => text,
        Number::Legacy(number) => number.to_string(),
    })
}

fn empty_if_null<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    Ok(Option::<String>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Deserialize, Serialize)]
struct TaskProps {
    #[serde(serialize_with = "serialize_state")]
    state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    priority: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    due: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    scheduled: Option<String>,
}

fn serialize_state<S: serde::Serializer>(
    state: &Option<String>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(state.as_deref().unwrap_or("todo"))
}

#[derive(Deserialize, Serialize)]
struct TaskList {
    tasks: Vec<Task>,
}

#[derive(Deserialize, Serialize)]
struct Agenda {
    overdue: Vec<Task>,
    #[serde(deserialize_with = "by_date")]
    dated: BTreeMap<String, Vec<Task>>,
    next: Vec<Task>,
}

/// Brain lists the days as `[{date, tasks}]`; the browser looks them up by date. A task due and
/// scheduled on one day comes as two rows in a row, and the browser gets it once.
fn by_date<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<BTreeMap<String, Vec<Task>>, D::Error> {
    #[derive(Deserialize)]
    struct Day {
        date: String,
        tasks: Vec<Task>,
    }

    let mut days = Vec::<Day>::deserialize(deserializer)?;
    for day in &mut days {
        day.tasks.dedup_by(|row, kept| {
            let same = row.id == kept.id;
            if same {
                kept.why = Some("due+scheduled".to_owned());
            }
            same
        });
    }
    Ok(days.into_iter().map(|day| (day.date, day.tasks)).collect())
}

#[derive(Deserialize, Serialize)]
struct Due {
    counts: DueCounts,
    cards: Vec<DueCard>,
}

#[derive(Deserialize, Serialize)]
struct DueCounts {
    due: u64,
    new: u64,
    learning: u64,
    reviewed_today: u64,
    total: u64,
}

#[derive(Deserialize, Serialize)]
struct DueCard {
    id: String,
    front: Option<String>,
    back: Option<String>,
    decks: Vec<Deck>,
    state: String,
    due_at: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Deck {
    id: String,
    title: Option<String>,
}

pub(crate) enum Error {
    NotConfigured,
    Unavailable,
    /// It answered, in a form that this version does not read.
    Unreadable(StatusCode),
    BadRequest(&'static str),
    RecordNotFound,
    NoteConflict,
    FixedRefusal(StatusCode, &'static str),
    Refused(StatusCode, String),
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let unavailable = |code, error| {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "code": code, "error": error })),
            )
                .into_response()
        };
        match self {
            Self::NotConfigured => unavailable("brain_not_configured", "Brain is not configured"),
            Self::Unavailable | Self::Unreadable(_) => {
                unavailable("brain_unavailable", "Brain is unavailable")
            }
            Self::BadRequest(message) => {
                ApiError::new(StatusCode::BAD_REQUEST, message).into_response()
            }
            Self::RecordNotFound => {
                ApiError::new(StatusCode::NOT_FOUND, "Brain record not found").into_response()
            }
            Self::NoteConflict => (
                StatusCode::CONFLICT,
                Json(json!({
                    "code": "brain_note_conflict",
                    "error": "Brain note changed since it was opened",
                })),
            )
                .into_response(),
            Self::FixedRefusal(status, message) => ApiError::new(status, message).into_response(),
            Self::Refused(status, error) => {
                // The browser reads 401 as its own sign-in having ended, not as a refusal of the server's token.
                let status = if status == StatusCode::UNAUTHORIZED {
                    StatusCode::FORBIDDEN
                } else {
                    status
                };
                (status, Json(json!({ "error": error }))).into_response()
            }
        }
    }
}

pub struct Brain {
    client: Option<reqwest::Client>,
    base: reqwest::Url,
    token_file: PathBuf,
    acknowledge_token_file: Option<PathBuf>,
    /// Why the list of pages and builds could not be read, since it last could.
    artifacts_faults: Mutex<BTreeSet<String>>,
    signal: watch::Sender<Signal>,
}

#[derive(Clone, Copy)]
enum Signal {
    Unavailable,
    Ready,
    Changed,
}

impl Signal {
    fn event(self, initial: bool) -> Event {
        let data = match self {
            Self::Unavailable => "unavailable",
            Self::Ready => "ready",
            Self::Changed if initial => "ready",
            Self::Changed => "changed",
        };
        Event::default().event("tasks").data(data)
    }
}

impl Brain {
    pub fn new(config: &BrainConfig) -> Self {
        let builder = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .no_proxy();
        let builder = if config.url.scheme() == "http" {
            // Nothing can redirect this client to HTTPS; don't depend on system roots.
            builder.tls_certs_only([])
        } else {
            builder
        };
        Self {
            client: builder.build().ok(),
            base: config.url.clone(),
            token_file: config.token_file.clone(),
            acknowledge_token_file: config.acknowledge_token_file.clone(),
            artifacts_faults: Mutex::default(),
            signal: watch::channel(Signal::Unavailable).0,
        }
    }

    fn url(&self, path: &str) -> reqwest::Url {
        let mut url = self.base.clone();
        url.path_segments_mut()
            .expect("Brain base URL is HTTP(S)")
            .pop_if_empty()
            .extend(path.split('/'));
        url
    }

    fn filtered_url<const N: usize>(
        &self,
        path: &str,
        fields: [(&str, Option<&str>); N],
    ) -> reqwest::Url {
        let mut url = self.url(path);
        let mut pairs = fields
            .into_iter()
            .filter_map(|(key, value)| Some((key, value?)))
            .peekable();
        if pairs.peek().is_some() {
            url.query_pairs_mut().extend_pairs(pairs);
        }
        url
    }

    fn request(&self, method: Method, url: reqwest::Url) -> Result<reqwest::RequestBuilder, Error> {
        let client = self.client.as_ref().ok_or(Error::Unavailable)?;
        Ok(client
            .request(method, url)
            .header(header::ACCEPT, "application/json"))
    }

    /// The title of a record, `None` when there is no such record to see.
    pub(crate) async fn title(&self, reference: &str) -> Result<Option<String>, Error> {
        match records::title(self, reference).await {
            Err(Error::RecordNotFound) => Ok(None),
            title => title,
        }
    }

    /// The task that `name` stands for, `None` when there is no such task to see.
    pub(crate) async fn task(&self, name: &str) -> Result<Option<records::Task>, Error> {
        match records::task(self, name).await {
            Err(Error::RecordNotFound) => Ok(None),
            task => task.map(Some),
        }
    }

    async fn token(&self) -> Result<String, Error> {
        Self::read_token(&self.token_file).await
    }

    async fn read_token(token_file: &Path) -> Result<String, Error> {
        let read = async {
            let file = File::open(token_file).await?;
            let mut token = String::new();
            file.take((TOKEN_MAX + 1) as u64)
                .read_to_string(&mut token)
                .await?;
            Ok::<_, std::io::Error>(token)
        };
        let token = timeout(CONNECT_TIMEOUT, read)
            .await
            .map_err(|_| Error::Unavailable)?
            .map_err(|_| Error::Unavailable)?;
        let trimmed = token.trim();
        if token.len() > TOKEN_MAX
            || trimmed.is_empty()
            || !trimmed.bytes().all(|b| b.is_ascii_graphic())
        {
            return Err(Error::Unavailable);
        }
        Ok(token)
    }

    async fn send<T: DeserializeOwned>(
        &self,
        request: reqwest::RequestBuilder,
    ) -> Result<(StatusCode, T), Error> {
        self.send_as(&self.token_file, request).await
    }

    async fn send_as<T: DeserializeOwned>(
        &self,
        token_file: &Path,
        request: reqwest::RequestBuilder,
    ) -> Result<(StatusCode, T), Error> {
        let token = Self::read_token(token_file).await?;
        let token = token.trim();
        // reqwest marks this header sensitive. Neither its errors nor headers escape.
        let response = request
            .bearer_auth(token)
            .send()
            .await
            .map_err(|_| Error::Unavailable)?;
        let status = response.status();
        let max = if status.is_success() {
            RESPONSE_MAX
        } else if status.is_client_error() || status.is_server_error() {
            ERROR_MAX
        } else {
            // In particular do not forward or follow redirects.
            return Err(Error::Unreadable(status));
        };
        let bytes = response_bytes(response, max).await?;
        if status.is_success() {
            let value = serde_json::from_slice(&bytes).map_err(|_| Error::Unreadable(status))?;
            return Ok((status, value));
        }
        #[derive(Deserialize)]
        struct Refusal {
            error: String,
        }
        let Refusal { error } =
            serde_json::from_slice(&bytes).map_err(|_| Error::Unreadable(status))?;
        let error = if error.contains(token) {
            let marker = if "[redacted]".contains(token) {
                "…"
            } else {
                "[redacted]"
            };
            error.replace(token, marker)
        } else {
            error
        };
        Err(Error::Refused(status, error))
    }

    async fn reply<T: DeserializeOwned>(&self, request: reqwest::RequestBuilder) -> Reply<T> {
        let (status, value) = self.send(request).await?;
        Ok((status, Json(value)))
    }

    async fn poll(&self, cursor: Option<&str>) -> Result<FeedPage, Error> {
        let mut url = self.url(CHANGES);
        let page = match cursor {
            None => {
                // Brain documents that after=now can return just the cursor.
                url.query_pairs_mut().append_pair("after", "now");
                let (_, start): (_, FeedStart) = self.send(self.request(Method::GET, url)?).await?;
                FeedPage {
                    cursor: start.cursor,
                    changes: Vec::new(),
                }
            }
            Some(cursor) => {
                url.query_pairs_mut().extend_pairs([
                    ("after", cursor),
                    ("kind", "task"),
                    ("wait", "50"),
                ]);
                let (_, page) = self
                    .send(self.request(Method::GET, url)?.timeout(POLL_TIMEOUT))
                    .await?;
                page
            }
        };
        if page.cursor.is_empty() {
            return Err(Error::Unavailable);
        }
        Ok(page)
    }

    async fn follow(&self) {
        let mut cursor = None;
        let mut ready = false;
        let mut backoff = RETRY_INITIAL;
        loop {
            let started = Instant::now();
            match self.poll(cursor.as_deref()).await {
                Ok(page) => {
                    let did_poll = cursor.is_some();
                    cursor = Some(page.cursor);
                    backoff = RETRY_INITIAL;
                    if !ready {
                        ready = true;
                        self.signal.send_replace(Signal::Ready);
                    } else if !page.changes.is_empty() {
                        self.signal.send_replace(Signal::Changed);
                    }
                    if did_poll && page.changes.is_empty() {
                        // An empty reply from a real long poll is already past this
                        // floor. An immediate empty reply must not spin the daemon.
                        sleep_until(started + EMPTY_POLL_INTERVAL).await;
                    }
                }
                Err(_) => {
                    if ready {
                        ready = false;
                        self.signal.send_replace(Signal::Unavailable);
                    }
                    sleep(backoff).await;
                    backoff = (backoff * 2).min(RETRY_MAX);
                }
            }
        }
    }
}

async fn response_bytes(mut response: reqwest::Response, max: usize) -> Result<Vec<u8>, Error> {
    if response.content_length().is_some_and(|n| n > max as u64) {
        return Err(Error::Unavailable);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| Error::Unavailable)? {
        if chunk.len() > max - bytes.len() {
            return Err(Error::Unavailable);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

#[derive(Deserialize)]
struct FeedStart {
    cursor: String,
}

#[derive(Deserialize)]
struct FeedPage {
    cursor: String,
    // Only whether this page contains an entry matters; decode no node data.
    changes: Vec<IgnoredAny>,
}

pub async fn follow(app: AppState) {
    if let Some(brain) = &app.brain {
        tokio::select! {
            _ = app.stopped() => {}
            _ = brain.follow() => {}
        }
    }
}

type Reply<T> = Result<(StatusCode, Json<T>), Error>;

fn configured(app: &AppState) -> Result<&Brain, Error> {
    app.brain.as_ref().ok_or(Error::NotConfigured)
}

async fn list(
    State(app): State<AppState>,
    ApiQuery(query): ApiQuery<ListQuery>,
) -> Reply<TaskList> {
    let brain = configured(&app)?;
    let url = brain.filtered_url(
        TASKS,
        [
            ("state", query.state.as_deref()),
            ("tag", query.tag.as_deref()),
            ("q", query.q.as_deref()),
            ("limit", query.limit.as_deref()),
            ("offset", query.offset.as_deref()),
        ],
    );
    brain.reply(brain.request(Method::GET, url)?).await
}

async fn create(
    State(app): State<AppState>,
    ApiQuery(_): ApiQuery<NoQuery>,
    Body(body): Body,
) -> Reply<Task> {
    let brain = configured(&app)?;
    let input: Create = write_body(&body, "bad task body")?;
    brain
        .reply(brain.request(Method::POST, brain.url(TASKS))?.json(&input))
        .await
}

async fn update(
    State(app): State<AppState>,
    Param(id): Param<String>,
    ApiQuery(_): ApiQuery<NoQuery>,
    Body(body): Body,
) -> Reply<Task> {
    let brain = configured(&app)?;
    let id = Uuid::parse_str(&id).map_err(|_| Error::BadRequest("bad task id"))?;
    let input: Update = write_body(&body, "bad task body")?;
    let mut url = brain.url(TASKS);
    url.path_segments_mut()
        .expect("Brain base URL is HTTP(S)")
        .push(id.hyphenated().encode_lower(&mut Uuid::encode_buffer()));
    brain
        .reply(brain.request(Method::PATCH, url)?.json(&input))
        .await
}

async fn agenda(
    State(app): State<AppState>,
    ApiQuery(query): ApiQuery<AgendaQuery>,
) -> Reply<Agenda> {
    let brain = configured(&app)?;
    let url = brain.filtered_url(
        AGENDA,
        [
            ("from", query.from.as_deref()),
            ("days", query.days.as_deref()),
            ("tag", query.tag.as_deref()),
        ],
    );
    brain.reply(brain.request(Method::GET, url)?).await
}

async fn due(State(app): State<AppState>, ApiQuery(query): ApiQuery<DueQuery>) -> Reply<Due> {
    let brain = configured(&app)?;
    let url = brain.filtered_url(
        DUE,
        [
            ("limit", query.limit.as_deref()),
            ("tz", query.tz.as_deref()),
        ],
    );
    brain.reply(brain.request(Method::GET, url)?).await
}

async fn changes(
    State(app): State<AppState>,
    ApiQuery(_): ApiQuery<NoQuery>,
) -> Result<impl IntoResponse, Error> {
    let updates = configured(&app)?.signal.subscribe();
    let events = stream::unfold(
        (app, updates, true),
        |(app, mut updates, initial)| async move {
            let event = tokio::select! {
                biased;
                _ = app.stopped() => return None,
                event = async {
                    if !initial {
                        updates.changed().await.ok()?;
                    }
                    Some(updates.borrow_and_update().event(initial))
                } => event?,
            };
            Some((Ok::<_, Infallible>(event), (app, updates, false)))
        },
    );
    Ok(Sse::new(events).keep_alive(KeepAlive::default()))
}
