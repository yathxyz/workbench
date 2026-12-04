//! The real API listener against a local, scripted RFC 7662 endpoint.

mod common;

use std::convert::Infallible;
use std::net::SocketAddr;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::{Body, to_bytes};
use axum::extract::{Request, State};
use axum::http::{Method, header};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use common::{Req, Resp, WAIT, Web};
use futures_util::stream;
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpSocket};
use tokio::sync::{mpsc, oneshot};
use tokio::time::{sleep, timeout};

const PATH: &str = "/oauth2/token/introspect";
const EDGE: &str = "X-Workbench-Edge";
// Invented tokens. The fake provider, not the web, decides whether the JWT is valid.
const JWT: &str = "e30.e30.c2ln";
const STATIC: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

type Inquiry = (Request, oneshot::Sender<Response>);

async fn introspect(State(tx): State<mpsc::UnboundedSender<Inquiry>>, req: Request) -> Response {
    let (reply, answer) = oneshot::channel();
    tx.send((req, reply)).unwrap();
    answer.await.unwrap()
}

struct Provider {
    addr: SocketAddr,
    calls: mpsc::UnboundedReceiver<Inquiry>,
}

impl Provider {
    async fn start() -> Self {
        Self::serve(TcpListener::bind("127.0.0.1:0").await.unwrap())
    }

    fn serve(listener: TcpListener) -> Self {
        let addr = listener.local_addr().unwrap();
        let (tx, calls) = mpsc::unbounded_channel();
        let app = Router::new().fallback(introspect).with_state(tx);
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self { addr, calls }
    }

    /// Receive the particular call before deciding when to let its answer through.
    async fn next(&mut self, token: &str) -> oneshot::Sender<Response> {
        let (req, reply) = timeout(WAIT, self.calls.recv()).await.unwrap().unwrap();
        assert_eq!(req.method(), &Method::POST);
        assert_eq!(req.uri().path_and_query().unwrap().as_str(), PATH);
        assert!(!req.headers().contains_key(header::AUTHORIZATION));
        assert!(!req.headers().contains_key(EDGE));
        let content_type = req.headers()[header::CONTENT_TYPE].to_str().unwrap();
        assert_eq!(
            content_type.split(';').next(),
            Some("application/x-www-form-urlencoded")
        );
        let body = to_bytes(req.into_body(), 1024).await.unwrap();
        assert_eq!(body.as_ref(), format!("token={token}").as_bytes());
        reply
    }

    async fn answer(&mut self, req: Req, token: &str, response: impl IntoResponse) -> Resp {
        let sent = tokio::spawn(req.send());
        let reply = self.next(token).await;
        reply.send(response.into_response()).unwrap();
        sent.await.unwrap()
    }

    async fn claims(&mut self, addr: SocketAddr, token: &str, claims: Value) -> Resp {
        self.answer(info(addr, token), token, Json(claims)).await
    }

    /// A locally decided request must finish without contacting the provider.
    async fn local(&mut self, req: Req) -> Resp {
        tokio::select! {
            res = req.send() => res,
            _ = self.calls.recv() => panic!("unexpected introspection"),
        }
    }
}

async fn api(provider: SocketAddr, static_and_edge: bool) -> (Web, SocketAddr) {
    let dir = tempfile::tempdir().unwrap();
    let web = Web::start_with(&dir.path().join("no-hub"), |cfg| {
        cfg["api"] = json!({
            "listen": "127.0.0.2:0",
            "oidc": {
                "introspectionUrl": format!("http://{provider}{PATH}"),
                "clients": {"mobile": {
                    "scope": "workbench", "users": ["alice@example.test"], "scopes": ["read"]
                }}
            }
        });
        if static_and_edge {
            let file = dir.path().join("static");
            std::fs::write(&file, STATIC).unwrap();
            cfg["api"]["clients"] = json!({"agent": {"tokenFile": file, "scopes": ["read"]}});
            cfg["api"]["oidc"]["edgeHeader"] = json!(EDGE);
        }
    });
    let addr = web.api_addr().await;
    (web, addr)
}

fn now() -> Duration {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap()
}

fn active() -> Value {
    json!({
        "active": true, "client_id": "mobile", "scope": "openid workbench profile",
        "username": "alice@example.test", "exp": now().as_secs() + 600
    })
}

fn info(addr: SocketAddr, token: &str) -> Req {
    Req::to(addr, "GET", "/v1/info").set("Authorization", &format!("Bearer {token}"))
}

fn unauthorized(res: Resp) {
    assert_eq!(res.status, 401);
    assert_eq!(res.json(), json!({"error": "unauthorized"}));
    assert_eq!(res.header("www-authenticate"), Some("Bearer"));
    assert_eq!(res.header("cache-control"), Some("no-store"));
}

#[tokio::test]
async fn only_active_access_tokens_with_all_required_claims_are_accepted() {
    let mut provider = Provider::start().await;
    let (web, addr) = api(provider.addr, false).await;
    for (i, kind) in [None, Some("AcCeSs_ToKeN"), Some("bEaReR")]
        .into_iter()
        .enumerate()
    {
        let token = format!("e30.e30.-_{i:06x}");
        let mut claims = active();
        if let Some(kind) = kind {
            claims["token_type"] = json!(kind);
        }
        let res = provider.claims(addr, &token, claims).await;
        assert_eq!(res.status, 200);
        assert_eq!(res.json()["host"], "testhost");
    }
    for (i, (field, replacement)) in [
        ("active", Some(json!(false))),
        ("client_id", Some(json!("other"))),
        ("scope", None),
        ("scope", Some(json!("notworkbench workbench-extra"))),
        ("username", Some(json!("bob@example.test"))),
        ("username", None),
        ("exp", Some(json!(now().as_secs() - 1))),
        ("token_type", Some(json!("refresh_token"))),
    ]
    .into_iter()
    .enumerate()
    {
        let token = format!("e30.e30.zz{i:06x}");
        let mut claims = active();
        if let Some(value) = replacement {
            claims[field] = value;
        } else {
            claims.as_object_mut().unwrap().remove(field);
        }
        unauthorized(provider.claims(addr, &token, claims).await);
    }
    let log = web.wait_log("api request refused", 8).await;
    assert!(!log.contains("e30.e30."));
}

#[tokio::test]
async fn only_provider_tokens_cross_the_edge_and_grant_only_the_configured_scopes() {
    let mut provider = Provider::start().await;
    let (web, addr) = api(provider.addr, true).await;
    assert_eq!(provider.local(info(addr, STATIC)).await.status, 200);
    unauthorized(provider.local(info(addr, STATIC).set(EDGE, "")).await);
    let res = provider
        .answer(info(addr, JWT).set(EDGE, "public"), JWT, Json(active()))
        .await;
    assert_eq!(res.status, 200);
    assert_eq!(provider.local(info(addr, JWT)).await.status, 200);
    let bearer = format!("Bearer {JWT}");
    let control = Req::to(addr, "POST", "/v1/sessions").set("Authorization", &bearer);
    let refused = provider.local(control).await;
    assert_eq!(refused.status, 403);
    assert_eq!(refused.json(), json!({"error": "forbidden"}));
    let log = web.wait_log("oidc:mobile", 1).await;
    assert!(!log.contains(JWT) && !log.contains(STATIC));

    for token in ["x", "x.y", "x.y.z.w", ".y.z", "x..z", "x.y.", "x.y+.z"] {
        unauthorized(provider.local(info(addr, token)).await);
    }
    let duplicate = info(addr, JWT).add("Authorization", &bearer);
    unauthorized(provider.local(duplicate).await);
    let basic = info(addr, JWT).set("Authorization", &format!("Basic {JWT}"));
    unauthorized(provider.local(basic).await);
}

#[tokio::test]
async fn cached_acceptance_ends_at_exp_and_the_new_refusal_is_cached() {
    let mut provider = Provider::start().await;
    let (_web, addr) = api(provider.addr, false).await;
    let sent = tokio::spawn(info(addr, JWT).send());
    let reply = provider.next(JWT).await;
    let mut claims = active();
    let exp = now().as_secs() + 2;
    claims["exp"] = json!(exp);
    reply.send(Json(claims).into_response()).unwrap();
    assert_eq!(sent.await.unwrap().status, 200);
    assert_eq!(provider.local(info(addr, JWT)).await.status, 200);

    sleep(Duration::from_secs(exp).saturating_sub(now())).await;
    let revoked = provider.claims(addr, JWT, json!({"active": false})).await;
    unauthorized(revoked);
    unauthorized(provider.local(info(addr, JWT)).await);
}

#[tokio::test]
async fn delayed_acceptance_cannot_overwrite_a_newer_refusal() {
    let mut provider = Provider::start().await;
    let (_web, addr) = api(provider.addr, false).await;
    let first = tokio::spawn(info(addr, JWT).send());
    let pending = provider.next(JWT).await;
    let revoked = provider.claims(addr, JWT, json!({"active": false})).await;
    unauthorized(revoked);
    pending.send(Json(active()).into_response()).unwrap();
    unauthorized(first.await.unwrap());
    unauthorized(provider.local(info(addr, JWT)).await);
}

#[tokio::test]
async fn unavailable_malformed_and_oversized_answers_are_503_and_never_cached() {
    // Reserve the port without listening, so failure and recovery use the very same URL.
    let socket = TcpSocket::new_v4().unwrap();
    socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let (_web, addr) = api(socket.local_addr().unwrap(), false).await;
    assert_eq!(info(addr, JWT).send().await.status, 503);
    let mut provider = Provider::serve(socket.listen(16).unwrap());
    // Valid JSON padded to exactly one byte over the limit, without a Content-Length.
    let json = active().to_string();
    let padding = " ".repeat(64 * 1024 + 1 - json.len());
    let large = Body::from_stream(stream::iter([Ok::<_, Infallible>(json), Ok(padding)]));
    for bad in [
        ([(header::CONTENT_TYPE, "application/json")], "{").into_response(),
        Json(json!({"active": "true"})).into_response(),
        ([(header::CONTENT_TYPE, "application/json")], large).into_response(),
    ] {
        let res = provider.answer(info(addr, JWT), JWT, bad).await;
        assert_eq!(res.status, 503);
        assert_eq!(res.header("cache-control"), Some("no-store"));
    }
    assert_eq!(provider.claims(addr, JWT, active()).await.status, 200);
}
