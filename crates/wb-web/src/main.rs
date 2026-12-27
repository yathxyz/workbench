//! wb-web: the browser front of Workbench (design §5). It serves the SPA and `/api`,
//! and relays terminal sockets to wb-hub, all behind the auth floor. On `web.sock` it
//! runs the `wb` CLI's board tools in the leader page.
#![forbid(unsafe_code)]

mod api;
mod artifacts;
mod auth;
mod blobs;
mod board;
mod brain;
mod config;
mod edit_client;
mod first;
mod fork;
mod fsapi;
mod git_metadata;
mod host;
mod http;
mod hub;
mod info;
mod listeners;
mod notes;
mod number;
mod observed;
mod queue;
mod relay_acp;
mod relay_edit;
mod relay_pty;
mod routes;
mod rpc;
mod sample;
mod static_files;
mod steer;
mod title;
mod tree;
mod util;
mod websock;

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use axum::serve::ListenerExt;
use serde_json::Value;
use tokio::net::TcpListener;
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::{Mutex, broadcast, watch};
use wb_proto::hub::Summary;

use crate::auth::Floor;
use crate::config::Config;
use crate::edit_client::EditHandle;
use crate::hub::{HubHandle, HubStatus};
use crate::observed::Observed;
use crate::rpc::Pages;
use crate::static_files::Assets;
use crate::steer::Steer;

/// What any module may publish to every `/rpc` client (W-1).
#[derive(Clone, Debug)]
pub enum FeedMsg {
    Hub(HubStatus),
    /// A session's Summary changed.
    Session(Arc<Summary>),
    /// The hub forgot incarnation `epoch` of `sid`.
    Gone {
        sid: String,
        epoch: u64,
    },
    Board {
        etag: String,
    },
    /// The notes index changed (edwind spec R11.7).
    Notes {
        generation: u64,
    },
}

pub struct App {
    pub cfg: Config,
    pub floor: Floor,
    pub assets: Assets,
    pub hub: HubHandle,
    /// The edwind connection; `None` when `editSocket` is not configured (R15.5).
    pub edit: Option<EditHandle>,
    pub brain: Option<brain::Brain>,
    pub feed: broadcast::Sender<FeedMsg>,
    /// The observed sessions (design §3.8.3); `None` without `api`.
    pub observed: Option<Observed>,
    /// The owner's messages to them.
    pub steer: Steer,
    trees: tree::Reader,
    /// The number of every session, for good.
    pub numbers: Arc<number::Numbers>,
    /// The titles of the tasks that sessions work on.
    tasks: title::Tasks,
    /// Local Git facts shared by all page/API surfaces.
    pub git_metadata: git_metadata::Cache,
    /// Serialises board provisioning and writes.
    pub board_lock: Arc<Mutex<()>>,
    /// The `/rpc` clients, for `wb` commands (W-4).
    pub pages: Pages,
    shutdown: watch::Receiver<bool>,
    /// Upgraded sockets still running. axum stops tracking a connection once it is
    /// upgraded, so shutdown waits on this count for their close frames.
    sockets: watch::Sender<usize>,
}

pub type AppState = Arc<App>;

fn basename(path: &str) -> Option<&str> {
    Path::new(path).file_name()?.to_str()
}

impl App {
    /// Local worker checkouts supply only the facts recorded by the hub.
    pub fn session_summary(&self, summary: &Summary) -> Value {
        use git_metadata::Source;

        let mut value = hub::with_state(summary);
        if let Some(title) = self.title(summary) {
            value["title"] = title.into();
        }
        if let Some(number) = self.numbers.of_hub(summary) {
            value["number"] = number.to_string().into();
            value["spoken"] = number.spoken().into();
        }
        let enrich = |repo_root: Option<&str>,
                      repo: Option<&str>,
                      worktree: Option<&str>,
                      branch: Option<&str>,
                      project_root: Option<&str>| {
            for (key, field) in [
                ("repoRoot", repo_root),
                ("repo", repo),
                ("worktree", worktree),
                ("branch", branch),
                ("projectRoot", project_root),
            ] {
                value[key] = field.into();
            }
            value["project"] = basename(project_root.unwrap_or(&summary.cwd))
                .unwrap_or("(no cwd)")
                .into();
            value
        };
        match Source::for_session(summary, &self.cfg.host) {
            Source::Cwd(cwd) => self.git_metadata.with(cwd, |m| {
                enrich(
                    m.repo_root.as_deref(),
                    m.repo.as_deref(),
                    m.worktree.as_deref(),
                    m.branch.as_deref(),
                    m.project_root.as_deref(),
                )
            }),
            Source::Recorded(wt) => enrich(
                Some(&wt.main_root),
                basename(&wt.main_root),
                None, // An independent clone, not a linked worktree.
                Some(&wt.branch),
                Some(&wt.path),
            ),
            Source::None => enrich(None, None, None, None, None),
        }
    }

    /// The session with the number `said`, written or spoken: the id of the hub's, or
    /// else of the observed one. There is no nearest: one digit off is another agent.
    pub fn numbered(&self, said: &str) -> Option<String> {
        let number = number::Number::read(said)?;
        let hub = self.hub.sessions();
        let own = |s: &&Arc<Summary>| self.numbers.of_hub(s).as_ref() == Some(&number);
        hub.iter().find(own).map(|s| s.sid.clone()).or_else(|| {
            let registry = &self.observed.as_ref()?.registry;
            registry.numbered(&number)
        })
    }

    /// Resolves once shutdown has begun.
    pub async fn stopped(&self) {
        let mut shutdown = self.shutdown.clone();
        let _ = shutdown.wait_for(|stopping| *stopping).await;
    }

    /// edwind's `status`, cached briefly; `None` when edwind is not configured, down
    /// or silent.
    pub async fn edit_status(&self) -> Option<Value> {
        match &self.edit {
            Some(edit) => edit.status_value().await,
            None => None,
        }
    }

    /// Counts a socket as running until the returned guard drops.
    pub fn socket(&self) -> Socket {
        self.sockets.send_modify(|n| *n += 1);
        Socket(self.sockets.clone())
    }
}

/// A running WebSocket, which shutdown waits for.
pub struct Socket(watch::Sender<usize>);

impl Drop for Socket {
    fn drop(&mut self) {
        self.0.send_modify(|n| *n -= 1);
    }
}

const FEED_CAPACITY: usize = 1024;
/// Time from SIGTERM until the process exits whatever is left.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(5);
const USAGE: &str =
    "usage: wb-web --config PATH [--local] [--listen-stdin] | wb-web send HARNESS SESSION";

fn arguments() -> Option<(PathBuf, bool, bool)> {
    let mut args = std::env::args_os().skip(1);
    if args.next()? != "--config" {
        return None;
    }
    let config = PathBuf::from(args.next()?);
    let mut local = false;
    let mut inherited = false;
    for arg in args {
        match arg.to_str()? {
            "--local" if !local => local = true,
            "--listen-stdin" if !inherited => inherited = true,
            _ => return None,
        }
    }
    Some((config, local, inherited))
}

fn main() -> ExitCode {
    tree::send::command().unwrap_or_else(serve)
}

#[tokio::main]
async fn serve() -> ExitCode {
    let Some((config, local, inherited)) = arguments() else {
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    };
    let level = std::env::var("RUST_LOG")
        .ok()
        .and_then(|l| l.parse().ok())
        .unwrap_or(tracing::Level::INFO);
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_ansi(false)
        .without_time()
        .with_target(false)
        .with_max_level(level)
        .init();
    match run(&config, local, inherited).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("wb-web: {e:#}");
            ExitCode::FAILURE
        }
    }
}

/// No requests are served until startup checks pass.
async fn run(config: &Path, local: bool, inherited: bool) -> Result<()> {
    let (mut cfg, floor, gate) = config::load(config, local)?;
    let oidc = cfg
        .api
        .as_mut()
        .and_then(|api| api.oidc.take())
        .map(api::Oidc::new)
        .transpose()?;
    let assets = Assets::load(&cfg.web_root, cfg.edwin_web_root.as_deref())?;
    let companion = local.then(|| listeners::local_companion(cfg.listen));
    let (listener, secondary) = if inherited {
        listeners::from_stdin(
            cfg.listen,
            companion.or_else(|| cfg.api.as_ref().map(|api| api.listen)),
            local,
        )?
    } else {
        let listener = TcpListener::bind(cfg.listen)
            .await
            .with_context(|| format!("cannot listen on {}", cfg.listen))?;
        let api_listener = match &cfg.api {
            Some(api) => Some(
                TcpListener::bind(api.listen)
                    .await
                    .with_context(|| format!("cannot listen on {} for the api", api.listen))?,
            ),
            None => None,
        };
        (listener, api_listener)
    };
    let (local_listener, api_listener) = if let Some(addr) = companion {
        // The launcher hands off both reservations. For direct starts (or a
        // missing descriptor), independently bind or confirm family absence.
        let listener = match secondary {
            Some(listener) => Some(listener),
            None => listeners::bind_local_companion(addr).await?,
        };
        (listener, None)
    } else {
        (None, secondary)
    };
    let web_sock = websock::bind(&cfg.socket)?;
    let mut term = signal(SignalKind::terminate())?;
    let mut int = signal(SignalKind::interrupt())?;
    let (feed, _) = broadcast::channel(FEED_CAPACITY);
    let numbers = Arc::new(number::Numbers::load(&cfg.state_dir));
    let hub = hub::spawn_control(cfg.hub_socket.clone(), feed.clone(), numbers.clone());
    let edit = cfg
        .edit_socket
        .clone()
        .map(|path| edit_client::spawn(path, &cfg.host, feed.clone()));
    let observed = cfg
        .api
        .is_some()
        .then(|| Observed::load(&cfg.state_dir, &cfg.host, numbers.clone()))
        .transpose()?;
    let (stop, shutdown) = watch::channel(false);
    let brain = cfg.brain.as_ref().map(brain::Brain::new);
    let commands = std::mem::take(&mut cfg.read_commands);
    let afar = tree::Afar::new(&cfg.state_dir, commands, cfg.worker_socket.clone());
    let app = Arc::new(App {
        cfg,
        floor,
        assets,
        hub,
        edit,
        brain,
        feed,
        observed,
        steer: Steer::default(),
        trees: tree::Reader::new(afar),
        numbers,
        tasks: title::Tasks::default(),
        git_metadata: git_metadata::Cache::default(),
        board_lock: Arc::default(),
        pages: Pages::default(),
        shutdown,
        sockets: watch::channel(0).0,
    });
    tokio::spawn(git_metadata::refresh(app.clone()));
    tokio::spawn(title::follow(app.clone()));
    tokio::spawn(number::start(app.clone()));
    if app.brain.is_some() {
        tokio::spawn(brain::follow(app.clone()));
    }
    tokio::spawn(async move {
        tokio::select! {
            _ = term.recv() => {}
            _ = int.recv() => {}
        }
        tracing::info!("shutting down");
        let _ = stop.send(true);
    });
    for listener in std::iter::once(&listener).chain(local_listener.as_ref()) {
        tracing::info!("listening on {}", listener.local_addr()?);
    }
    // `gate` and `api_listener` are both present or both absent: each is `cfg.api`.
    let api = match gate.zip(api_listener) {
        Some((gate, listener)) => Some(api::start(app.clone(), gate, oidc, listener)?),
        None => None,
    };
    let wb = tokio::spawn(websock::serve(app.clone(), web_sock));
    let service = routes::app(app.clone()).into_make_service_with_connect_info::<SocketAddr>();
    let serve = |listener: TcpListener| {
        let graceful = app.clone();
        let service = service.clone();
        let listener = listener.tap_io(|stream| {
            if let Err(error) = stream.set_nodelay(true) {
                tracing::warn!(%error, "could not set TCP_NODELAY on frontend connection");
            }
        });
        async move {
            axum::serve(listener, service)
                .with_graceful_shutdown(async move { graceful.stopped().await })
                .await
        }
    };
    let mut sockets = app.sockets.subscribe();
    let served = async {
        tokio::try_join!(serve(listener), async {
            if let Some(listener) = local_listener {
                serve(listener).await?;
            }
            Ok(())
        })?;
        let _ = sockets.wait_for(|n| *n == 0).await;
        if let Some(api) = api {
            let _ = api.await;
        }
        Ok::<_, std::io::Error>(())
    };
    let outcome = tokio::select! {
        served = served => served.context("server failed"),
        () = async {
            app.stopped().await;
            tokio::time::sleep(SHUTDOWN_GRACE).await;
        } => {
            tracing::warn!("connections still open after the shutdown grace");
            Ok(())
        }
    };
    wb.abort();
    let _ = std::fs::remove_file(&app.cfg.socket);
    outcome
}
