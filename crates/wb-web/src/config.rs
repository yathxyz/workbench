//! `web.json` (design §3.7.1): parsing, validation and the proxy secret.
//!
//! Unknown keys are refused: a misspelt auth key must stop startup, never be ignored.

use std::collections::{BTreeMap, BTreeSet};
use std::io::Read;
use std::net::{IpAddr, SocketAddr};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result, anyhow, ensure};
use axum::http::HeaderName;
use serde::Deserialize;

use crate::api::{Client, Gate, Scope};
use crate::auth::{Access, Floor, LocalLogin};

/// Longest unix socket path, `sun_path` included its terminating NUL.
const SOCKET_PATH_MAX: usize = 108;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Config {
    pub listen: SocketAddr,
    pub public_origin: String,
    #[serde(default, deserialize_with = "wb_proto::policy::deserialize_optional")]
    trusted_proxy: Option<IpAddr>,
    #[serde(default, deserialize_with = "wb_proto::policy::deserialize_optional")]
    proxy_secret_file: Option<PathBuf>,
    #[serde(default, deserialize_with = "wb_proto::policy::deserialize_optional")]
    local_secret_file: Option<PathBuf>,
    /// `web.sock`, for the `wb` CLI.
    #[serde(default, deserialize_with = "explicit_socket")]
    pub socket: PathBuf,
    #[serde(default, deserialize_with = "explicit_socket")]
    pub hub_socket: PathBuf,
    pub state_dir: PathBuf,
    pub web_root: PathBuf,
    pub boards_dir: PathBuf,
    pub notes_dir: PathBuf,
    /// Names the board file; also reported to the frontend.
    pub host: String,
    /// edwind's `edit.sock`. Absent means no edwind: the notes endpoints stay stubs and
    /// `sample` stays off (edwind spec R15.5).
    pub edit_socket: Option<PathBuf>,
    /// edwin-web (the console page, the frame runtime and its Scheme), served at
    /// `/edwin/`. It comes from the same Edwin as the edwind on `editSocket`, so frames
    /// and daemon match. Absent, `/edwin/` is whatever `webRoot` holds under `edwin/`.
    pub edwin_web_root: Option<PathBuf>,
    /// The destinations `POST /api/mv` refuses, shared with edwind (R14.8). Absent
    /// means the built-in list.
    pub refuse_paths: Option<Vec<String>>,
    /// The optional upstream for the browser's Tasks view.
    pub brain: Option<BrainConfig>,
    /// The mesh API (design §3.8.1). Absent means no listener and no registry of
    /// observed sessions.
    pub api: Option<ApiConfig>,
    /// Opens an observed agent's existing terminal through the hub's default shell.
    pub attach_command: Option<String>,
    /// For each other host, the command that sends the files of a session there, to which
    /// the harness and the session are added ([`crate::tree`]).
    #[serde(default)]
    pub read_commands: BTreeMap<String, Vec<String>>,
    /// The socket of the user as whom the hub runs this host's agents: the files of their
    /// sessions come from there ([`crate::tree`]). Absent, they run as this one.
    pub worker_socket: Option<PathBuf>,
    /// Where the queue of this host's heavy commands says who waits and who runs
    /// ([`crate::queue`]).
    pub jobs_dir: Option<PathBuf>,
    /// Where each project that a session leads has a folder with its closing record, and
    /// `open-again.sh` opens such a session again ([`crate::brain`]).
    pub projects_dir: Option<PathBuf>,
    /// The name of the session that coordinates the others and passes on what the owner
    /// said to it ([`crate::observed`]).
    pub coordinator: Option<String>,
    /// The systemd unit that only this session runs in. It is told there of agents that
    /// are stalled ([`crate::steer`]).
    pub coordinator_unit: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ApiConfig {
    /// An address on the mesh interface, never a wildcard.
    pub listen: SocketAddr,
    /// By name, as refusals are logged.
    #[serde(default)]
    pub clients: BTreeMap<String, ApiClient>,
    pub oidc: Option<OidcConfig>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ApiClient {
    /// 64 lowercase hex characters, read at startup.
    pub token_file: PathBuf,
    pub scopes: BTreeSet<Scope>,
    /// The host this client's events are filed under; required with `events`.
    pub host: Option<String>,
    /// The only peer address the token is accepted from.
    pub address: Option<IpAddr>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct OidcConfig {
    #[serde(deserialize_with = "introspection_url")]
    pub introspection_url: reqwest::Url,
    #[serde(default, deserialize_with = "edge_header")]
    pub edge_header: Option<HeaderName>,
    pub clients: BTreeMap<String, OidcClient>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OidcClient {
    pub scope: String,
    pub users: BTreeSet<String>,
    pub scopes: BTreeSet<Scope>,
}

fn introspection_url<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<reqwest::Url, D::Error> {
    const BAD: &str = "introspectionUrl must be HTTPS (or HTTP to localhost or 127.0.0.1), without credentials or fragment";
    let value = String::deserialize(deserializer)?;
    let Some((scheme, rest)) = value.split_once("://") else {
        return Err(serde::de::Error::custom(BAD));
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    // Check the authority before URL normalization (e.g. empty userinfo or IPv4 shorthand).
    let test_http = scheme.eq_ignore_ascii_case("http")
        && authority
            .split(':')
            .next()
            .is_some_and(|host| host == "127.0.0.1" || host.eq_ignore_ascii_case("localhost"));
    if authority.is_empty()
        || authority.contains('@')
        || value.contains(['\\', '#'])
        || value.chars().any(|c| c.is_whitespace() || c.is_control())
        || !(scheme.eq_ignore_ascii_case("https") || test_http)
    {
        return Err(serde::de::Error::custom(BAD));
    }
    reqwest::Url::parse(&value).map_err(|_| serde::de::Error::custom(BAD))
}

fn edge_header<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<HeaderName>, D::Error> {
    Option::<String>::deserialize(deserializer)?
        .map(|s| s.parse().map_err(serde::de::Error::custom))
        .transpose()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct BrainConfig {
    #[serde(deserialize_with = "brain_url")]
    pub url: reqwest::Url,
    /// Its helper `cards`, for flashcards. Absent, there are none here.
    #[serde(default, deserialize_with = "cards_url")]
    pub cards_url: Option<reqwest::Url>,
    pub token_file: PathBuf,
    /// The token that says that the owner has read a closing record, and nothing else.
    pub acknowledge_token_file: Option<PathBuf>,
}

fn brain_url<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<reqwest::Url, D::Error> {
    const MESSAGE: &str = "brain.url and brain.cardsUrl must be absolute HTTP(S) base URLs without credentials, query, or fragment";
    let value = String::deserialize(deserializer)?;
    let Some((scheme, rest)) = value.split_once("://") else {
        return Err(serde::de::Error::custom(MESSAGE));
    };
    // Check before parsing: WHATWG URL parsing can normalize away empty userinfo
    // or repair a missing authority.
    let authority = rest.split('/').next().unwrap_or("");
    if !(scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http"))
        || authority.is_empty()
        || authority.contains('@')
        || value.contains(['\\', '?', '#'])
        || value.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(serde::de::Error::custom(MESSAGE));
    }
    reqwest::Url::parse(&value).map_err(|_| serde::de::Error::custom(MESSAGE))
}

fn cards_url<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<reqwest::Url>, D::Error> {
    brain_url(d).map(Some)
}

// Reserve the empty PathBuf for an omitted socket until the launch mode is known.
fn explicit_socket<'de, D: serde::Deserializer<'de>>(d: D) -> Result<PathBuf, D::Error> {
    let path = PathBuf::deserialize(d)?;
    if path.as_os_str().is_empty() {
        return Err(serde::de::Error::custom("socket path cannot be empty"));
    }
    Ok(path)
}

/// Safe as a bare executable path in the hub shell's `-c` command.
pub fn valid_attach_command(command: &str) -> bool {
    command.len() > 1
        && command.starts_with('/')
        && command
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'+' | b'-'))
}

/// Reads and validates the config at `path` and builds the auth floor from it, and the
/// API's gate when `api` is configured.
pub fn load(path: &Path, local: bool) -> Result<(Config, Floor, Option<Gate>)> {
    let text = std::fs::read(path).with_context(|| format!("cannot read {}", path.display()))?;
    let mut cfg: Config =
        serde_json::from_slice(&text).with_context(|| format!("config {}", path.display()))?;
    for (field, path, served_default) in [
        ("socket", &mut cfg.socket, "/run/workbench-web/web.sock"),
        (
            "hubSocket",
            &mut cfg.hub_socket,
            "/run/workbench-hub/hub.sock",
        ),
    ] {
        if path.as_os_str().is_empty() {
            ensure!(!local, "--local requires {field}");
            *path = served_default.into();
        }
    }
    cfg.validate()?;
    let (expected_origin, expected_host) = if local {
        local_origin(&cfg.public_origin, cfg.listen)?
    } else {
        ensure!(
            cfg.local_secret_file.is_none(),
            "localSecretFile requires --local"
        );
        parse_origin(&cfg.public_origin)?
    };
    let access = match (local, cfg.trusted_proxy, cfg.proxy_secret_file.as_deref()) {
        (false, Some(proxy), Some(path)) => {
            ensure!(
                path.is_absolute(),
                "proxySecretFile must be an absolute path"
            );
            Access::Proxy {
                address: proxy.to_canonical(),
                secret: read_secret(path, "proxy secret")?,
            }
        }
        (false, ..) => anyhow::bail!("trustedProxy and proxySecretFile required without --local"),
        (true, None, None) => {
            ensure!(
                cfg.api.is_none(),
                "--local does not serve the separate api listener"
            );
            let path = cfg
                .local_secret_file
                .as_deref()
                .context("--local requires localSecretFile")?;
            Access::Local(read_local_login(path)?)
        }
        (true, ..) => anyhow::bail!("--local requires omitting trustedProxy and proxySecretFile"),
    };
    let floor = Floor {
        access,
        expected_host,
        expected_origin,
    };
    let gate = cfg.api.as_ref().map(gate).transpose()?;
    Ok((cfg, floor, gate))
}

// Only browser-resolvable loopback addresses can serve the launcher's fresh .localhost site.
// Check the literal spelling, not a DNS result or a URL parser's normalisation of another host.
fn local_origin(origin: &str, listen: SocketAddr) -> Result<(String, String)> {
    ensure!(
        match listen {
            SocketAddr::V4(v4) => *v4.ip() == std::net::Ipv4Addr::LOCALHOST,
            SocketAddr::V6(v6) => v6.ip().is_loopback() && v6.scope_id() == 0,
        },
        "--local requires listen on 127.0.0.1 or ::1"
    );
    let bad =
        "--local publicOrigin must be the launcher's HTTP .localhost origin on the listen port";
    let authority = origin.strip_prefix("http://").context(bad)?;
    let host = if listen.port() == 80 {
        authority
    } else {
        ensure!(listen.port() != 0, "{bad}");
        authority
            .strip_suffix(&format!(":{}", listen.port()))
            .context(bad)?
    };
    let label = host
        .strip_prefix("wb-")
        .and_then(|s| s.strip_suffix(".localhost"))
        .context(bad)?;
    ensure!(label.len() == 32 && lower_hex(label.as_bytes()), "{bad}");
    Ok((origin.to_owned(), authority.to_owned()))
}

fn lower_hex(bytes: &[u8]) -> bool {
    bytes.iter().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn private_login_permissions(mode: u32) -> bool {
    mode & 0o7777 == 0o600
}

fn read_local_login(path: &Path) -> Result<LocalLogin> {
    use rustix::fs::{FlockOperation, Mode, OFlags, flock, open};

    ensure!(
        path.is_absolute(),
        "localSecretFile must be an absolute path"
    );
    // Validate the open descriptor, not a prior path lookup. NONBLOCK also makes a
    // mistakenly configured FIFO fail promptly, before any read.
    let flags = OFlags::RDWR | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK;
    let mut file =
        std::fs::File::from(open(path, flags, Mode::empty()).context("open localSecretFile")?);
    flock(&file, FlockOperation::NonBlockingLockExclusive).context("claim localSecretFile")?;
    let meta = file.metadata()?;
    ensure!(
        meta.is_file()
            && meta.uid() == rustix::process::geteuid().as_raw()
            && private_login_permissions(meta.mode()),
        "localSecretFile must be a regular file owned by the current user with mode 0600"
    );
    ensure!(
        meta.len() != 0,
        "localSecretFile already consumed; supply a fresh credential pair"
    );
    let mut raw = [0; 130];
    let malformed =
        "localSecretFile must contain two distinct newline-terminated lowercase 64-hex secrets";
    ensure!(meta.len() == raw.len() as u64, "{malformed}");
    file.read_exact(&mut raw).context(malformed)?;
    let (bootstrap, rest) = raw.split_first_chunk::<64>().unwrap();
    let (session, end) = rest[1..].split_first_chunk::<64>().unwrap();
    ensure!(
        rest[0] == b'\n'
            && end == b"\n"
            && lower_hex(bootstrap)
            && lower_hex(session)
            && bootstrap != session
            && file.read(&mut [0])? == 0,
        "{malformed}"
    );
    // Keep the claim through truncation. Consume this inode, not a path that
    // may already name a freshly provisioned credential file.
    file.set_len(0).context("consume localSecretFile")?;
    file.sync_all().context("flush consumed localSecretFile")?;
    Ok(LocalLogin::new(*bootstrap, *session))
}

/// Reads every client's token. Two clients with one token are refused: a request
/// would match both.
fn gate(api: &ApiConfig) -> Result<Gate> {
    let mut clients = Vec::new();
    for (name, c) in &api.clients {
        let token = read_secret(&c.token_file, &format!("api client {name}: token"))?;
        ensure!(
            clients
                .iter()
                .all(|other: &Arc<Client>| other.token != token),
            "api client {name}: its token is also another client's"
        );
        clients.push(Arc::new(Client {
            name: name.clone(),
            token,
            scopes: c.scopes.clone(),
            host: c.host.clone(),
            address: c.address.map(|a| a.to_canonical()),
        }));
    }
    Ok(Gate { clients })
}

impl Config {
    fn validate(&self) -> Result<()> {
        let paths = [
            ("socket", &self.socket),
            ("hubSocket", &self.hub_socket),
            ("stateDir", &self.state_dir),
            ("webRoot", &self.web_root),
            ("boardsDir", &self.boards_dir),
            ("notesDir", &self.notes_dir),
        ];
        for (key, path) in paths {
            ensure!(path.is_absolute(), "{key} must be an absolute path");
        }
        if let Some(edit) = &self.edit_socket {
            ensure!(edit.is_absolute(), "editSocket must be an absolute path");
        }
        if let Some(worker) = &self.worker_socket {
            ensure!(
                worker.is_absolute(),
                "workerSocket must be an absolute path"
            );
        }
        if let Some(root) = &self.edwin_web_root {
            ensure!(root.is_absolute(), "edwinWebRoot must be an absolute path");
        }
        if let Some(dir) = &self.jobs_dir {
            ensure!(dir.is_absolute(), "jobsDir must be an absolute path");
        }
        if let Some(dir) = &self.projects_dir {
            ensure!(dir.is_absolute(), "projectsDir must be an absolute path");
        }
        if let Some(name) = &self.coordinator {
            ensure!(!name.trim().is_empty(), "coordinator must be a name");
        }
        if let Some(unit) = &self.coordinator_unit {
            let named = !unit.is_empty() && !unit.contains(|c: char| c == '/' || c.is_whitespace());
            ensure!(named, "coordinatorUnit must be the name of a systemd unit");
        }
        if let Some(command) = &self.attach_command {
            ensure!(
                valid_attach_command(command),
                "attachCommand must match ^/[A-Za-z0-9._/+-]+$"
            );
        }
        for (host, command) in &self.read_commands {
            ensure!(
                valid_host(host) && *host != self.host,
                "readCommands: a host must match [A-Za-z0-9][A-Za-z0-9._-]* and differ from host"
            );
            ensure!(
                command
                    .first()
                    .is_some_and(|program| program.starts_with('/'))
                    && !command.iter().any(|arg| arg.contains('\0')),
                "readCommands.{host} must begin with an absolute path and not contain NUL"
            );
        }
        let sockets = [
            ("socket", Some(&self.socket)),
            ("hubSocket", Some(&self.hub_socket)),
            ("editSocket", self.edit_socket.as_ref()),
            ("workerSocket", self.worker_socket.as_ref()),
        ];
        for (key, path) in sockets {
            ensure!(
                path.is_none_or(|p| p.as_os_str().len() < SOCKET_PATH_MAX),
                "{key} must be shorter than {SOCKET_PATH_MAX} bytes"
            );
        }
        for (i, (a, pa)) in sockets.iter().enumerate() {
            for (b, pb) in &sockets[i + 1..] {
                ensure!(
                    pa.is_none() || pa != pb,
                    "{a} and {b} must be different paths"
                );
            }
        }
        ensure!(
            valid_host(&self.host),
            "host must match [A-Za-z0-9][A-Za-z0-9._-]*"
        );
        if let Some(brain) = &self.brain {
            ensure!(
                brain.token_file.is_absolute(),
                "brain.tokenFile must be an absolute path"
            );
            ensure!(
                brain.acknowledge_token_file.iter().all(|p| p.is_absolute()),
                "brain.acknowledgeTokenFile must be an absolute path"
            );
        }
        if let Some(api) = &self.api {
            ensure!(
                !api.listen.ip().is_unspecified(),
                "api.listen must not be a wildcard address"
            );
            ensure!(
                api.listen != self.listen,
                "api.listen must differ from listen"
            );
            ensure!(
                !api.clients.is_empty() || api.oidc.is_some(),
                "api needs static clients or oidc"
            );
            if let Some(oidc) = &api.oidc {
                ensure!(
                    !oidc.clients.is_empty(),
                    "api.oidc.clients must name a client"
                );
                for (id, c) in &oidc.clients {
                    ensure!(!id.is_empty(), "api.oidc client id must not be empty");
                    // scope-token, RFC 6749 §3.3.
                    ensure!(
                        !c.scope.is_empty()
                            && c.scope
                                .bytes()
                                .all(|b| matches!(b, b'!' | b'#'..=b'[' | b']'..=b'~')),
                        "api.oidc client {id}: scope must be a single OAuth scope"
                    );
                    ensure!(
                        !c.users.is_empty() && c.users.iter().all(|u| !u.is_empty()),
                        "api.oidc client {id}: users must list non-empty usernames"
                    );
                    ensure!(
                        !c.scopes.is_empty() && !c.scopes.contains(&Scope::Events),
                        "api.oidc client {id}: scopes must grant read or control, never events"
                    );
                }
            }
            for (name, c) in &api.clients {
                ensure!(
                    (1..=32).contains(&name.len())
                        && name
                            .bytes()
                            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'),
                    "api client names must match ^[a-z0-9-]{{1,32}}$"
                );
                ensure!(
                    c.token_file.is_absolute(),
                    "api client {name}: tokenFile must be an absolute path"
                );
                ensure!(
                    !c.scopes.is_empty(),
                    "api client {name}: scopes must name a scope"
                );
                ensure!(
                    c.host.is_some() || !c.scopes.contains(&Scope::Events),
                    "api client {name}: the events scope needs a host"
                );
                ensure!(
                    c.host.as_deref().is_none_or(valid_host),
                    "api client {name}: host must match [A-Za-z0-9][A-Za-z0-9._-]*"
                );
            }
        }
        for path in self.refuse_paths.iter().flatten() {
            ensure!(
                path.starts_with('/') || path == "~" || path.starts_with("~/"),
                "refusePaths entries must be absolute paths or start with ~/"
            );
        }
        Ok(())
    }
}

/// A host name usable as a file name: no separators, no leading dot.
fn valid_host(host: &str) -> bool {
    host.bytes()
        .next()
        .is_some_and(|b| b.is_ascii_alphanumeric())
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Splits `publicOrigin` into the `Origin` and `Host` values a browser sends for it:
/// lowercase `scheme://authority`, and the authority alone.
fn parse_origin(origin: &str) -> Result<(String, String)> {
    let bad = |why: &str| anyhow!("publicOrigin {origin:?}: {why}");
    let (scheme, rest) = origin
        .split_once("://")
        .ok_or_else(|| bad("expected scheme://host"))?;
    let scheme = scheme.to_ascii_lowercase();
    let default_port = match scheme.as_str() {
        "https" => 443,
        "http" => 80,
        _ => return Err(bad("the scheme must be http or https")),
    };
    let authority = rest.strip_suffix('/').unwrap_or(rest);
    ensure!(
        !authority.is_empty()
            && !authority.contains(['/', '\\', '@', '?', '#', '%'])
            && !authority
                .chars()
                .any(|c| c.is_whitespace() || c.is_control()),
        bad("expected only a host and an optional port, with no path, query, fragment or user")
    );
    let port = if let Some(bracketed) = authority.strip_prefix('[') {
        let (_, after) = bracketed.split_once(']').ok_or_else(|| bad("unclosed ["))?;
        if after.is_empty() {
            None
        } else {
            Some(after.strip_prefix(':').ok_or_else(|| bad("bad port"))?)
        }
    } else {
        authority.split_once(':').map(|(_, port)| port)
    };
    if let Some(port) = port {
        let n = port
            .parse::<u16>()
            .ok()
            .filter(|n| *n != 0 && n.to_string() == port)
            .ok_or_else(|| bad("bad port"))?;
        ensure!(
            n != default_port,
            bad("remove the default port; browsers never send it")
        );
    }
    // Compare requests strictly against the browser's spelling, not alternative
    // spellings in configuration (e.g. expanded IPv6 or an international name).
    let url = reqwest::Url::parse(origin).map_err(|_| bad("bad host"))?;
    let origin = url.origin().ascii_serialization();
    let host = origin[scheme.len() + 3..].to_owned();
    Ok((origin, host))
}

/// A secret is 64 lowercase hex characters; trailing whitespace is ignored. `what` names
/// it in errors, which never include the file's content.
fn read_secret(path: &Path, what: &str) -> Result<Box<[u8]>> {
    let raw = std::fs::read(path)
        .with_context(|| format!("cannot read {what} file {}", path.display()))?;
    let secret = raw.trim_ascii_end();
    ensure!(
        secret.len() == 64 && lower_hex(secret),
        "{what} file {} malformed",
        path.display()
    );
    Ok(secret.into())
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    const SECRET: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    const LOCAL_NAME: &str = "wb-00112233445566778899aabbccddeeff.localhost";

    struct Fixture {
        dir: tempfile::TempDir,
        cfg: Value,
    }

    impl Fixture {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let secret = dir.path().join("secret");
            std::fs::write(&secret, format!("{SECRET}\n")).unwrap();
            let cfg = json!({
                "listen": "127.0.0.1:8090",
                "publicOrigin": "https://wb.example.org",
                "trustedProxy": "192.0.2.1",
                "proxySecretFile": secret,
                "stateDir": "/home/alice/.local/state/workbench/web",
                "webRoot": "/srv/workbench-web",
                "boardsDir": "/home/alice/boards",
                "notesDir": "/home/alice/notes",
                "host": "box1",
            });
            Fixture { dir, cfg }
        }
        fn make_local(&mut self) {
            use std::os::unix::fs::PermissionsExt;

            self.cfg.as_object_mut().unwrap().remove("trustedProxy");
            self.cfg.as_object_mut().unwrap().remove("proxySecretFile");
            self.cfg["publicOrigin"] = json!(format!("http://{LOCAL_NAME}:8090"));
            self.cfg["socket"] = json!(self.dir.path().join("web.sock"));
            self.cfg["hubSocket"] = json!(self.dir.path().join("hub.sock"));
            let path = self.dir.path().join("login");
            std::fs::write(&path, format!("{SECRET}\n{TOKEN}\n")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
            self.cfg["localSecretFile"] = json!(path);
        }

        fn load(&self) -> Result<(Config, Floor, Option<Gate>)> {
            self.load_mode(false)
        }

        fn load_mode(&self, local: bool) -> Result<(Config, Floor, Option<Gate>)> {
            let path = self.dir.path().join("web.json");
            std::fs::write(&path, self.cfg.to_string()).unwrap();
            load(&path, local)
        }

        fn secret(&self, content: &str) -> &Self {
            std::fs::write(self.dir.path().join("secret"), content).unwrap();
            self
        }
    }

    #[test]
    fn a_complete_config_loads() {
        let (cfg, floor, _) = Fixture::new().load().unwrap();
        assert_eq!(cfg.hub_socket, Path::new("/run/workbench-hub/hub.sock"));
        assert!(cfg.edit_socket.is_none());
        assert!(cfg.refuse_paths.is_none());
        assert!(cfg.attach_command.is_none());
        assert_eq!(floor.expected_origin, "https://wb.example.org");
        assert_eq!(floor.expected_host, "wb.example.org");
        let Access::Proxy { secret, .. } = floor.access else {
            panic!("expected proxy authentication");
        };
        assert_eq!(&*secret, SECRET.as_bytes());
    }

    #[test]
    fn attach_command_is_an_optional_safe_absolute_path() {
        for command in [
            Value::Null,
            json!("/run/current-system/sw/bin/attach-agent"),
            json!("/nix/store/abc-attach+agent_1.0/bin/attach"),
        ] {
            let mut f = Fixture::new();
            f.cfg["attachCommand"] = command.clone();
            let (cfg, _, _) = f.load().unwrap();
            assert_eq!(cfg.attach_command.as_deref(), command.as_str());
        }
        for command in [
            json!("attach-agent"),
            json!("/"),
            json!(""),
            json!("/a b"),
            json!("/a;id"),
            json!("/a\nid"),
            json!("/a'"),
            json!("/a$HOME"),
            json!("/a:cmd"),
            json!("/é"),
            json!(["/a"]),
            json!(true),
        ] {
            let mut f = Fixture::new();
            f.cfg["attachCommand"] = command.clone();
            assert!(f.load().is_err(), "{command}");
        }
    }

    #[test]
    fn read_commands_are_absolute_and_of_other_hosts() {
        let load = |commands: Value| {
            let mut f = Fixture::new();
            f.cfg["readCommands"] = commands;
            f.load().map(|(cfg, _, _)| cfg.read_commands)
        };
        let ssh = ["/run/current-system/sw/bin/ssh", "-C", "box2", "read"];
        assert_eq!(load(json!({"box2": ssh})).unwrap()["box2"], ssh);
        assert!(load(json!({})).unwrap().is_empty());
        for wrong in [
            json!({"box1": ssh}),
            json!({"../box2": ssh}),
            json!({"": ssh}),
            json!({"box2": []}),
            json!({"box2": ["ssh"]}),
            json!({"box2": ["/bin/ssh", "a\0b"]}),
            json!({"box2": "/bin/ssh"}),
        ] {
            assert!(load(wrong.clone()).is_err(), "{wrong}");
        }
    }

    #[test]
    fn the_workers_socket_is_absolute_and_no_other_socket() {
        let load = |socket: Value| {
            let mut f = Fixture::new();
            f.cfg["workerSocket"] = socket;
            f.load().map(|(cfg, _, _)| cfg.worker_socket)
        };
        let socket = "/run/workbench-worker/agent.sock";
        assert_eq!(load(json!(socket)).unwrap(), Some(socket.into()));
        assert!(load(json!("agent.sock")).is_err());
        assert!(load(json!("/run/workbench-hub/hub.sock")).is_err());
    }

    #[test]
    fn an_ipv4_mapped_trusted_proxy_is_canonicalised() {
        let mut f = Fixture::new();
        f.cfg["trustedProxy"] = json!("::ffff:192.0.2.1");
        let (_, floor, _) = f.load().unwrap();
        let Access::Proxy { address, .. } = floor.access else {
            panic!("expected proxy authentication");
        };
        assert_eq!(address, "192.0.2.1".parse::<IpAddr>().unwrap());
    }

    #[test]
    fn missing_required_keys_fail() {
        for key in ["listen", "publicOrigin", "trustedProxy", "proxySecretFile"] {
            let mut f = Fixture::new();
            f.cfg.as_object_mut().unwrap().remove(key);
            assert!(f.load().is_err(), "{key}");
        }
    }

    #[test]
    fn local_needs_both_socket_paths_explicitly() {
        for missing in ["socket", "hubSocket"] {
            let mut f = Fixture::new();
            f.make_local();
            f.cfg.as_object_mut().unwrap().remove(missing);
            assert!(f.load_mode(true).is_err(), "omitting {missing}");
        }
    }

    #[test]
    fn local_requires_opt_in_and_matching_loopback_http_origin() {
        let mut f = Fixture::new();
        f.make_local();
        f.cfg["trustedProxy"] = json!("127.0.0.1");
        f.cfg["proxySecretFile"] = json!(f.dir.path().join("secret"));
        assert!(f.load().is_err(), "served mode refuses local credentials");
        assert!(
            f.load_mode(true).is_err(),
            "proxy config cannot be downgraded"
        );
        f.cfg.as_object_mut().unwrap().remove("trustedProxy");
        assert!(f.load_mode(true).is_err(), "partial proxy config");
        f.cfg.as_object_mut().unwrap().remove("proxySecretFile");
        assert!(f.load().is_err(), "no implicit local mode on loopback");
        let origin = format!("http://{LOCAL_NAME}:8090");
        let default_port = format!("http://{LOCAL_NAME}");
        for (listen, origin, allowed) in [
            ("127.0.0.1:8090", origin.as_str(), true),
            ("[::1]:80", &default_port, true),
            ("0.0.0.0:8090", &origin, false),
            ("[::]:8090", &origin, false),
            ("192.0.2.1:8090", &origin, false),
            ("127.0.0.2:8090", &origin, false),
            ("127.0.0.1:8091", &origin, false),
            ("127.0.0.1:8090", "http://127.0.0.1:8090", false),
            (
                "127.0.0.1:8090",
                "http://wb-00112233445566778899aabbccddeeff.example:8090",
                false,
            ),
            (
                "127.0.0.1:8090",
                "http://wb-ABCDEF0123456789abcdef0123456789.localhost:8090",
                false,
            ),
            ("127.0.0.1:8090", "http://wb-123.localhost:8090", false),
            ("127.0.0.1:8090", "http://*.localhost:8090", false),
            ("127.0.0.1:8090", "http://localhost:8090", false),
            (
                "127.0.0.1:8090",
                "https://wb-00112233445566778899aabbccddeeff.localhost:8090",
                false,
            ),
            ("127.0.0.1:0", &default_port, false),
        ] {
            if allowed {
                f.make_local();
            }
            f.cfg["listen"] = json!(listen);
            f.cfg["publicOrigin"] = json!(origin);
            assert_eq!(f.load_mode(true).is_ok(), allowed, "{listen} {origin}");
        }
    }

    #[test]
    fn served_socket_defaults_apply_only_to_missing_fields() {
        for field in ["socket", "hubSocket"] {
            let mut f = Fixture::new();
            for bad in [json!(""), Value::Null] {
                f.cfg[field] = bad;
                assert!(f.load().is_err(), "{field}");
            }
        }
    }

    #[test]
    fn local_never_binds_a_separate_api_listener() {
        let mut f = with_api();
        f.make_local();
        assert!(f.load_mode(true).is_err());
        f.cfg["api"]["listen"] = json!("127.0.0.1:8091");
        assert!(f.load_mode(true).is_err());
    }

    #[test]
    fn local_credentials_must_be_private_regular_and_exactly_two_independent_keys() {
        use std::os::unix::fs::{PermissionsExt, symlink};

        let mut f = Fixture::new();
        f.make_local();
        let path = f.dir.path().join("login");
        // The build sandbox intentionally forbids chmod(S_ISUID), even on our own file.
        assert!(!private_login_permissions(0o4600));
        for mode in [0o640, 0o604, 0o700] {
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).unwrap();
            assert!(f.load_mode(true).is_err(), "mode {mode:o}");
        }
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let link = f.dir.path().join("link");
        symlink(&path, &link).unwrap();
        for value in [
            json!(link),
            json!(f.dir.path()),
            json!("login"),
            Value::Null,
        ] {
            f.cfg["localSecretFile"] = value;
            assert!(f.load_mode(true).is_err());
        }
        f.cfg.as_object_mut().unwrap().remove("localSecretFile");
        assert!(f.load_mode(true).is_err());
        f.cfg["localSecretFile"] = json!(path);
        for contents in [
            format!("{SECRET}\n{SECRET}\n"),
            format!("{SECRET}\n{TOKEN}"),
            format!("{SECRET}\n{TOKEN}\n\n"),
            format!("{SECRET} {TOKEN}\n"),
            format!("{}\n{TOKEN}\n", SECRET.to_ascii_uppercase()),
            format!("{SECRET}\n{}\n", "z".repeat(64)),
        ] {
            std::fs::write(&path, contents).unwrap();
            let err = format!("{:#}", f.load_mode(true).err().unwrap());
            assert!(
                err.contains("localSecretFile") && !err.contains(SECRET) && !err.contains(TOKEN)
            );
        }
    }

    #[test]
    fn a_local_credential_file_admits_only_one_start() {
        let mut f = Fixture::new();
        f.make_local();
        let path = f.dir.path().join("web.json");
        std::fs::write(&path, f.cfg.to_string()).unwrap();
        let barrier = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            let start = || {
                barrier.wait();
                load(&path, true).is_ok()
            };
            let peer = scope.spawn(start);
            assert_ne!(start(), peer.join().unwrap());
        });
        assert!(
            load(&path, true)
                .err()
                .unwrap()
                .to_string()
                .contains("already consumed")
        );
        let fresh = format!("{}\n{}\n", "c".repeat(64), "d".repeat(64));
        std::fs::write(f.dir.path().join("login"), fresh).unwrap();
        assert!(load(&path, true).is_ok());
    }

    #[test]
    fn unknown_keys_fail_and_so_does_the_removed_sample_key() {
        let mut f = Fixture::new();
        f.cfg["origins"] = json!("*");
        assert!(f.load().is_err());
        // `sample` moved to edit.json (edwind spec R15.6); an old config must say so.
        let mut f = Fixture::new();
        f.cfg["sample"] = json!({"apiKeyFile": "/k", "baseUrl": "https://api.example.org"});
        let err = format!("{:#}", f.load().err().unwrap());
        assert!(err.contains("unknown field `sample`"), "{err}");
        let mut f = Fixture::new();
        f.cfg["sample"] = Value::Null;
        assert!(f.load().is_err());
    }

    #[test]
    fn the_sockets_must_differ() {
        for (key, other) in [
            ("hubSocket", "socket"),
            ("editSocket", "socket"),
            ("editSocket", "hubSocket"),
        ] {
            let mut f = Fixture::new();
            f.cfg[key] = json!("/run/workbench/one.sock");
            f.cfg[other] = json!("/run/workbench/one.sock");
            let err = format!("{:#}", f.load().err().unwrap());
            assert!(
                err.contains("must be different paths"),
                "{key} {other}: {err}"
            );
        }
    }

    #[test]
    fn edit_socket_and_refuse_paths_load() {
        let mut f = Fixture::new();
        f.cfg["editSocket"] = json!("/run/edwind/edit.sock");
        f.cfg["refusePaths"] = json!(["/home/alice/.ssh", "~/.config/systemd"]);
        let (cfg, _, _) = f.load().unwrap();
        assert_eq!(
            cfg.edit_socket.as_deref(),
            Some(Path::new("/run/edwind/edit.sock"))
        );
        assert_eq!(
            cfg.refuse_paths.as_deref(),
            Some(
                &[
                    "/home/alice/.ssh".to_owned(),
                    "~/.config/systemd".to_owned()
                ][..]
            )
        );
        let mut f = Fixture::new();
        f.cfg["editSocket"] = Value::Null;
        f.cfg["refusePaths"] = Value::Null;
        let (cfg, _, _) = f.load().unwrap();
        assert!(cfg.edit_socket.is_none());
        assert!(cfg.refuse_paths.is_none());
    }

    #[test]
    fn edit_socket_must_be_an_absolute_short_path() {
        let mut f = Fixture::new();
        f.cfg["editSocket"] = json!("run/edit.sock");
        assert!(f.load().is_err());
        f.cfg["editSocket"] = json!(format!("/{}", "s".repeat(120)));
        assert!(f.load().is_err());
    }

    #[test]
    fn refuse_paths_must_be_absolute_or_under_home() {
        for bad in [json!(["relative/dir"]), json!("/x"), json!([1])] {
            let mut f = Fixture::new();
            f.cfg["refusePaths"] = bad.clone();
            assert!(f.load().is_err(), "{bad}");
        }
    }

    #[test]
    fn malformed_secrets_fail_without_echoing_the_value() {
        let f = Fixture::new();
        for bad in [
            &SECRET[1..],
            &SECRET.to_uppercase(),
            &SECRET.replace('a', "g"),
            "",
        ] {
            let err = f.secret(bad).load().err().unwrap().to_string();
            assert!(err.contains("malformed"), "{err}");
            assert!(bad.len() < 8 || !err.contains(&bad[..8]));
        }
        std::fs::remove_file(f.dir.path().join("secret")).unwrap();
        assert!(f.load().is_err());
    }

    #[test]
    fn trailing_whitespace_in_the_secret_is_stripped() {
        let f = Fixture::new();
        f.secret(&format!("{SECRET} \r\n\t"));
        assert!(f.load().is_ok());
    }

    #[test]
    fn public_origin_rules() {
        let ok = [
            (
                "https://wb.example.org/",
                "https://wb.example.org",
                "wb.example.org",
            ),
            (
                "HTTPS://WB.Example.org",
                "https://wb.example.org",
                "wb.example.org",
            ),
            (
                "http://127.0.0.1:8443",
                "http://127.0.0.1:8443",
                "127.0.0.1:8443",
            ),
            ("http://[::1]:8080", "http://[::1]:8080", "[::1]:8080"),
            (
                "https://[2001:0DB8:0:0:0:0:0:1]:8443",
                "https://[2001:db8::1]:8443",
                "[2001:db8::1]:8443",
            ),
            (
                "https://bücher.example",
                "https://xn--bcher-kva.example",
                "xn--bcher-kva.example",
            ),
        ];
        for (input, origin, host) in ok {
            assert_eq!(
                parse_origin(input).unwrap(),
                (origin.into(), host.into()),
                "{input}"
            );
        }
        let bad = [
            "wb.example.org",
            "ftp://wb.example.org",
            "https://",
            "https://wb.example.org/app",
            "https://wb.example.org?x",
            "https://wb.example.org#x",
            "https://alice@wb.example.org",
            "https://wb.example.org:443",
            "http://wb.example.org:80",
            "https://wb.example.org:0443",
            "https://wb.example.org:99999",
            "https://wb.example.org:",
            "http://[::1",
            "http://a[b",
        ];
        for input in bad {
            assert!(parse_origin(input).is_err(), "{input}");
        }
    }

    #[test]
    fn relative_paths_and_odd_hosts_fail() {
        let mut f = Fixture::new();
        f.cfg["boardsDir"] = json!("boards");
        assert!(f.load().is_err());
        for host in ["", ".hidden", "a/b", ".."] {
            let mut f = Fixture::new();
            f.cfg["host"] = json!(host);
            assert!(f.load().is_err(), "{host}");
        }
        let mut f = Fixture::new();
        f.cfg["hubSocket"] = json!(format!("/{}", "s".repeat(120)));
        assert!(f.load().is_err());
    }
    /// A fixture with an `api` of one client, whose token file holds `TOKEN`.
    fn with_api() -> Fixture {
        let mut f = Fixture::new();
        let token = f.dir.path().join("token");
        std::fs::write(&token, format!("{TOKEN}\n")).unwrap();
        f.cfg["api"] = json!({
            "listen": "198.51.100.2:8091",
            "clients": {
                "devbox-agents": {
                    "tokenFile": token,
                    "scopes": ["events"],
                    "host": "devbox",
                    "address": "::ffff:198.51.100.2",
                },
            },
        });
        f
    }

    const TOKEN: &str = "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100";

    #[test]
    fn an_api_loads_its_clients() {
        let (cfg, _, gate) = Fixture::new().load().unwrap();
        assert!(cfg.api.is_none() && gate.is_none());

        let (cfg, _, gate) = with_api().load().unwrap();
        assert_eq!(
            cfg.api.unwrap().listen,
            "198.51.100.2:8091".parse().unwrap()
        );
        let clients = gate.unwrap().clients;
        assert_eq!(clients.len(), 1);
        let client = &clients[0];
        assert_eq!(client.name, "devbox-agents");
        assert_eq!(&*client.token, TOKEN.as_bytes());
        assert_eq!(client.scopes, [Scope::Events].into());
        assert_eq!(client.host.as_deref(), Some("devbox"));
        // An IPv4-mapped address is its IPv4 address, as a peer's is.
        assert_eq!(client.address, Some("198.51.100.2".parse().unwrap()));
    }

    #[test]
    fn a_bad_api_fails() {
        // (what, the edit)
        type Edit = fn(&mut Value);
        let bad: [(&str, Edit); 14] = [
            ("a wildcard listen", |api| {
                api["listen"] = json!("0.0.0.0:8091")
            }),
            ("an IPv6 wildcard listen", |api| {
                api["listen"] = json!("[::]:8091")
            }),
            ("the browser's listen", |api| {
                api["listen"] = json!("127.0.0.1:8090")
            }),
            ("no clients", |api| api["clients"] = json!({})),
            ("an unknown key", |api| api["cors"] = json!("*")),
            ("an unknown client key", |api| {
                api["clients"]["devbox-agents"]["token"] = json!("x");
            }),
            ("a relative token file", |api| {
                api["clients"]["devbox-agents"]["tokenFile"] = json!("token");
            }),
            ("a missing token file", |api| {
                api["clients"]["devbox-agents"]["tokenFile"] = json!("/nonexistent/token");
            }),
            ("no scopes", |api| {
                api["clients"]["devbox-agents"]["scopes"] = json!([])
            }),
            ("an unknown scope", |api| {
                api["clients"]["devbox-agents"]["scopes"] = json!(["events", "admin"]);
            }),
            ("events without a host", |api| {
                api["clients"]["devbox-agents"]
                    .as_object_mut()
                    .unwrap()
                    .remove("host");
            }),
            ("a bad host", |api| {
                api["clients"]["devbox-agents"]["host"] = json!("a/b")
            }),
            ("a bad address", |api| {
                api["clients"]["devbox-agents"]["address"] = json!("devbox");
            }),
            ("a bad client name", |api| {
                let client = api["clients"]["devbox-agents"].clone();
                api["clients"] = json!({"Devbox": client});
            }),
        ];
        for (what, edit) in bad {
            let mut f = with_api();
            edit(&mut f.cfg["api"]);
            assert!(f.load().is_err(), "{what}");
        }
        for name in ["", "a_b", &"a".repeat(33)] {
            let mut f = with_api();
            let client = f.cfg["api"]["clients"]["devbox-agents"].clone();
            f.cfg["api"]["clients"] = json!({name: client});
            assert!(f.load().is_err(), "{name:?}");
        }
    }

    #[test]
    fn oidc_only_needs_a_safe_endpoint_and_a_caller_policy() {
        let mut f = Fixture::new();
        let oidc = json!({
            "introspectionUrl": "https://id.example.org/oauth2/token/introspect",
            "clients": {"mobile": {"scope": "workbench", "users": ["alice"], "scopes": ["read"]}}
        });
        f.cfg["api"] = json!({"listen": "127.0.0.1:8091", "oidc": oidc});
        assert!(f.load().is_ok());
        for (field, bad) in [
            ("introspectionUrl", json!("http://127.0.0.1.example.org/")),
            (
                "introspectionUrl",
                json!("http://127.0.0.1@id.example.org/"),
            ),
            (
                "introspectionUrl",
                json!("https://user:pass@id.example.org/"),
            ),
            (
                "introspectionUrl",
                json!("https://id.example.org/#fragment"),
            ),
            ("edgeHeader", json!("not a header")),
            ("clients", json!({})),
        ] {
            f.cfg["api"]["oidc"] = oidc.clone();
            f.cfg["api"]["oidc"][field] = bad;
            assert!(f.load().is_err(), "{field}");
        }
        for (field, bad) in [
            ("scope", json!("workbench read")),
            ("users", json!([])),
            ("users", json!([""])),
            ("scopes", json!(["events"])),
            ("scopes", json!([])),
        ] {
            f.cfg["api"]["oidc"] = oidc.clone();
            f.cfg["api"]["oidc"]["clients"]["mobile"][field] = bad;
            assert!(f.load().is_err(), "{field}");
        }
    }

    #[test]
    fn api_tokens_are_checked_and_never_echoed() {
        // Two clients with one token.
        let mut f = with_api();
        let mut second = f.cfg["api"]["clients"]["devbox-agents"].clone();
        second["scopes"] = json!(["read"]);
        f.cfg["api"]["clients"]["owner"] = second;
        let err = format!("{:#}", f.load().err().unwrap());
        assert!(err.contains("also another client's"), "{err}");
        assert!(!err.contains(TOKEN), "{err}");

        // A malformed token file.
        let f = with_api();
        let bad = "FFEEDDCCBBAA99887766554433221100FFEEDDCCBBAA99887766554433221100";
        std::fs::write(f.dir.path().join("token"), bad).unwrap();
        let err = format!("{:#}", f.load().err().unwrap());
        assert!(
            err.contains("api client devbox-agents: token file"),
            "{err}"
        );
        assert!(err.contains("malformed") && !err.contains(bad), "{err}");
    }
}
