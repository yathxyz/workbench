//! Kanidm verifies the JWT. Only a successful introspection can grant API scopes.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use axum::body::{Body, to_bytes};
use axum::http::{HeaderName, header};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::time::Instant;

use super::{AuthError, OidcIdentity};
use crate::config::OidcConfig;
use crate::util::now_ms;

const RESPONSE_MAX: usize = 64 * 1024;
const CACHE_MAX: usize = 1024;
const TTL: Duration = Duration::from_secs(60);

type Key = [u8; 32];
type Authentication = Result<Arc<OidcIdentity>, AuthError>;

pub(crate) struct Oidc {
    pub(super) edge_header: Option<HeaderName>,
    url: reqwest::Url,
    http: reqwest::Client,
    clients: BTreeMap<String, Rule>,
    cache: Mutex<Cache>,
}

struct Rule {
    scope: String,
    users: BTreeSet<String>,
    principal: Arc<OidcIdentity>,
}

impl Oidc {
    pub(crate) fn new(cfg: OidcConfig) -> anyhow::Result<Self> {
        let builder = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .no_proxy();
        let builder = if cfg.introspection_url.scheme() == "http" {
            // The loopback test endpoint cannot redirect this client to HTTPS.
            builder.tls_certs_only([])
        } else {
            builder
        };
        let http = builder.build()?;
        let clients = cfg
            .clients
            .into_iter()
            .map(|(id, c)| {
                let rule = Rule {
                    scope: c.scope,
                    users: c.users,
                    principal: Arc::new(OidcIdentity {
                        name: format!("oidc:{id}"),
                        scopes: c.scopes,
                    }),
                };
                (id, rule)
            })
            .collect();
        Ok(Self {
            edge_header: cfg.edge_header,
            url: cfg.introspection_url,
            http,
            clients,
            cache: Mutex::default(),
        })
    }

    pub(super) async fn authenticate(&self, token: &str) -> Authentication {
        let start = Instant::now();
        let key = Sha256::digest(token.as_bytes()).into();
        let ticket = {
            let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
            match cache.begin(key, Instant::now(), wall_seconds()) {
                Lookup::Hit(hit) => return hit,
                Lookup::Miss(ticket) => ticket,
            }
        };
        let decision = self.introspect(token).await?;
        let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        cache.finish(key, ticket, decision, start, Instant::now(), wall_seconds())
    }

    async fn introspect(&self, token: &str) -> Result<Decision, AuthError> {
        // The gate admits only three base64url segments; all characters are form-safe.
        let response = self
            .http
            .post(self.url.clone())
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(format!("token={token}"))
            .send()
            .await
            .map_err(|_| AuthError::Unavailable("introspection request failed"))?;
        if !response.status().is_success() {
            return Err(AuthError::Unavailable("introspection HTTP status"));
        }
        if response
            .content_length()
            .is_some_and(|n| n > RESPONSE_MAX as u64)
        {
            return Err(AuthError::Unavailable("introspection response too large"));
        }
        let bytes = to_bytes(Body::from_stream(response.bytes_stream()), RESPONSE_MAX)
            .await
            .map_err(|_| {
                AuthError::Unavailable("introspection response unreadable or too large")
            })?;
        // Serde also accepts positional arrays for structs; RFC 7662 requires an object.
        if !bytes.trim_ascii_start().starts_with(b"{") {
            return Err(AuthError::Unavailable("malformed introspection response"));
        }
        let claims: Claims = serde_json::from_slice(&bytes)
            .map_err(|_| AuthError::Unavailable("malformed introspection response"))?;
        if !claims.active {
            return Ok(Decision::Refuse("inactive token"));
        }
        if !claims.token_type.eq_ignore_ascii_case("access_token")
            && !claims.token_type.eq_ignore_ascii_case("bearer")
        {
            return Ok(Decision::Refuse("wrong token type"));
        }
        let Some(rule) = self.clients.get(claims.client_id.as_ref()) else {
            return Ok(Decision::Refuse("unrecognized OAuth client"));
        };
        if !claims.scope.split(' ').any(|scope| scope == rule.scope) {
            return Ok(Decision::Refuse("missing provider scope"));
        }
        if claims.username.is_empty() || !rule.users.contains(claims.username.as_ref()) {
            return Ok(Decision::Refuse("unlisted user"));
        }
        Ok(Decision::Accept(Arc::clone(&rule.principal), claims.exp))
    }
}

fn wall_seconds() -> i64 {
    (now_ms() / 1000) as i64
}

// Only `active` is required of every RFC 7662 response. Missing claims cannot
// qualify a token; a present claim of the wrong type (including null) is malformed.
#[derive(Deserialize)]
struct Claims<'a> {
    active: bool,
    #[serde(default, borrow)]
    client_id: Cow<'a, str>,
    #[serde(default, borrow)]
    username: Cow<'a, str>,
    #[serde(default, borrow)]
    scope: Cow<'a, str>,
    #[serde(default)]
    exp: i64,
    #[serde(default = "default_token_type", borrow)]
    token_type: Cow<'a, str>,
}

fn default_token_type() -> Cow<'static, str> {
    Cow::Borrowed("bearer")
}

enum Decision {
    Accept(Arc<OidcIdentity>, i64), // Unix expiry, seconds
    Refuse(&'static str),
}

impl Decision {
    fn authentication(&self) -> Authentication {
        match self {
            Self::Accept(client, _) => Ok(Arc::clone(client)),
            Self::Refuse(reason) => Err(AuthError::Refused(reason)),
        }
    }
}

#[derive(Default)]
struct Cache {
    entries: HashMap<Key, Entry>,
    fifo: VecDeque<Key>,
    next_ticket: u64,
}

struct Entry {
    // Oldest ticket allowed to publish: the slot's creation or its last decision.
    version: u64,
    cached: Option<(Instant, Decision)>,
}

impl Entry {
    fn current(&self, now: Instant, wall: i64) -> Option<Authentication> {
        let (until, decision) = self.cached.as_ref()?;
        if now >= *until || matches!(decision, Decision::Accept(_, exp) if *exp <= wall) {
            None
        } else {
            Some(decision.authentication())
        }
    }
}

enum Lookup {
    Hit(Authentication),
    Miss(u64),
}

impl Cache {
    // Reserve on miss, before I/O. Empty slots (including after a cancellation or
    // transport failure) are misses, and are bounded by the very same FIFO.
    fn begin(&mut self, key: Key, now: Instant, wall: i64) -> Lookup {
        if let Some(entry) = self.entries.get_mut(&key) {
            if let Some(hit) = entry.current(now, wall) {
                return Lookup::Hit(hit);
            }
            entry.cached = None;
        } else {
            if self.fifo.len() == CACHE_MAX {
                self.entries.remove(&self.fifo.pop_front().unwrap());
            }
            self.fifo.push_back(key);
            self.entries.insert(
                key,
                Entry {
                    version: self.next_ticket,
                    cached: None,
                },
            );
        }
        let ticket = self.next_ticket;
        self.next_ticket += 1;
        Lookup::Miss(ticket)
    }

    fn finish(
        &mut self,
        key: Key,
        ticket: u64,
        decision: Decision,
        start: Instant,
        now: Instant,
        wall: i64,
    ) -> Authentication {
        // Only begin can create a slot. Even after eviction/reinsertion or TTL
        // expiry a late reply can neither resurrect its slot nor grant stale access.
        let stale = AuthError::Unavailable("superseded introspection response");
        let Some(entry) = self.entries.get_mut(&key) else {
            return Err(stale);
        };
        if ticket < entry.version {
            return entry.current(now, wall).unwrap_or(Err(stale));
        }
        let (decision, until) = match decision {
            Decision::Accept(_, exp) if exp <= wall => (
                Decision::Refuse("missing or expired token expiry"),
                now + TTL,
            ),
            Decision::Accept(..) if now >= start + TTL => {
                return Err(AuthError::Unavailable("late introspection response"));
            }
            Decision::Accept(..) => (decision, start + TTL),
            Decision::Refuse(_) => (decision, now + TTL),
        };
        let result = decision.authentication();
        entry.version = ticket;
        entry.cached = Some((until, decision));
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: Key = [0xff; 32];

    fn miss(cache: &mut Cache, now: Instant, wall: i64) -> u64 {
        let Lookup::Miss(ticket) = cache.begin(KEY, now, wall) else {
            panic!("expected a cache miss");
        };
        ticket
    }

    fn accept(exp: i64) -> Decision {
        Decision::Accept(
            Arc::new(OidcIdentity {
                name: "oidc:phone".into(),
                scopes: BTreeSet::new(),
            }),
            exp,
        )
    }

    #[test]
    fn late_reply_obeys_newer_refusal_even_after_eviction_and_reinsertion() {
        let now = Instant::now();
        let mut cache = Cache::default();
        let before_refusal = miss(&mut cache, now, 0);
        let before_eviction = miss(&mut cache, now, 0);
        let before_reinsertion = miss(&mut cache, now, 0);
        let newer = miss(&mut cache, now, 0);
        let inactive = Decision::Refuse("inactive token");
        assert!(cache.finish(KEY, newer, inactive, now, now, 0).is_err());
        assert!(matches!(
            cache.finish(KEY, before_refusal, accept(100), now, now, 0),
            Err(AuthError::Refused("inactive token"))
        ));
        for i in 0..CACHE_MAX {
            let mut key = [0; 32];
            key[..8].copy_from_slice(&(i as u64).to_le_bytes());
            cache.begin(key, now, 0);
        }
        assert_eq!(cache.entries.len(), CACHE_MAX);
        let displaced = cache.finish(KEY, before_eviction, accept(100), now, now, 0);
        assert!(matches!(displaced, Err(AuthError::Unavailable(_))));
        let fresh = miss(&mut cache, now, 0);
        let replaced = cache.finish(KEY, before_reinsertion, accept(100), now, now, 0);
        assert!(matches!(replaced, Err(AuthError::Unavailable(_))));
        assert!(cache.finish(KEY, fresh, accept(100), now, now, 0).is_ok());
    }

    #[test]
    fn acceptance_checks_both_clocks_at_receipt_and_on_every_hit() {
        let start = Instant::now();
        let received = start + Duration::from_secs(1);
        let end = start + TTL;
        let mut cache = Cache::default();
        let ticket = miss(&mut cache, start, 10);
        let accepted = cache.finish(KEY, ticket, accept(70), start, received, 11);
        assert!(accepted.is_ok());
        let hit = cache.begin(KEY, end - Duration::from_nanos(1), 69);
        assert!(matches!(hit, Lookup::Hit(Ok(_))));
        let ticket = miss(&mut cache, end, 69);
        assert!(cache.finish(KEY, ticket, accept(70), end, end, 69).is_ok());
        let ticket = miss(&mut cache, end, 70);
        let expired = cache.finish(KEY, ticket, accept(70), end, end, 70);
        assert!(matches!(expired, Err(AuthError::Refused(_))));
        let hit = cache.begin(KEY, end + TTL - Duration::from_nanos(1), 70);
        assert!(matches!(hit, Lookup::Hit(Err(AuthError::Refused(_)))));
        let next = end + TTL;
        let ticket = miss(&mut cache, next, 70);
        let late = cache.finish(KEY, ticket, accept(500), next, next + TTL, 70);
        assert!(matches!(late, Err(AuthError::Unavailable(_))));
    }
}
