//! The agents API (design §3.8.1, §3.8.2): a separate `/v1` listener for static
//! mesh clients and, optionally, callers with a provider-issued access token.
//!
//! The gate wraps every route and fallback, so a request without a valid token gets
//! 401 before it can learn whether a path exists.

mod listener;
mod mcp;
mod observed;
mod oidc;
pub(crate) mod sessions;
mod stream;
mod usage;

use std::collections::BTreeSet;
use std::net::IpAddr;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use anyhow::{Context, Result};
use axum::Router;
use axum::extract::{ConnectInfo, DefaultBodyLimit, FromRequestParts, Request, State};
use axum::http::header::{self, HeaderMap, HeaderValue};
use axum::http::request::Parts;
use axum::http::{Method, StatusCode};
use axum::middleware::{Next, from_fn_with_state};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio::sync::{Semaphore, broadcast};
use tokio::task::{JoinHandle, spawn_blocking};
use tokio::time::{Instant, MissedTickBehavior, interval_at};

use crate::AppState;
use crate::http::{ApiError, not_found};
use crate::observed::{
    Change, OBS_PUSH_EVERY, OBS_SAVE_EVERY, OBS_SWEEP, Observed, ObservedSession, Registry, TaskIs,
};
use crate::routes::method_not_allowed;
use crate::util::now_ms;
use listener::{Capped, Peer};
pub(crate) use oidc::Oidc;

/// The largest request body, an event included.
pub const API_BODY_MAX: usize = 1 << 20;

/// What a token may do.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    /// Send session events and usage readings.
    Events,
    /// Read sessions, events, and hub info.
    Read,
    /// Start, prompt, read prompt receipts, answer and end sessions.
    Control,
}

/// A client of the API. Deliberately not `Debug`: it holds the token.
pub struct Client {
    pub name: String,
    pub token: Box<[u8]>,
    pub scopes: BTreeSet<Scope>,
    /// The host its events are filed under.
    pub host: Option<String>,
    /// The only peer address the token is accepted from, in canonical form.
    pub address: Option<IpAddr>,
}

/// Shared across tokens issued to the same configured OAuth client.
struct OidcIdentity {
    name: String,
    scopes: BTreeSet<Scope>,
}

#[derive(Clone)]
enum Caller {
    Static(Arc<Client>),
    Oidc(Arc<OidcIdentity>),
}

enum AuthError {
    Refused(&'static str),
    Unavailable(&'static str),
}

fn bearer(headers: &HeaderMap) -> Option<&[u8]> {
    let mut values = headers.get_all(header::AUTHORIZATION).iter();
    let (Some(value), None) = (values.next(), values.next()) else {
        return None;
    };
    value.as_bytes().strip_prefix(b"Bearer ")
}

/// Compact signed JWT syntax only. Claims and signature are the provider's job.
fn jwt(token: &[u8]) -> Option<&str> {
    let token = str::from_utf8(token).ok()?;
    let mut segments = token.split('.');
    for _ in 0..3 {
        let segment = segments.next()?;
        if segment.is_empty()
            || !segment
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        {
            return None;
        }
    }
    segments.next().is_none().then_some(token)
}

/// The clients a request is checked against.
pub struct Gate {
    pub clients: Vec<Arc<Client>>,
}

impl Gate {
    /// The client whose token the request carries, if it comes from an address that
    /// client may use. `X-Forwarded-For` is never read.
    pub fn client(&self, peer: IpAddr, headers: &HeaderMap) -> Option<&Arc<Client>> {
        let token = bearer(headers)?;
        // Every client is compared, in constant time for equal lengths; the length is
        // not secret.
        let mut found = None;
        for client in &self.clients {
            if bool::from(token.ct_eq(&client.token)) {
                found = Some(client);
            }
        }
        found.filter(|c| c.address.is_none_or(|a| a == peer.to_canonical()))
    }
}

/// What the API's handlers share.
pub struct Api {
    pub app: AppState,
    gate: Gate,
    oidc: Option<Oidc>,
    /// The observed sessions (§3.8.3).
    pub registry: Registry,
    /// Every change of the registry, for the event streams.
    pub changes: broadcast::Sender<Change>,
    /// What is used of each provider's subscription.
    usage: usage::Usage,
    /// How many workers' folders are looked up at once. A call that finds none free is
    /// not counted; the next one says the same.
    lookups: Arc<Semaphore>,
    /// Held during a look at this host.
    looking: Mutex<()>,
}

pub type ApiState = Arc<Api>;

/// Serves the API on `listener` until `app` stops. The registry (`app.observed`) is
/// saved when the stop begins, and again once the last request has ended, which is
/// where the task ends.
pub(crate) fn start(
    app: AppState,
    gate: Gate,
    oidc: Option<Oidc>,
    listener: TcpListener,
) -> Result<JoinHandle<()>> {
    let Observed { registry, changes } = app
        .observed
        .clone()
        .context("the api needs the observed registry")?;
    let api = Arc::new(Api {
        app,
        gate,
        oidc,
        registry,
        changes,
        usage: usage::Usage::default(),
        lookups: Arc::new(Semaphore::new(4)),
        looking: Mutex::new(()),
    });
    // Before the first answer, which would else say how things stood before the stop.
    look_at_host(&api);
    tracing::info!("api listening on {}", listener.local_addr()?);
    let service = router(api.clone()).into_make_service_with_connect_info::<Peer>();
    let listener = Capped::new(listener);
    Ok(tokio::spawn(async move {
        let ticker = tokio::spawn(tick(api.clone()));
        tokio::spawn(tasks(api.clone()));
        let stopping = api.clone();
        let served = axum::serve(listener, service)
            .with_graceful_shutdown(async move { stopping.app.stopped().await })
            .await;
        if let Err(e) = served {
            tracing::error!(error = %e, "api server failed");
        }
        let _ = ticker.await;
        save(&api.registry).await;
    }))
}

/// Publishes the registry's changes, ends the sessions that are over, and saves it,
/// each at its own pace, until the web stops; then saves it once more.
async fn tick(api: ApiState) {
    // `start` has just looked, so the first turn of each comes after its period.
    let every = |period| {
        let mut ticks = interval_at(Instant::now() + period, period);
        ticks.set_missed_tick_behavior(MissedTickBehavior::Delay);
        ticks
    };
    let (mut push, mut sweep, mut saving) = (
        every(OBS_PUSH_EVERY),
        every(OBS_SWEEP),
        every(OBS_SAVE_EVERY),
    );
    loop {
        tokio::select! {
            () = api.app.stopped() => return save(&api.registry).await,
            _ = push.tick() => {
                for change in api.registry.drain() {
                    // No stream is listening: nothing to tell.
                    let _ = api.changes.send(change);
                }
            }
            _ = sweep.tick() => {
                look(&api).await;
                end_over(&api).await;
            }
            _ = saving.tick() => save(&api.registry).await,
        }
    }
}

/// Asks second-brain how the tasks stand that sessions wait for, until the web stops.
async fn tasks(api: ApiState) {
    let Some(brain) = &api.app.brain else { return };
    let mut ticks = interval_at(Instant::now(), TASKS_EVERY);
    ticks.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            () = api.app.stopped() => return,
            _ = ticks.tick() => {}
        }
        for id in api.registry.tasks() {
            let is = match brain.task(&id).await {
                Ok(task) => task.map_or(TaskIs::Dropped, |t| t.is),
                // It is asked again.
                Err(_) => continue,
            };
            api.registry.task(&id, is, now_ms());
        }
    }
}

fn look_at_host(api: &Api) {
    let asked = now_ms();
    // One at a time, for an older look must not replace a newer one.
    let _one = api.looking.lock().unwrap_or_else(PoisonError::into_inner);
    if api.registry.seen_at() > asked {
        return;
    }
    let jobs = api.app.cfg.jobs_dir.as_deref();
    let own = |s: &ObservedSession| api.app.trees.own(s);
    api.registry.look(jobs, own, now_ms());
}

/// Looks at what this host shows of its sessions, off the runtime's threads.
async fn look(api: &ApiState) {
    let api = api.clone();
    if let Err(e) = spawn_blocking(move || look_at_host(&api)).await {
        tracing::warn!(error = %e, "sessions not looked at");
    }
}

/// Ends the sessions that are over; that reads files too.
async fn end_over(api: &ApiState) {
    let api = api.clone();
    let sweep = move || {
        let now = now_ms();
        let sweep = || api.registry.sweep(now);
        api.app.steer.after(&api.registry, now, sweep);
    };
    if let Err(e) = spawn_blocking(sweep).await {
        tracing::warn!(error = %e, "sessions not swept");
    }
}

/// Saves the registry off the runtime's threads; a failure is logged and the next
/// save tries again.
async fn save(registry: &Registry) {
    let registry = registry.clone();
    match spawn_blocking(move || registry.save()).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => tracing::warn!(error = %e, "observed sessions not saved"),
        Err(e) => tracing::warn!(error = %e, "observed sessions not saved"),
    }
}

/// The API's router, behind the gate.
fn router(state: ApiState) -> Router {
    let v1 = Router::new()
        .merge(sessions::routes())
        .merge(mcp::routes())
        .merge(observed::routes())
        .merge(stream::routes())
        .merge(usage::routes());
    Router::new()
        .nest("/v1", v1)
        .method_not_allowed_fallback(method_not_allowed)
        .fallback(not_found)
        .layer(DefaultBodyLimit::max(API_BODY_MAX))
        // Last, so it wraps every route and fallback above.
        .layer(from_fn_with_state(state.clone(), gate))
        .with_state(state)
}

impl Api {
    async fn authenticate(&self, peer: IpAddr, headers: &HeaderMap) -> Result<Caller, AuthError> {
        if let Some(client) = self.gate.client(peer, headers) {
            if self
                .oidc
                .as_ref()
                .and_then(|o| o.edge_header.as_ref())
                .is_some_and(|h| headers.contains_key(h))
            {
                return Err(AuthError::Refused("static token at public edge"));
            }
            return Ok(Caller::Static(client.clone()));
        }
        let oidc = self
            .oidc
            .as_ref()
            .ok_or(AuthError::Refused("unknown token"))?;
        let token = bearer(headers)
            .and_then(jwt)
            .ok_or(AuthError::Refused("unknown token"))?;
        oidc.authenticate(token).await.map(Caller::Oidc)
    }
}

/// No route runs unless the caller has authenticated.
async fn gate(
    State(api): State<ApiState>,
    ConnectInfo(Peer(peer)): ConnectInfo<Peer>,
    mut req: Request,
    next: Next,
) -> Response {
    let client = api.authenticate(peer.ip(), req.headers()).await;
    let mut res = match client {
        Ok(client) => {
            req.extensions_mut().insert(client);
            next.run(req).await
        }
        Err(AuthError::Refused(reason)) => {
            refused(peer.ip(), req.method(), req.uri().path(), None, reason);
            let mut res = ApiError::new(StatusCode::UNAUTHORIZED, "unauthorized").into_response();
            res.headers_mut()
                .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
            res
        }
        Err(AuthError::Unavailable(reason)) => {
            refused(peer.ip(), req.method(), req.uri().path(), None, reason);
            ApiError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "authentication unavailable",
            )
            .into_response()
        }
    };
    let h = res.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    res
}

/// Refusals logged in one minute; the rest of that minute's are only counted, so a
/// peer without a token cannot fill the log.
const REFUSALS_LOGGED: u32 = 60;
/// How often second-brain is asked for each task that a session waits for.
const TASKS_EVERY: Duration = Duration::from_secs(10);

/// The minute of the last refusal, and how many that minute has had.
static REFUSALS: Mutex<(u64, u32)> = Mutex::new((0, 0));

/// Counts a refusal in `minute`; returns how many that minute has had.
fn count_refusal(seen: &mut (u64, u32), minute: u64) -> u32 {
    if seen.0 != minute {
        *seen = (minute, 0);
    }
    seen.1 = seen.1.saturating_add(1);
    seen.1
}

/// Logs a refusal: the path without its query, and no header value. `client` is the
/// name of the client whose token the request carried, when it carried one.
fn refused(peer: IpAddr, method: &Method, path: &str, client: Option<&str>, reason: &'static str) {
    let n = {
        let mut seen = REFUSALS.lock().unwrap_or_else(PoisonError::into_inner);
        count_refusal(&mut seen, now_ms() / 60_000)
    };
    if n <= REFUSALS_LOGGED {
        let client = client.unwrap_or("-");
        tracing::warn!(%peer, %method, path, client, reason, "api request refused");
    } else if n == REFUSALS_LOGGED + 1 {
        tracing::warn!("more api requests refused; not logged for the rest of this minute");
    }
}

/// Both credential types go through the same route-scope check and refusal log.
fn need(parts: &Parts, scope: Scope) -> Result<&Caller, ApiError> {
    let caller = parts
        .extensions
        .get::<Caller>()
        .ok_or_else(|| ApiError::new(StatusCode::FORBIDDEN, "forbidden"))?;
    let (name, scopes) = match caller {
        Caller::Static(c) => (&c.name, &c.scopes),
        Caller::Oidc(c) => (&c.name, &c.scopes),
    };
    if scopes.contains(&scope) {
        return Ok(caller);
    }
    if let Some(ConnectInfo(Peer(peer))) = parts.extensions.get::<ConnectInfo<Peer>>() {
        refused(
            peer.ip(),
            &parts.method,
            parts.uri.path(),
            Some(name),
            "missing API scope",
        );
    }
    Err(ApiError::new(StatusCode::FORBIDDEN, "forbidden"))
}

/// Lets a handler run for a client with the `read` scope. Every handler takes one of
/// these three first, so the scope is checked before anything else of the request.
pub struct Read;

/// As [`Read`], for the `control` scope.
pub struct Control;

/// As [`Read`], for the `events` scope; carries the client, whose `host` files the event.
pub struct Events(pub Arc<Client>);

impl<S: Send + Sync> FromRequestParts<S> for Read {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, ApiError> {
        need(parts, Scope::Read).map(|_| Read)
    }
}

impl<S: Send + Sync> FromRequestParts<S> for Control {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, ApiError> {
        need(parts, Scope::Control).map(|_| Control)
    }
}

impl<S: Send + Sync> FromRequestParts<S> for Events {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, ApiError> {
        match need(parts, Scope::Events)? {
            Caller::Static(client) => Ok(Events(client.clone())),
            Caller::Oidc(_) => Err(ApiError::new(StatusCode::FORBIDDEN, "forbidden")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    const B: &str = "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100";

    fn gate() -> Gate {
        let client = |name: &str, token: &str, address: Option<&str>| {
            Arc::new(Client {
                name: name.into(),
                token: token.as_bytes().into(),
                scopes: [Scope::Read].into(),
                host: None,
                address: address.map(|a| a.parse().unwrap()),
            })
        };
        Gate {
            clients: vec![
                client("anywhere", A, None),
                client("pinned", B, Some("192.0.2.7")),
            ],
        }
    }

    fn headers(values: &[&str]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for v in values {
            h.append(header::AUTHORIZATION, v.parse().unwrap());
        }
        h
    }

    #[test]
    fn a_token_names_its_client() {
        let gate = gate();
        let peer: IpAddr = "198.51.100.9".parse().unwrap();
        let name = |values: &[&str], peer: IpAddr| {
            gate.client(peer, &headers(values)).map(|c| c.name.clone())
        };
        assert_eq!(
            name(&[&format!("Bearer {A}")], peer).as_deref(),
            Some("anywhere")
        );
        // (what, the Authorization values)
        let refused: [(&str, Vec<String>); 8] = [
            ("no header", vec![]),
            ("another token", vec![format!("Bearer {}", "0".repeat(64))]),
            ("a short token", vec![format!("Bearer {}", &A[..63])]),
            ("a longer token", vec![format!("Bearer {A}0")]),
            ("no scheme", vec![A.to_owned()]),
            ("another scheme", vec![format!("Basic {A}")]),
            ("a lowercase scheme", vec![format!("bearer {A}")]),
            (
                "two headers",
                vec![format!("Bearer {A}"), format!("Bearer {A}")],
            ),
        ];
        for (what, values) in refused {
            let values: Vec<&str> = values.iter().map(String::as_str).collect();
            assert_eq!(name(&values, peer), None, "{what}");
        }
    }

    #[test]
    fn a_pinned_token_is_taken_from_its_address_only() {
        let gate = gate();
        let auth = headers(&[&format!("Bearer {B}")]);
        let from = |peer: &str| gate.client(peer.parse().unwrap(), &auth).is_some();
        assert!(from("192.0.2.7"));
        assert!(
            from("::ffff:192.0.2.7"),
            "an IPv4-mapped peer is its IPv4 address"
        );
        assert!(!from("192.0.2.8"));
        assert!(!from("198.51.100.9"));
    }

    #[test]
    fn refusals_are_counted_by_the_minute() {
        let mut seen = (0, 0);
        let counts: Vec<u32> = [7, 7, 7, 8, 8, 7]
            .into_iter()
            .map(|minute| count_refusal(&mut seen, minute))
            .collect();
        assert_eq!(counts, [1, 2, 3, 1, 2, 1]);
        seen = (9, u32::MAX);
        assert_eq!(count_refusal(&mut seen, 9), u32::MAX);
    }
}
