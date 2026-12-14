//! The auth floor (design §3.6). It wraps every route, static files and fallbacks
//! included. A local launch exchanges a single-use bootstrap key for its session
//! cookie; loopback alone is never a credential.
//!
//! The prototype's `X-Token` header, `?token=` and `#token=` are never read: any value
//! behaves exactly like its absence.

use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};

use axum::extract::{ConnectInfo, Request, State};
use axum::http::header::{self, AsHeaderName};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{Html, IntoResponse, Response};
use subtle::ConstantTimeEq;

use crate::AppState;
use crate::http::{ApiError, no_store};

const SECRET_HEADER: HeaderName = HeaderName::from_static("x-workbench-proxy-secret");
const LOGIN_PATH: &str = "/.workbench/login";
const LOCAL_COOKIE: &str = "wb-local";

/// The only paths that upgrade. An `Upgrade` request for any other path is 404.
const UPGRADE_PATHS: [&str; 4] = ["/pty", "/acp", "/rpc", "/edit"];

/// Only an explicit local launch accepts requests without a proxy secret.
pub enum Access {
    Local(LocalLogin),
    Proxy { address: IpAddr, secret: Box<[u8]> },
}

pub struct LocalLogin {
    bootstrap: [u8; 64],
    session: [u8; 64],
    used: AtomicBool,
}

impl LocalLogin {
    pub fn new(bootstrap: [u8; 64], session: [u8; 64]) -> Self {
        Self {
            bootstrap,
            session,
            used: AtomicBool::new(false),
        }
    }

    fn exchange(&self, query: Option<&str>) -> Result<HeaderValue, Deny> {
        // Compare literal bytes. Percent-escapes, duplicate keys and extra fields never match.
        let key = query
            .and_then(|q| q.strip_prefix("key="))
            .ok_or(Deny::Login)?;
        if !bool::from(key.as_bytes().ct_eq(&self.bootstrap))
            || self.used.swap(true, Ordering::Relaxed)
        {
            return Err(Deny::Login);
        }
        let session = std::str::from_utf8(&self.session).expect("validated lowercase hex");
        let mut cookie = HeaderValue::try_from(format!(
            "{LOCAL_COOKIE}={session}; Path=/; HttpOnly; SameSite=Strict"
        ))
        .expect("validated cookie value");
        cookie.set_sensitive(true);
        Ok(cookie)
    }
}

fn local_cookie(headers: &HeaderMap) -> Option<&[u8]> {
    let pairs = exactly_one(headers, header::COOKIE)?.to_str().ok()?;
    let mut found = None;
    for pair in pairs.split(';') {
        let (name, value) = pair.trim_start_matches([' ', '\t']).split_once('=')?;
        // A comma is not a cookie octet; never interpret joined Cookie fields.
        if name != name.trim_end() || name.contains(',') || value.contains(',') {
            return None;
        }
        if name == LOCAL_COOKIE && found.replace(value.as_bytes()).is_some() {
            return None;
        }
    }
    found
}

/// What the floor compares against. Deliberately not `Debug`: it holds the secret.
pub struct Floor {
    pub access: Access,
    /// The authority of `publicOrigin`, lowercase.
    pub expected_host: String,
    /// `publicOrigin` as a browser serialises it.
    pub expected_origin: String,
}

/// Which check refused a request, in check order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Deny {
    Source,
    Target,
    Secret,
    Host,
    Login,
    Origin,
}

/// Runs the checks of §3.6 in order. `X-Forwarded-For` is never read.
fn check(floor: &Floor, peer: IpAddr, req: &Parts) -> Result<Option<HeaderValue>, Deny> {
    let peer = peer.to_canonical();
    let expected_secret = match &floor.access {
        Access::Local(_) if peer.is_loopback() => None,
        Access::Proxy { address, secret } if peer == *address => Some(secret),
        _ => return Err(Deny::Source),
    };
    // Origin-form only: absolute-form, authority-form and asterisk-form are refused.
    if req.uri.scheme().is_some()
        || req.uri.authority().is_some()
        || !req.uri.path().starts_with('/')
    {
        return Err(Deny::Target);
    }
    // The slice comparison is constant time for equal lengths; the length is not secret.
    if let Some(expected) = expected_secret {
        let secret = exactly_one(&req.headers, SECRET_HEADER).ok_or(Deny::Secret)?;
        if !bool::from(secret.as_bytes().ct_eq(expected)) {
            return Err(Deny::Secret);
        }
    }
    let host = exactly_one(&req.headers, header::HOST).ok_or(Deny::Host)?;
    if !host
        .as_bytes()
        .eq_ignore_ascii_case(floor.expected_host.as_bytes())
    {
        return Err(Deny::Host);
    }
    let mut exchange = None;
    if let Access::Local(local) = &floor.access {
        if req.uri.path() == LOGIN_PATH {
            if req.method != Method::GET || req.headers.contains_key(header::UPGRADE) {
                return Err(Deny::Login);
            }
            exchange = Some(local);
        } else {
            let cookie = local_cookie(&req.headers).ok_or(Deny::Login)?;
            if !bool::from(cookie.ct_eq(&local.session)) {
                return Err(Deny::Login);
            }
        }
    }
    // Any Upgrade header counts, whatever its value.
    let required = req.headers.contains_key(header::UPGRADE)
        || !matches!(req.method, Method::GET | Method::HEAD);
    let mut origins = req.headers.get_all(header::ORIGIN).iter();
    match (origins.next(), origins.next()) {
        (None, _) if !required => {}
        (Some(o), None) if o.as_bytes() == floor.expected_origin.as_bytes() => {}
        _ => return Err(Deny::Origin),
    }
    // Only spend a valid key after the peer, target, Host and Origin checks all passed.
    exchange
        .map(|local| local.exchange(req.uri.query()))
        .transpose()
}

fn exactly_one(headers: &HeaderMap, name: impl AsHeaderName) -> Option<&HeaderValue> {
    let mut values = headers.get_all(name).iter();
    match (values.next(), values.next()) {
        (Some(v), None) => Some(v),
        _ => None,
    }
}

/// The floor middleware, added last so it wraps everything.
pub async fn floor(
    State(app): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    req: Request,
    next: Next,
) -> Response {
    let (mut parts, body) = req.into_parts();
    let local = matches!(app.floor.access, Access::Local(_));
    let mut res = match check(&app.floor, peer.ip(), &parts) {
        Err(reason) if local => {
            // Even a malformed request can carry credentials outside the query: log no target
            // or caller-controlled method/headers on this listener.
            tracing::warn!(peer = %peer.ip(), ?reason, "request refused");
            if reason == Deny::Login {
                ApiError::new(StatusCode::UNAUTHORIZED, "unauthorized").into_response()
            } else {
                ApiError::new(StatusCode::FORBIDDEN, "forbidden").into_response()
            }
        }
        Err(reason) => {
            // The path is logged without its query, and no header value is logged.
            tracing::warn!(
                peer = %peer.ip(),
                method = %parts.method,
                path = parts.uri.path(),
                ?reason,
                "request refused"
            );
            ApiError::new(StatusCode::FORBIDDEN, "forbidden").into_response()
        }
        Ok(Some(cookie)) => return exchange_document(cookie),
        // Cache-Control alone cannot stop a service worker storing authenticated resources
        // in Cache Storage. Never install one on a launch origin.
        Ok(None) if local && parts.headers.contains_key("service-worker") => {
            ApiError::new(StatusCode::NOT_FOUND, "not found").into_response()
        }
        Ok(None)
            if parts.headers.contains_key(header::UPGRADE)
                && !UPGRADE_PATHS.contains(&parts.uri.path()) =>
        {
            ApiError::new(StatusCode::NOT_FOUND, "not found").into_response()
        }
        Ok(None) => {
            if local {
                parts.headers.remove(header::COOKIE);
            }
            next.run(Request::from_parts(parts, body)).await
        }
    };
    security_headers(res.headers_mut());
    if local { no_store(res) } else { res }
}

/// An HTTP redirect from the launcher's file: page retains its cross-site initiator:
/// the browser withholds the new Strict cookie on the first request to `/`. Commit a
/// document on the new site instead. The zero-delay refresh replaces the secret URL
/// and sends no Referer; the static page cannot load or run anything.
fn exchange_document(cookie: HeaderValue) -> Response {
    let page = Html(
        r#"<!doctype html><meta http-equiv="refresh" content="0;url=/"><title>Opening Workbench</title>"#,
    );
    let mut res = ([(header::SET_COOKIE, cookie)], page).into_response();
    security_headers(res.headers_mut());
    res.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; base-uri 'none'; frame-ancestors 'none'"),
    );
    no_store(res)
}

/// Headers on every response (§3.5.5); the CSP only on HTML.
fn security_headers(h: &mut HeaderMap) {
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    h.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    let html = h
        .get(header::CONTENT_TYPE)
        .is_some_and(|v| v.as_bytes().starts_with(b"text/html"));
    if html {
        h.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("object-src 'none'; base-uri 'none'"),
        );
    }
}

#[cfg(test)]
mod tests {
    use axum::http::Request;

    use super::*;

    const SECRET: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    const PROXY: &str = "192.0.2.1";
    const ORIGIN: &str = "https://wb.example.org";
    const HOST: &str = "wb.example.org";

    fn floor() -> Floor {
        Floor {
            access: Access::Proxy {
                address: PROXY.parse().unwrap(),
                secret: SECRET.as_bytes().into(),
            },
            expected_host: HOST.into(),
            expected_origin: ORIGIN.into(),
        }
    }

    /// A request as Caddy forwards it: secret and Host set, Origin as given.
    struct Req {
        method: &'static str,
        uri: &'static str,
        headers: Vec<(&'static str, String)>,
        peer: &'static str,
    }

    impl Req {
        fn new(method: &'static str, origin: bool) -> Self {
            let mut headers = vec![
                ("x-workbench-proxy-secret", SECRET.to_owned()),
                ("host", HOST.to_owned()),
            ];
            if origin {
                headers.push(("origin", ORIGIN.to_owned()));
            }
            Req {
                method,
                uri: "/api/info",
                headers,
                peer: PROXY,
            }
        }

        fn set(mut self, name: &'static str, value: &str) -> Self {
            self.headers.retain(|(n, _)| *n != name);
            self.headers.push((name, value.to_owned()));
            self
        }

        fn add(mut self, name: &'static str, value: &str) -> Self {
            self.headers.push((name, value.to_owned()));
            self
        }

        fn drop(mut self, name: &'static str) -> Self {
            self.headers.retain(|(n, _)| *n != name);
            self
        }

        fn check(&self, floor: &Floor) -> Result<(), Deny> {
            let mut b = Request::builder().method(self.method).uri(self.uri);
            for (n, v) in &self.headers {
                b = b.header(*n, v.as_str());
            }
            let (parts, ()) = b.body(()).unwrap().into_parts();
            check(floor, self.peer.parse().unwrap(), &parts).map(|_| ())
        }
    }

    fn get() -> Req {
        Req::new("GET", false)
    }

    fn upgrade() -> Req {
        Req {
            uri: "/pty",
            ..Req::new("GET", true)
        }
        .add("upgrade", "websocket")
    }

    #[test]
    fn floor_table() {
        let wrong_secret = SECRET.replace('0', "1");
        let rows: Vec<(&str, Req, Result<(), Deny>)> = vec![
            ("correct GET", get(), Ok(())),
            ("correct POST", Req::new("POST", true), Ok(())),
            ("correct upgrade", upgrade(), Ok(())),
            (
                "wrong peer",
                Req {
                    peer: "192.0.2.2",
                    ..get()
                },
                Err(Deny::Source),
            ),
            (
                "loopback peer",
                Req {
                    peer: "127.0.0.1",
                    ..get()
                },
                Err(Deny::Source),
            ),
            (
                "IPv4-mapped peer",
                Req {
                    peer: "::ffff:192.0.2.1",
                    ..get()
                },
                Ok(()),
            ),
            (
                "absolute-form target",
                Req {
                    uri: "http://wb.example.org/api/info",
                    ..get()
                },
                Err(Deny::Target),
            ),
            (
                "asterisk-form target",
                Req {
                    method: "OPTIONS",
                    uri: "*",
                    ..Req::new("OPTIONS", true)
                },
                Err(Deny::Target),
            ),
            (
                "no secret",
                get().drop("x-workbench-proxy-secret"),
                Err(Deny::Secret),
            ),
            (
                "wrong secret, same length",
                get().set("x-workbench-proxy-secret", &wrong_secret),
                Err(Deny::Secret),
            ),
            (
                "secret one char short",
                get().set("x-workbench-proxy-secret", &SECRET[1..]),
                Err(Deny::Secret),
            ),
            (
                "secret one char long",
                get().set("x-workbench-proxy-secret", &format!("{SECRET}0")),
                Err(Deny::Secret),
            ),
            (
                "uppercase secret",
                get().set("x-workbench-proxy-secret", &SECRET.to_uppercase()),
                Err(Deny::Secret),
            ),
            (
                "two secrets, right first",
                get().add("x-workbench-proxy-secret", &wrong_secret),
                Err(Deny::Secret),
            ),
            (
                "two equal secrets",
                get().add("x-workbench-proxy-secret", SECRET),
                Err(Deny::Secret),
            ),
            (
                "X-Token instead of the secret",
                get()
                    .drop("x-workbench-proxy-secret")
                    .add("x-token", SECRET),
                Err(Deny::Secret),
            ),
            ("X-Token as well", get().add("x-token", "garbage"), Ok(())),
            (
                "?token= ignored",
                Req {
                    uri: "/api/info?token=garbage",
                    ..get()
                },
                Ok(()),
            ),
            ("no Host", get().drop("host"), Err(Deny::Host)),
            (
                "wrong Host",
                get().set("host", "evil.example.org"),
                Err(Deny::Host),
            ),
            (
                "Host case variant",
                get().set("host", "WB.Example.ORG"),
                Ok(()),
            ),
            (
                "Host with port",
                get().set("host", "wb.example.org:443"),
                Err(Deny::Host),
            ),
            ("two Hosts", get().add("host", HOST), Err(Deny::Host)),
            ("GET without Origin", get(), Ok(())),
            ("HEAD without Origin", Req::new("HEAD", false), Ok(())),
            ("GET with matching Origin", Req::new("GET", true), Ok(())),
            (
                "GET with foreign Origin",
                get().set("origin", "https://evil.example.org"),
                Err(Deny::Origin),
            ),
            (
                "GET with Origin: null",
                get().set("origin", "null"),
                Err(Deny::Origin),
            ),
            (
                "POST without Origin",
                Req::new("POST", false),
                Err(Deny::Origin),
            ),
            (
                "PUT without Origin",
                Req::new("PUT", false),
                Err(Deny::Origin),
            ),
            (
                "OPTIONS without Origin",
                Req::new("OPTIONS", false),
                Err(Deny::Origin),
            ),
            (
                "POST with foreign Origin",
                Req::new("POST", true).set("origin", "https://evil.example.org"),
                Err(Deny::Origin),
            ),
            (
                "Origin with a trailing slash",
                Req::new("POST", true).set("origin", "https://wb.example.org/"),
                Err(Deny::Origin),
            ),
            (
                "Origin case variant",
                Req::new("POST", true).set("origin", "https://WB.example.org"),
                Err(Deny::Origin),
            ),
            (
                "Origin with the default port",
                Req::new("POST", true).set("origin", "https://wb.example.org:443"),
                Err(Deny::Origin),
            ),
            (
                "Upgrade without Origin",
                upgrade().drop("origin"),
                Err(Deny::Origin),
            ),
            (
                "Upgrade with Origin: null",
                upgrade().set("origin", "null"),
                Err(Deny::Origin),
            ),
            (
                "Upgrade with foreign Origin",
                upgrade().set("origin", "https://evil.example.org"),
                Err(Deny::Origin),
            ),
            (
                "Upgrade: h2c without Origin",
                get().add("upgrade", "h2c"),
                Err(Deny::Origin),
            ),
            (
                "two Origins",
                Req::new("POST", true).add("origin", ORIGIN),
                Err(Deny::Origin),
            ),
            (
                "two Origins on GET",
                Req::new("GET", true).add("origin", ORIGIN),
                Err(Deny::Origin),
            ),
            (
                "the prototype handshake",
                Req {
                    uri: "/pty?token=",
                    ..get()
                }
                .drop("x-workbench-proxy-secret")
                .add("upgrade", "websocket"),
                Err(Deny::Secret),
            ),
            (
                "wrong peer beats the rest",
                Req {
                    peer: "192.0.2.2",
                    ..get().drop("x-workbench-proxy-secret").drop("host")
                },
                Err(Deny::Source),
            ),
        ];
        let floor = floor();
        for (name, req, want) in rows {
            assert_eq!(req.check(&floor), want, "{name}");
        }
    }

    #[test]
    fn loopback_without_a_session_cannot_read_the_root() {
        let floor = Floor {
            access: Access::Local(LocalLogin::new([b'a'; 64], [b'b'; 64])),
            expected_host: HOST.into(),
            expected_origin: ORIGIN.into(),
        };
        let req = Req {
            peer: "127.0.0.1",
            uri: "/",
            ..get().drop("x-workbench-proxy-secret")
        };
        assert_eq!(req.check(&floor), Err(Deny::Login));
        let session = format!("wb-local={}", "b".repeat(64));
        for value in [
            format!("wb-local={}", "a".repeat(64)), // bootstrap is not a session
            format!("wb-local={}", "d".repeat(64)), // previous launch
            format!("{session}; {session}"),
            format!("wb-local=; {session}"),
            format!("{session}, {session}"),
        ] {
            let req = Req {
                peer: "127.0.0.1",
                ..get().set("cookie", &value)
            };
            assert_eq!(req.check(&floor), Err(Deny::Login));
        }
        let req = Req {
            peer: "127.0.0.1",
            ..get().add("cookie", &session).add("cookie", &session)
        };
        assert_eq!(req.check(&floor), Err(Deny::Login));
        let req = Req {
            peer: "127.0.0.1",
            ..get().add("cookie", &format!("other=1; {session}"))
        };
        assert!(req.check(&floor).is_ok());
    }

    #[test]
    fn only_a_literal_get_can_exchange_and_only_one_request_wins() {
        let floor = Floor {
            access: Access::Local(LocalLogin::new([b'a'; 64], [b'b'; 64])),
            expected_host: HOST.into(),
            expected_origin: ORIGIN.into(),
        };
        let peer = "127.0.0.1".parse().unwrap();
        let key = "a".repeat(64);
        let query = format!("key={key}");
        let url = format!("{LOGIN_PATH}?{query}");
        let admit = |method: &str, target: &str, host: &str, origin: Option<&str>| {
            let mut req = Request::builder()
                .method(method)
                .uri(target)
                .header("host", host);
            if let Some(origin) = origin {
                req = req.header("origin", origin);
            }
            check(&floor, peer, &req.body(()).unwrap().into_parts().0)
        };
        for target in [
            LOGIN_PATH.to_owned(),
            format!("{LOGIN_PATH}?key={}", "b".repeat(64)),
            format!("{LOGIN_PATH}?key=%61{}", &key[1..]),
            format!("{LOGIN_PATH}?{query}&{query}"),
            format!("{LOGIN_PATH}?{query}&"),
            format!("{LOGIN_PATH}/?{query}"),
            format!("/api{LOGIN_PATH}?{query}"),
            format!("/?{query}"),
        ] {
            assert!(matches!(
                admit("GET", &target, HOST, None),
                Err(Deny::Login)
            ));
        }
        assert!(matches!(admit("HEAD", &url, HOST, None), Err(Deny::Login)));
        assert!(matches!(
            admit("POST", &url, HOST, Some(ORIGIN)),
            Err(Deny::Login)
        ));
        assert!(matches!(
            admit("GET", &url, "other.test", None),
            Err(Deny::Host)
        ));
        assert!(matches!(
            admit("GET", &url, HOST, Some("http://other.test")),
            Err(Deny::Origin)
        ));

        let expected = format!(
            "wb-local={}; Path=/; HttpOnly; SameSite=Strict",
            "b".repeat(64)
        );
        let start = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            let race = || {
                start.wait();
                match admit("GET", &url, HOST, None) {
                    Ok(Some(cookie)) => {
                        assert!(cookie.as_bytes() == expected.as_bytes());
                        true
                    }
                    Err(Deny::Login) => false,
                    _ => panic!("unexpected admission"),
                }
            };
            let contender = scope.spawn(race);
            let won = race();
            assert_ne!(contender.join().unwrap(), won);
        });
        assert!(matches!(admit("GET", &url, HOST, None), Err(Deny::Login)));
    }

    #[test]
    fn local_still_checks_the_peer_target_host_and_origin() {
        const LOCAL_HOST: &str = "wb-00112233445566778899aabbccddeeff.localhost:8765";
        const LOCAL_ORIGIN: &str = "http://wb-00112233445566778899aabbccddeeff.localhost:8765";
        let floor = Floor {
            access: Access::Local(LocalLogin::new([b'a'; 64], [b'b'; 64])),
            expected_host: LOCAL_HOST.into(),
            expected_origin: LOCAL_ORIGIN.into(),
        };
        let local = |method| Req {
            peer: "127.0.0.1",
            ..Req::new(method, false)
                .drop("x-workbench-proxy-secret")
                .set("host", LOCAL_HOST)
                .set("cookie", &format!("wb-local={}", "b".repeat(64)))
        };
        let rows = [
            (local("GET"), Ok(())),
            (
                Req {
                    peer: "192.0.2.1",
                    ..local("GET").add("x-forwarded-for", "127.0.0.1")
                },
                Err(Deny::Source),
            ),
            (
                Req {
                    uri: "http://127.0.0.1:8765/api/info",
                    ..local("GET")
                },
                Err(Deny::Target),
            ),
            (local("GET").set("host", "localhost:8765"), Err(Deny::Host)),
            (local("GET").set("host", "127.0.0.1:8766"), Err(Deny::Host)),
            (local("GET").add("host", LOCAL_HOST), Err(Deny::Host)),
            (local("POST"), Err(Deny::Origin)),
            (local("POST").set("origin", ORIGIN), Err(Deny::Origin)),
            (local("POST").set("origin", LOCAL_ORIGIN), Ok(())),
            (local("GET").add("upgrade", "websocket"), Err(Deny::Origin)),
            (
                local("GET")
                    .add("upgrade", "websocket")
                    .set("origin", LOCAL_ORIGIN),
                Ok(()),
            ),
        ];
        for (req, want) in rows {
            assert_eq!(req.check(&floor), want);
        }
    }

    #[test]
    fn csp_only_on_html() {
        let mut h = HeaderMap::new();
        h.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        security_headers(&mut h);
        assert_eq!(h[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        assert_eq!(h[header::REFERRER_POLICY], "no-referrer");
        assert_eq!(h[header::X_FRAME_OPTIONS], "DENY");
        assert!(h.get(header::CONTENT_SECURITY_POLICY).is_none());
        h.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        );
        security_headers(&mut h);
        assert_eq!(
            h[header::CONTENT_SECURITY_POLICY],
            "object-src 'none'; base-uri 'none'"
        );
    }
}
