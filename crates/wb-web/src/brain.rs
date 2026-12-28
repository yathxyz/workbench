//! The one client of second-brain (its `API.md` is the contract), and what the page may ask
//! of it. The address and the keys stay here. The page speaks the same API through these routes;
//! what a key may see and change is the service's own rule.

use std::collections::{BTreeMap, BTreeSet};
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use axum::extract::{RawQuery, State};
use axum::http::{Method, StatusCode, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::stream;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::fs::File;
use tokio::io::AsyncReadExt;
use tokio::sync::{broadcast, watch};
use tokio::time::{sleep, timeout};

use crate::AppState;
use crate::config::BrainConfig;
use crate::http::{ApiError, Body, Param};
use crate::observed::TaskIs;
use crate::util::{now_ms, rfc3339};

mod cards;
mod finished;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const WAIT: &str = "50"; // seconds
const POLL_TIMEOUT: Duration = Duration::from_secs(60);
/// Between two questions when the first brought nothing, should the service not hold them.
const EMPTY_POLL_INTERVAL: Duration = Duration::from_millis(250);
const RETRY_INITIAL: Duration = Duration::from_secs(1);
const RETRY_MAX: Duration = Duration::from_secs(30);
const TOKEN_MAX: usize = 4 << 10;
const RESPONSE_MAX: usize = 32 << 20;
/// Changes that a page may be behind before it is told to read all anew.
const BEHIND: usize = 64;
/// The document that says up to when the owner has seen what changed.
const MARK: &str = "seen-until";

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/brain/find", get(find))
        .route("/brain/show/{*ref}", get(show))
        .route("/brain/save", post(save))
        .route("/brain/seen", get(mark).post(seen))
        .route("/brain/changes", get(changes))
        .merge(finished::routes())
        .merge(cards::routes())
}

pub(crate) enum Error {
    NotConfigured,
    /// The address of the flashcards is not set.
    NoCards,
    Unavailable,
    BadRequest(&'static str),
    /// In the service's words, empty when something else answered.
    NotFound(String),
    /// The service's refusal: a sentence, and what helps.
    Refused(StatusCode, String, Option<Value>),
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let coded = |status: StatusCode, code, error: &str| {
            (status, Json(json!({ "code": code, "error": error }))).into_response()
        };
        let away = StatusCode::SERVICE_UNAVAILABLE;
        match self {
            Self::NotConfigured => coded(
                away,
                "brain_not_configured",
                "second-brain is not configured",
            ),
            Self::NoCards => coded(
                away,
                "cards_not_configured",
                "Workbench has no address for flashcards (services.workbench.brain.cardsUrl)",
            ),
            Self::Unavailable => coded(away, "brain_unavailable", "second-brain is unavailable"),
            Self::BadRequest(message) => {
                ApiError::new(StatusCode::BAD_REQUEST, message).into_response()
            }
            Self::NotFound(_) => {
                ApiError::new(StatusCode::NOT_FOUND, "second-brain record not found")
                    .into_response()
            }
            Self::Refused(status, error, more) => {
                // The browser reads 401 as its own sign-in having ended, not as a refusal of the server's key.
                let status = if status == StatusCode::UNAUTHORIZED {
                    StatusCode::FORBIDDEN
                } else {
                    status
                };
                (status, Json(json!({ "error": error, "more": more }))).into_response()
            }
        }
    }
}

/// What the pages hear of changes.
#[derive(Clone, Serialize)]
struct Changed {
    ids: Vec<String>,
    tags: Vec<String>,
}

pub struct Brain {
    client: Option<reqwest::Client>,
    base: reqwest::Url,
    cards: Option<reqwest::Url>,
    token_file: PathBuf,
    acknowledge_token_file: Option<PathBuf>,
    up: watch::Sender<bool>,
    changed: broadcast::Sender<Changed>,
    /// The requests that fail at present, and each way they did since they were last answered.
    failing: Mutex<BTreeMap<String, BTreeSet<u16>>>,
}

/// A row of the service, with what this server itself reads of it.
#[derive(Deserialize)]
struct Row {
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    gone: bool,
    made_at: Option<String>,
    base: Option<i64>,
    #[serde(default)]
    body: Value,
}

#[derive(Deserialize)]
struct Found {
    found: Vec<Row>,
}

#[derive(Deserialize)]
struct Page {
    upto: i64,
    changes: Vec<Row>,
}

/// How a task stands.
pub(crate) struct Task {
    pub id: String,
    pub is: TaskIs,
}

type Query<'a> = &'a [(&'a str, &'a str)];

fn address(base: &reqwest::Url, path: &[&str], query: Query) -> reqwest::Url {
    let mut url = base.clone();
    url.path_segments_mut()
        .expect("second-brain base URL is HTTP(S)")
        .pop_if_empty()
        .push("v1")
        .extend(path);
    if !query.is_empty() {
        url.query_pairs_mut().extend_pairs(query);
    }
    url
}

impl Brain {
    pub fn new(config: &BrainConfig) -> Self {
        let builder = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .no_proxy();
        let mut addresses = [Some(&config.url), config.cards_url.as_ref()]
            .into_iter()
            .flatten();
        let builder = if addresses.all(|url| url.scheme() == "http") {
            // Nothing can redirect this client to HTTPS; don't depend on system roots.
            builder.tls_certs_only([])
        } else {
            builder
        };
        Self {
            client: (builder.build())
                .inspect_err(|_| tracing::error!("cannot make requests to second-brain"))
                .ok(),
            base: config.url.clone(),
            cards: config.cards_url.clone(),
            token_file: config.token_file.clone(),
            acknowledge_token_file: config.acknowledge_token_file.clone(),
            up: watch::channel(false).0,
            changed: broadcast::channel(BEHIND).0,
            failing: Mutex::default(),
        }
    }

    fn url(&self, path: &[&str], query: Query) -> reqwest::Url {
        address(&self.base, path, query)
    }

    fn request(&self, method: Method, url: reqwest::Url) -> Result<reqwest::RequestBuilder, Error> {
        let client = self.client.as_ref().ok_or(Error::Unavailable)?;
        Ok(client
            .request(method, url)
            .header(header::ACCEPT, "application/json"))
    }

    async fn get<T: DeserializeOwned>(&self, path: &[&str], query: Query<'_>) -> Result<T, Error> {
        let request = self.request(Method::GET, self.url(path, query))?;
        self.send(&self.token_file, request).await
    }

    async fn show(&self, reference: &str) -> Result<Row, Error> {
        if reference.is_empty() {
            return Err(Error::NotFound(String::new()));
        }
        self.get(&["show", reference], &[("cut", "1")]).await
    }

    /// The title of a record, `None` when there is no such record to see.
    pub(crate) async fn title(&self, reference: &str) -> Result<Option<String>, Error> {
        match self.show(reference).await {
            Ok(row) => Ok(Some(row.title)),
            Err(Error::NotFound(_)) => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// The task with the id `name`, which may be a short one or the time it was made at;
    /// `None` when there is no such task to see.
    pub(crate) async fn task(&self, name: &str) -> Result<Option<Task>, Error> {
        if !(name.bytes()).all(|b| b.is_ascii_alphanumeric() || b == b'-') {
            return Ok(None);
        }
        let made = name.len() == 15 && name.as_bytes()[8] == b'-';
        let name = if made {
            format!("task:{name}")
        } else {
            name.to_owned()
        };
        let row = match self.show(&name).await {
            Ok(row) if row.tags.iter().any(|t| t == "issue") => row,
            Ok(_) | Err(Error::NotFound(_)) => return Ok(None),
            Err(e) => return Err(e),
        };
        let is = if row.gone || row.body["state"] == "cancelled" {
            TaskIs::Dropped
        } else if row.body["resolved"].is_null() {
            TaskIs::Open
        } else {
            TaskIs::Done
        };
        Ok(Some(Task { id: row.id, is }))
    }

    /// The key that says for the owner what they have read or answered.
    fn acknowledger(&self) -> Result<&Path, Error> {
        self.acknowledge_token_file.as_deref().ok_or_else(|| {
            conflict(
                "brain.acknowledgeTokenFile is not set in web.json, so Workbench cannot tell second-brain what you have read or answered",
            )
        })
    }

    /// Sets fields of the owner's on top of what the owner was shown.
    async fn set(&self, reference: &str, base: i64, set: Value) -> Result<Value, Error> {
        let key = self.acknowledger()?;
        let request = self.request(Method::POST, self.url(&["save"], &[]))?;
        let save = json!({"ref": reference, "base": base, "set": set});
        self.send(key, request.json(&save)).await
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
        Ok(trimmed.to_owned())
    }

    /// Says once in the journal that a request fails, and once that it is answered again: what kind
    /// it is and the status, never what it asked for.
    fn note(&self, request: String, status: Option<StatusCode>, fails: bool) {
        let mut failing = (self.failing.lock()).unwrap_or_else(PoisonError::into_inner);
        if !fails {
            if failing.remove(&request).is_some() {
                tracing::info!(request, "second-brain answers again");
            }
            return;
        }
        let status = status.map_or(0, |s| s.as_u16());
        if (failing.entry(request.clone()).or_default()).insert(status) {
            tracing::warn!(request, status, "second-brain does not answer as it should");
        }
    }

    async fn send<T: DeserializeOwned>(
        &self,
        token_file: &Path,
        request: reqwest::RequestBuilder,
    ) -> Result<T, Error> {
        let (client, request) = request.build_split();
        let request = request.map_err(|_| Error::Unavailable)?;
        let mut name = kind(&request);
        if self.acknowledge_token_file.as_deref() == Some(token_file) {
            name.push_str(" with the owner's key");
        }
        let mut status = None;
        let request = reqwest::RequestBuilder::from_parts(client, request);
        let answer = self.answer(token_file, request, &mut status).await;
        let refused = [StatusCode::UNAUTHORIZED, StatusCode::FORBIDDEN];
        let fails = match &answer {
            Err(Error::Unavailable) => true,
            Err(Error::Refused(status, ..)) => refused.contains(status),
            _ => false,
        };
        self.note(name, status, fails);
        answer
    }

    async fn answer<T: DeserializeOwned>(
        &self,
        token_file: &Path,
        request: reqwest::RequestBuilder,
        got: &mut Option<StatusCode>,
    ) -> Result<T, Error> {
        #[derive(Deserialize)]
        struct Refusal {
            error: String,
            more: Option<Value>,
        }
        let token = Self::read_token(token_file).await?;
        // reqwest marks this header sensitive. Neither its errors nor headers escape.
        let response = request
            .bearer_auth(&token)
            .send()
            .await
            .map_err(|_| Error::Unavailable)?;
        let status = response.status();
        *got = Some(status);
        if !status.is_success() && !status.is_client_error() {
            // In particular do not forward or follow redirects.
            return Err(Error::Unavailable);
        }
        let bytes = response_bytes(response).await?;
        if status.is_success() {
            return serde_json::from_slice(&bytes).map_err(|_| Error::Unavailable);
        }
        let said: Refusal = match serde_json::from_slice(&bytes) {
            Ok(said) => said,
            Err(_) if status == StatusCode::NOT_FOUND => {
                return Err(Error::NotFound(String::new()));
            }
            Err(_) => return Err(Error::Unavailable),
        };
        if json!([said.error, said.more]).to_string().contains(&token) {
            return Err(Error::Refused(
                status,
                "second-brain refused this".into(),
                None,
            ));
        }
        if status == StatusCode::NOT_FOUND {
            return Err(Error::NotFound(said.error));
        }
        Err(Error::Refused(status, said.error, said.more))
    }

    async fn poll(&self, since: Option<i64>) -> Result<Page, Error> {
        let from = since.map(|n| n.to_string());
        let query: Query = match &from {
            None => &[("since", "now")],
            Some(from) => &[("since", from), ("wait", WAIT)],
        };
        let request = self.request(Method::GET, self.url(&["changes"], query))?;
        self.send(&self.token_file, request.timeout(POLL_TIMEOUT))
            .await
    }

    async fn follow(&self) {
        let mut since = None;
        let mut backoff = RETRY_INITIAL;
        loop {
            match self.poll(since).await {
                Ok(page) => {
                    backoff = RETRY_INITIAL;
                    since = Some(page.upto);
                    let mut changed = Changed {
                        ids: Vec::new(),
                        tags: Vec::new(),
                    };
                    for row in page.changes {
                        changed.ids.push(row.id);
                        changed.tags.extend(row.tags);
                    }
                    changed.tags.sort_unstable();
                    changed.tags.dedup();
                    let back = self.up.send_if_modified(|up| !std::mem::replace(up, true));
                    if changed.ids.is_empty() {
                        sleep(EMPTY_POLL_INTERVAL).await;
                    } else if !back {
                        let _ = self.changed.send(changed);
                    }
                }
                Err(_) => {
                    self.up.send_if_modified(std::mem::take);
                    sleep(backoff).await;
                    backoff = (backoff * 2).min(RETRY_MAX);
                }
            }
        }
    }
}

/// `GET find`: the route alone, for what follows it may name a record.
fn kind(request: &reqwest::Request) -> String {
    let path = request.url().path();
    let route = path.rsplit_once("/v1/").map_or("", |(_, route)| route);
    let route = route.split('/').next().unwrap_or_default();
    format!("{} {route}", request.method())
}

fn conflict(message: impl Into<String>) -> Error {
    Error::Refused(StatusCode::CONFLICT, message.into(), None)
}

async fn response_bytes(mut response: reqwest::Response) -> Result<Vec<u8>, Error> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| Error::Unavailable)? {
        if chunk.len() > RESPONSE_MAX - bytes.len() {
            return Err(Error::Unavailable);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub async fn follow(app: AppState) {
    if let Some(brain) = &app.brain {
        tokio::select! {
            _ = app.stopped() => {}
            _ = brain.follow() => {}
        }
    }
}

fn configured(app: &AppState) -> Result<&Brain, Error> {
    app.brain.as_ref().ok_or(Error::NotConfigured)
}

/// Named fields only: serde would read a struct from a list too.
fn fields<T: DeserializeOwned>(body: &[u8]) -> Result<T, Error> {
    let object = body.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'{');
    let read = object.then(|| serde_json::from_slice(body).ok());
    read.flatten().ok_or(Error::BadRequest("bad body"))
}

async fn find(
    State(app): State<AppState>,
    RawQuery(query): RawQuery,
) -> Result<Json<Value>, Error> {
    pass(&app, &["find"], query).await
}

async fn show(
    State(app): State<AppState>,
    Param(reference): Param<String>,
    RawQuery(query): RawQuery,
) -> Result<Json<Value>, Error> {
    pass(&app, &["show", &reference], query).await
}

async fn pass(app: &AppState, path: &[&str], query: Option<String>) -> Result<Json<Value>, Error> {
    let brain = configured(app)?;
    let mut url = brain.url(path, &[]);
    url.set_query(query.as_deref());
    let request = brain.request(Method::GET, url)?;
    brain.send(&brain.token_file, request).await.map(Json)
}

async fn save(State(app): State<AppState>, Body(body): Body) -> Result<Json<Value>, Error> {
    let brain = configured(&app)?;
    let save: serde_json::Map<String, Value> = fields(&body)?;
    let request = brain.request(Method::POST, brain.url(&["save"], &[]))?;
    (brain.send(&brain.token_file, request.json(&save)).await).map(Json)
}

/// Up to when the owner has seen what changed, and the names of the keys here: what one of them
/// changed last, the owner did in this page.
async fn mark(State(app): State<AppState>) -> Result<Json<Value>, Error> {
    #[derive(Deserialize)]
    struct Who {
        key: Named,
    }
    #[derive(Deserialize)]
    struct Named {
        name: String,
    }
    let brain = configured(&app)?;
    let mut by = Vec::new();
    for key in [brain.acknowledger()?, &brain.token_file] {
        let request = brain.request(Method::GET, brain.url(&["whoami"], &[]))?;
        by.push(brain.send::<Who>(key, request).await?.key.name);
    }
    let mark = match brain.show(MARK).await {
        Ok(row) => Some(row),
        Err(Error::NotFound(_)) => None,
        Err(e) => return Err(e),
    };
    let (id, base) = mark.as_ref().map(|m| (&m.id, m.base)).unzip();
    let until = mark.as_ref().map(|m| &m.body["seen"]);
    Ok(Json(
        json!({"by": by, "id": id, "until": until, "base": base}),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Seen {
    r#ref: String,
    base: i64,
    /// Up to then, when it is the mark that moves on.
    until: Option<String>,
    /// What became of the question that it asked.
    answered: Option<Answered>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Answered {
    question: String,
    answer: Answer,
}

#[derive(Deserialize, Serialize)]
enum Answer {
    #[serde(rename = "answered")]
    Answered,
    #[serde(rename = "not needed")]
    NotNeeded,
}

fn now() -> String {
    rfc3339(now_ms())
}

/// The owner has seen a record as it stood at `base`, or dealt with its question.
async fn seen(State(app): State<AppState>, Body(body): Body) -> Result<Json<Value>, Error> {
    let brain = configured(&app)?;
    let Seen {
        r#ref,
        base,
        until,
        answered,
    } = fields(&body)?;
    let mut set = json!({"seen": until.unwrap_or_else(now)});
    if let Some(Answered { question, answer }) = answered {
        set["answered"] = json!({"at": now(), "question": question, "answer": answer});
    }
    brain.set(&r#ref, base, set).await.map(Json)
}

/// `up` when the service answers (and when a page is to read all anew), `down`, and what changed.
async fn changes(State(app): State<AppState>) -> Result<impl IntoResponse, Error> {
    let brain = configured(&app)?;
    let mut up = brain.up.subscribe();
    up.mark_changed();
    let changed = brain.changed.subscribe();
    let events = stream::unfold(
        (app, up, changed),
        |(app, mut up, mut changed)| async move {
            let stand = |up: bool| {
                Event::default()
                    .event("brain")
                    .data(if up { "up" } else { "down" })
            };
            let event = tokio::select! {
                biased;
                _ = app.stopped() => return None,
                turned = up.changed() => {
                    turned.ok()?;
                    stand(*up.borrow_and_update())
                }
                change = changed.recv() => match change {
                    Err(broadcast::error::RecvError::Closed) => return None,
                    Ok(change) if *up.borrow() => Event::default().event("changed").json_data(change).ok()?,
                    // It missed some, or these came before the service went: at `up` it reads all anew.
                    _ => stand(*up.borrow()),
                }
            };
            Some((Ok::<_, Infallible>(event), (app, up, changed)))
        },
    );
    Ok(Sse::new(events).keep_alive(KeepAlive::default()))
}
