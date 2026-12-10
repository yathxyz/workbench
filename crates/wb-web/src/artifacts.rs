//! Artifact versions and per-node db (design §3.5.5, M5-W3). Paths are relative to
//! `/api`.
//!
//! An artifact node's pages live in `<stateDir>/artifacts/<node>/`:
//! - `meta.json`: `{head, versions: [{sha, at}], capabilities}`, the newest version last;
//! - `v/<sha>.json`: one version's content and approved dependency bytes, named by
//!   its full SHA-256 digest;
//! - `db.json`: the page's document store, as the frontend PUTs it.
//!
//! There is no second origin: the frontend renders the head in an opaque-origin
//! `srcdoc` frame (fix 6), so `url` is always `null`. A PUT that names the head it
//! replaces (`ifMatch`, `null` for none) and finds another is 409
//! `{error: {code: "conflict", message, head}}`; a PUT without `ifMatch` replaces
//! whatever is there. The check and the write happen under one lock. Nothing deletes
//! an artifact's directory: a removed card may come back with an undo or another
//! board (as with blobs).

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::{DefaultBodyLimit, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256, Sha384, Sha512};
use tokio::sync::Mutex;

use crate::AppState;
use crate::http::{ApiError, ApiQuery, Body, Param, not_found};
use crate::util::{atomic_create, atomic_write, sanitize_sid};

/// The largest artifact or db PUT, in bytes (the board's cap).
pub const ARTIFACT_MAX: usize = 32 << 20;
/// Versions kept per artifact; older ones are removed from disk.
pub const VERSIONS_KEPT: usize = 30;
/// The longest file path inside a files artifact.
const FILE_PATH_MAX: usize = 256;
const PIN_MAX: usize = 1 << 20;
const PINS_MAX: usize = 8; // Also bounds the combined decoded size to 8 MiB.

/// Serialises artifact writes (including legacy upgrades) and db writes.
static LOCK: Mutex<()> = Mutex::const_new(());

pub fn routes() -> Router<AppState> {
    Router::new()
        // Deleting artifacts is a removed feature (design §3.5.5), not a wrong method.
        .route(
            "/artifact/{node}",
            get(get_artifact)
                .put(put_artifact)
                .delete(not_found)
                .layer(DefaultBodyLimit::max(ARTIFACT_MAX)),
        )
        .route(
            "/db/{node}",
            get(get_db)
                .put(put_db)
                .layer(DefaultBodyLimit::max(ARTIFACT_MAX)),
        )
}

/// One published version, as `meta.versions` lists it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Version {
    pub sha: String,
    /// UTC, `YYYY-MM-DDTHH:MM:SS`.
    pub at: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Meta {
    pub head: Option<String>,
    pub versions: Vec<Version>,
    pub capabilities: Map<String, Value>,
}

#[derive(Default, Deserialize, Serialize)]
struct StoredMeta {
    #[serde(flatten)]
    meta: Meta,
    /// Old names are read aliases for retained legacy versions, never version identities.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    legacy: BTreeMap<String, String>,
}

impl StoredMeta {
    fn contains(&self, sha: &str) -> bool {
        self.meta.versions.iter().any(|v| v.sha == sha)
    }

    fn needs_upgrade(&self) -> bool {
        self.meta.versions.iter().any(|v| is_legacy_sha(&v.sha))
    }
}

/// What a version holds. An empty map preserves the original serialized content.
#[derive(Debug, Deserialize, Serialize)]
struct Content {
    #[serde(flatten)]
    document: Document,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    dependencies: Dependencies,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Document {
    Page { html: String },
    Files { files: BTreeMap<String, FileText> },
}

type Dependencies = BTreeMap<String, Dependency>;

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Dependency {
    mime: String,
    data: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct FileText {
    pub text: String,
}

/// A PUT body. `files` patches the head: a string or `{text}` sets a file, `null` or
/// `{delete: true}` removes it.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Publish {
    html: Option<String>,
    files: Option<Map<String, Value>>,
    /// Omit to keep the base map when patching files; `{}` explicitly clears it.
    #[serde(default, deserialize_with = "present_dependencies")]
    dependencies: Option<Dependencies>,
    capabilities: Option<Map<String, Value>>,
    /// Absent: no check. Present (`null` included): must equal the head.
    #[serde(default, deserialize_with = "present")]
    if_match: Option<Option<String>>,
}

/// Tells a field given as `null` from one left out.
fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

fn present_dependencies<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Dependencies>, D::Error> {
    Dependencies::deserialize(d).map(Some)
}

#[derive(Debug, Default, Deserialize)]
struct VersionQuery {
    v: Option<String>,
}

fn node_dir(app: &AppState, node: &str) -> PathBuf {
    app.cfg.state_dir.join("artifacts").join(node)
}

/// The node id as sent, or 400 when it is not one (a board id is `[A-Za-z0-9_-]`, at
/// most 64 bytes).
fn node_id(node: &str) -> Result<&str, ApiError> {
    if !node.is_empty() && sanitize_sid(node) == node {
        Ok(node)
    } else {
        Err(ApiError::new(StatusCode::BAD_REQUEST, "bad id"))
    }
}

fn is_hex_id(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_sha(s: &str) -> bool {
    is_hex_id(s, 64)
}

fn is_legacy_sha(s: &str) -> bool {
    is_hex_id(s, 16)
}

/// The version name is the full SHA-256 of exactly the bytes stored in its file.
fn sha_of(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut sha = String::with_capacity(64);
    for b in Sha256::digest(bytes) {
        write!(&mut sha, "{b:02x}").expect("writing to a String cannot fail");
    }
    sha
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> io::Result<Option<T>> {
    match fs::read(path) {
        Ok(b) => serde_json::from_slice(&b)
            .map(Some)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn read_meta(dir: &Path) -> io::Result<StoredMeta> {
    let stored: StoredMeta = read_json(&dir.join("meta.json"))?.unwrap_or_default();
    if stored
        .meta
        .versions
        .iter()
        .any(|v| !is_sha(&v.sha) && !is_legacy_sha(&v.sha))
        || stored
            .meta
            .head
            .as_deref()
            .is_some_and(|sha| !stored.contains(sha))
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid version metadata",
        ));
    }
    Ok(stored)
}

fn version_path(dir: &Path, sha: &str) -> PathBuf {
    dir.join("v").join(format!("{sha}.json"))
}

fn read_version(dir: &Path, sha: &str) -> io::Result<Option<Content>> {
    let bytes = match fs::read(version_path(dir, sha)) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    if sha_of(&bytes) != sha {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "version digest mismatch",
        ));
    }
    Ok(Some(serde_json::from_slice(&bytes)?))
}

fn store_version(dir: &Path, sha: &str, bytes: &[u8]) -> io::Result<()> {
    let path = version_path(dir, sha);
    match fs::read(&path) {
        Ok(existing) if existing == bytes => Ok(()),
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "immutable version differs",
        )),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            atomic_create(&path, bytes)?;
            Ok(())
        }
        Err(e) => Err(e),
    }
}

/// Write full names first, switch metadata atomically, then remove the old files.
/// Readers may request an old alias only for a version actually retained in history.
fn upgrade(dir: &Path, mut stored: StoredMeta) -> io::Result<StoredMeta> {
    let mut upgraded = Vec::new();
    for version in &mut stored.meta.versions {
        if !is_legacy_sha(&version.sha) {
            continue;
        }
        let short = &version.sha;
        let bytes = fs::read(version_path(dir, short))?;
        let sha = sha_of(&bytes);
        let content: Content = serde_json::from_slice(&bytes)?;
        if !sha.starts_with(short) || !content.dependencies.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid legacy version",
            ));
        }
        store_version(dir, &sha, &bytes)?;
        if stored.meta.head.as_ref() == Some(short) {
            stored.meta.head = Some(sha.clone());
        }
        stored.legacy.insert(short.clone(), sha.clone());
        upgraded.push(std::mem::replace(&mut version.sha, sha));
    }
    if !upgraded.is_empty() {
        atomic_write(&dir.join("meta.json"), &serde_json::to_vec(&stored)?)?;
        for short in upgraded {
            let _ = fs::remove_file(version_path(dir, &short));
        }
    }
    Ok(stored)
}

fn io_failure(what: &str, e: &dyn std::fmt::Display) -> Response {
    tracing::error!(error = %e, "{what}");
    ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, what).into_response()
}

fn now_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |t| t.as_secs());
    utc(secs)
}

/// `secs` since the epoch as `YYYY-MM-DDTHH:MM:SS` (UTC).
fn utc(secs: u64) -> String {
    let (days, rem) = (secs / 86_400, secs % 86_400);
    // Howard Hinnant's civil-from-days.
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}",
        rem / 3600,
        rem / 60 % 60,
        rem % 60
    )
}

#[derive(Serialize)]
struct Artifact {
    meta: Meta,
    content: Option<Content>,
    url: Option<()>,
}

enum Lookup {
    Found(Artifact),
    Missing,
    Upgrade(PathBuf, Option<String>),
}

fn lookup(dir: PathBuf, want: Option<String>, can_upgrade: bool) -> io::Result<Lookup> {
    let mut stored = read_meta(&dir)?;
    if stored.needs_upgrade() {
        // Do not touch the store for a request unrelated to the retained history.
        if let Some(id) = &want
            && !stored
                .meta
                .versions
                .iter()
                .any(|v| v.sha == *id || (is_legacy_sha(&v.sha) && id.starts_with(&v.sha)))
        {
            return Ok(Lookup::Missing);
        }
        if !can_upgrade {
            return Ok(Lookup::Upgrade(dir, want));
        }
        stored = upgrade(&dir, stored)?;
    }
    let content = match want.as_deref().or(stored.meta.head.as_deref()) {
        Some(sha) => {
            let sha = if is_legacy_sha(sha) {
                match stored.legacy.get(sha) {
                    Some(full) if is_sha(full) && full.starts_with(sha) => full.as_str(),
                    _ => return Ok(Lookup::Missing),
                }
            } else {
                sha
            };
            if !stored.contains(sha) {
                return Ok(Lookup::Missing);
            }
            let Some(content) = read_version(&dir, sha)? else {
                return Ok(Lookup::Missing);
            };
            Some(content)
        }
        None => None,
    };
    Ok(Lookup::Found(Artifact {
        meta: stored.meta,
        content,
        url: None,
    }))
}

async fn get_artifact(
    State(app): State<AppState>,
    Param(node): Param<String>,
    ApiQuery(q): ApiQuery<VersionQuery>,
) -> Response {
    let node = match node_id(&node) {
        Ok(n) => n.to_owned(),
        Err(e) => return e.into_response(),
    };
    if q.v
        .as_deref()
        .is_some_and(|v| !is_sha(v) && !is_legacy_sha(v))
    {
        return ApiError::new(StatusCode::BAD_REQUEST, "bad version").into_response();
    }
    let dir = node_dir(&app, &node);
    let read = tokio::task::spawn_blocking(move || lookup(dir, q.v, false)).await;
    let read = match read {
        Ok(Ok(Lookup::Upgrade(dir, want))) => {
            let held = LOCK.lock().await;
            tokio::task::spawn_blocking(move || {
                let _held = held;
                lookup(dir, want, true)
            })
            .await
        }
        read => read,
    };
    match read {
        Ok(Ok(Lookup::Missing)) => {
            ApiError::new(StatusCode::NOT_FOUND, "no such version").into_response()
        }
        Ok(Ok(Lookup::Found(artifact))) => Json(artifact).into_response(),
        Ok(Ok(Lookup::Upgrade(..))) => unreachable!("lookup held the upgrade lock"),
        Ok(Err(e)) => io_failure("cannot read the artifact", &e),
        Err(e) => io_failure("cannot read the artifact", &e),
    }
}

/// What a PUT asked for, checked against the stored state.
enum Outcome {
    Published {
        version: String,
        changed: bool,
        meta: Meta,
    },
    Conflict {
        head: Option<String>,
    },
    Bad(&'static str),
}

fn patch_files(
    files: &mut BTreeMap<String, FileText>,
    patch: Map<String, Value>,
) -> Result<(), &'static str> {
    for (path, v) in patch {
        if path.is_empty()
            || path.len() > FILE_PATH_MAX
            || path.starts_with('/')
            || path
                .split('/')
                .any(|s| s.is_empty() || s == "." || s == "..")
            || path.contains('\0')
        {
            return Err("bad file path");
        }
        match v {
            Value::Null => {
                files.remove(&path);
            }
            Value::String(text) => {
                files.insert(path, FileText { text });
            }
            Value::Object(o) if o.get("delete") == Some(&Value::Bool(true)) => {
                files.remove(&path);
            }
            Value::Object(mut o) => match o.remove("text") {
                Some(Value::String(text)) => {
                    files.insert(path, FileText { text });
                }
                _ => return Err("a file is a string, {text}, {delete: true} or null"),
            },
            _ => return Err("a file is a string, {text}, {delete: true} or null"),
        }
    }
    if files.is_empty() {
        return Err("an artifact needs at least one file");
    }
    Ok(())
}

/// Decode only standard, padded, canonical base64, bounding the allocation up front.
fn decode_base64(text: &str, max: usize) -> Option<Vec<u8>> {
    let bytes = text.as_bytes();
    if !bytes.len().is_multiple_of(4) {
        return None;
    }
    let padding = if bytes.ends_with(b"==") {
        2
    } else {
        usize::from(bytes.ends_with(b"="))
    };
    let len = bytes.len() / 4 * 3 - padding;
    if len > max {
        return None;
    }
    let mut decoded = Vec::with_capacity(len);
    let mut acc = 0u32;
    let mut bits = 0;
    for &byte in &bytes[..bytes.len() - padding] {
        let sextet = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        acc = (acc << 6) | u32::from(sextet);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            decoded.push((acc >> bits) as u8);
        }
    }
    (acc & ((1 << bits) - 1) == 0).then_some(decoded)
}

fn validate_dependencies(pins: &Dependencies) -> Result<(), &'static str> {
    if pins.len() > PINS_MAX {
        return Err("too many artifact dependencies");
    }
    for (integrity, dependency) in pins {
        if !matches!(
            dependency.mime.as_str(),
            "text/css"
                | "application/ecmascript"
                | "application/javascript"
                | "application/x-ecmascript"
                | "application/x-javascript"
                | "text/ecmascript"
                | "text/javascript"
                | "text/javascript1.0"
                | "text/javascript1.1"
                | "text/javascript1.2"
                | "text/javascript1.3"
                | "text/javascript1.4"
                | "text/javascript1.5"
                | "text/jscript"
                | "text/livescript"
                | "text/x-ecmascript"
                | "text/x-javascript"
        ) {
            return Err("bad artifact dependency MIME");
        }
        let Some((algorithm, encoded)) = integrity.split_once('-') else {
            return Err("bad artifact dependency integrity");
        };
        let size = match algorithm {
            "sha256" => 32,
            "sha384" => 48,
            "sha512" => 64,
            _ => return Err("bad artifact dependency integrity"),
        };
        let Some(expected) = decode_base64(encoded, size).filter(|bytes| bytes.len() == size)
        else {
            return Err("bad artifact dependency integrity");
        };
        let Some(bytes) = decode_base64(&dependency.data, PIN_MAX) else {
            return Err("bad or oversized artifact dependency data");
        };
        let verified = match algorithm {
            "sha256" => Sha256::digest(&bytes)[..] == expected[..],
            "sha384" => Sha384::digest(&bytes)[..] == expected[..],
            _ => Sha512::digest(&bytes)[..] == expected[..],
        };
        if !verified {
            return Err("artifact dependency digest mismatch");
        }
        if std::str::from_utf8(&bytes).is_err() {
            return Err("artifact dependency is not UTF-8");
        }
    }
    Ok(())
}

fn publish(dir: &Path, p: Publish) -> io::Result<Outcome> {
    if let Some(pins) = &p.dependencies {
        if p.html.is_none() && p.files.is_none() {
            return Ok(Outcome::Bad("dependencies require html or files"));
        }
        if let Err(message) = validate_dependencies(pins) {
            return Ok(Outcome::Bad(message));
        }
    }
    let mut stored = read_meta(dir)?;
    if stored.needs_upgrade() {
        stored = upgrade(dir, stored)?;
    }
    let meta = &mut stored.meta;
    if let Some(want) = &p.if_match
        && *want != meta.head
    {
        return Ok(Outcome::Conflict {
            head: meta.head.clone(),
        });
    }
    let content = match (p.html, p.files) {
        (Some(html), _) => Some(Content {
            document: Document::Page { html },
            dependencies: p.dependencies.unwrap_or_default(),
        }),
        (None, Some(patch)) => {
            let base = match &meta.head {
                Some(sha) => Some(read_version(dir, sha)?.ok_or_else(|| {
                    io::Error::new(io::ErrorKind::NotFound, "artifact head is missing")
                })?),
                None => None,
            };
            let (mut files, dependencies) = match base {
                Some(Content {
                    document: Document::Files { files },
                    dependencies,
                }) => (files, dependencies),
                Some(Content {
                    document: Document::Page { html },
                    dependencies,
                }) => (
                    BTreeMap::from([("index.html".into(), FileText { text: html })]),
                    dependencies,
                ),
                None => (BTreeMap::new(), BTreeMap::new()),
            };
            if let Err(message) = patch_files(&mut files, patch) {
                return Ok(Outcome::Bad(message));
            }
            Some(Content {
                document: Document::Files { files },
                dependencies: p.dependencies.unwrap_or(dependencies),
            })
        }
        (None, None) => None,
    };
    if let Some(caps) = p.capabilities {
        meta.capabilities = caps;
    }
    let Some(content) = content else {
        // Capabilities alone: no new version.
        let Some(head) = meta.head.clone() else {
            return Ok(Outcome::Bad("html or files required"));
        };
        atomic_write(&dir.join("meta.json"), &serde_json::to_vec(&stored)?)?;
        return Ok(Outcome::Published {
            version: head,
            changed: false,
            meta: stored.meta,
        });
    };
    let bytes = serde_json::to_vec(&content)?;
    if bytes.len() > ARTIFACT_MAX {
        return Ok(Outcome::Bad("merged artifact exceeds the size limit"));
    }
    let sha = sha_of(&bytes);
    let changed = meta.head.as_deref() != Some(&sha);
    fs::create_dir_all(dir.join("v"))?;
    store_version(dir, &sha, &bytes)?;
    if changed {
        // A version published again (a rollback) moves to the end.
        meta.versions.retain(|v| v.sha != sha);
        meta.versions.push(Version {
            sha: sha.clone(),
            at: now_utc(),
        });
        meta.head = Some(sha.clone());
    }
    let dropped = meta.versions.len().saturating_sub(VERSIONS_KEPT);
    let old: Vec<Version> = meta.versions.drain(..dropped).collect();
    stored
        .legacy
        .retain(|_, sha| !old.iter().any(|v| v.sha == *sha));
    atomic_write(&dir.join("meta.json"), &serde_json::to_vec(&stored)?)?;
    // After meta.json no longer names them, so a crash leaves files, never dangling names.
    for v in old {
        let _ = fs::remove_file(version_path(dir, &v.sha));
    }
    Ok(Outcome::Published {
        version: sha,
        changed,
        meta: stored.meta,
    })
}

async fn put_artifact(
    State(app): State<AppState>,
    Param(node): Param<String>,
    Body(body): Body,
) -> Response {
    let node = match node_id(&node) {
        Ok(n) => n.to_owned(),
        Err(e) => return e.into_response(),
    };
    let p: Publish = match serde_json::from_slice(&body) {
        Ok(p) => p,
        Err(e) => {
            return ApiError::new(StatusCode::BAD_REQUEST, format!("invalid publish: {e}"))
                .into_response();
        }
    };
    drop(body);
    let dir = node_dir(&app, &node);
    let held = LOCK.lock().await;
    let done = tokio::task::spawn_blocking(move || {
        let _held = held;
        publish(&dir, p)
    })
    .await;
    match done {
        Ok(Ok(Outcome::Published {
            version,
            changed,
            meta,
        })) => Json(json!({"version": version, "changed": changed, "meta": meta, "url": null}))
            .into_response(),
        Ok(Ok(Outcome::Conflict { head })) => (
            StatusCode::CONFLICT,
            Json(json!({"error": {
                "code": "conflict",
                "message": "the artifact has a newer version",
                "head": head,
            }})),
        )
            .into_response(),
        Ok(Ok(Outcome::Bad(m))) => ApiError::new(StatusCode::BAD_REQUEST, m).into_response(),
        Ok(Err(e)) => io_failure("cannot store the artifact", &e),
        Err(e) => io_failure("cannot store the artifact", &e),
    }
}

/// The stored db, or `{}` for a node that never wrote one.
async fn get_db(State(app): State<AppState>, Param(node): Param<String>) -> Response {
    let node = match node_id(&node) {
        Ok(n) => n.to_owned(),
        Err(e) => return e.into_response(),
    };
    let path = node_dir(&app, &node).join("db.json");
    match tokio::task::spawn_blocking(move || read_json::<Value>(&path)).await {
        Ok(Ok(v)) => Json(v.unwrap_or_else(|| json!({}))).into_response(),
        Ok(Err(e)) => io_failure("cannot read the db", &e),
        Err(e) => io_failure("cannot read the db", &e),
    }
}

/// Replaces the db with the body, a JSON object: 204.
async fn put_db(
    State(app): State<AppState>,
    Param(node): Param<String>,
    Body(body): Body,
) -> Response {
    let node = match node_id(&node) {
        Ok(n) => n.to_owned(),
        Err(e) => return e.into_response(),
    };
    match serde_json::from_slice::<Value>(&body) {
        Ok(Value::Object(_)) => {}
        Ok(_) => {
            return ApiError::new(StatusCode::BAD_REQUEST, "the db is a JSON object")
                .into_response();
        }
        Err(e) => {
            return ApiError::new(StatusCode::BAD_REQUEST, format!("invalid JSON: {e}"))
                .into_response();
        }
    }
    let dir = node_dir(&app, &node);
    let held = LOCK.lock().await;
    let wrote = tokio::task::spawn_blocking(move || -> io::Result<()> {
        let _held = held;
        fs::create_dir_all(&dir)?;
        atomic_write(&dir.join("db.json"), &body).map(drop)
    })
    .await;
    match wrote {
        Ok(Ok(())) => StatusCode::NO_CONTENT.into_response(),
        Ok(Err(e)) => io_failure("cannot store the db", &e),
        Err(e) => io_failure("cannot store the db", &e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put(dir: &std::path::Path, v: Value) -> Outcome {
        publish(dir, serde_json::from_value(v).unwrap()).unwrap()
    }

    fn version(o: Outcome) -> (String, bool, Meta) {
        match o {
            Outcome::Published {
                version,
                changed,
                meta,
            } => (version, changed, meta),
            Outcome::Conflict { head } => panic!("conflict at {head:?}"),
            Outcome::Bad(m) => panic!("bad: {m}"),
        }
    }

    #[test]
    fn utc_formats_the_epoch_and_a_leap_day() {
        assert_eq!(utc(0), "1970-01-01T00:00:00");
        assert_eq!(utc(951_825_600), "2000-02-29T12:00:00");
        assert_eq!(utc(1_792_368_000), "2026-10-19T00:00:00");
    }

    #[test]
    fn versions_are_content_names_and_republishing_moves_one_to_the_end() {
        let d = tempfile::tempdir().unwrap();
        let (a, changed, _) = version(put(d.path(), json!({"html": "<p>a</p>", "ifMatch": null})));
        assert_eq!(a.len(), 64, "sha_of must retain the full SHA-256");
        assert!(changed && is_sha(&a));
        let (b, _, _) = version(put(d.path(), json!({"html": "<p>b</p>", "ifMatch": a})));
        let (same, changed, meta) = version(put(d.path(), json!({"html": "<p>b</p>"})));
        assert_eq!((same.as_str(), changed), (b.as_str(), false));
        assert_eq!(meta.versions.len(), 2);
        let (back, changed, meta) = version(put(d.path(), json!({"html": "<p>a</p>"})));
        assert_eq!((back.as_str(), changed), (a.as_str(), true));
        let order: Vec<_> = meta.versions.iter().map(|v| v.sha.as_str()).collect();
        assert_eq!(order, [b.as_str(), a.as_str()]);
    }

    #[test]
    fn if_match_must_name_the_head() {
        let d = tempfile::tempdir().unwrap();
        let (a, _, _) = version(put(d.path(), json!({"html": "1", "ifMatch": null})));
        match put(d.path(), json!({"html": "2", "ifMatch": null})) {
            Outcome::Conflict { head } => assert_eq!(head.as_deref(), Some(a.as_str())),
            _ => panic!("expected a conflict"),
        }
        match put(
            d.path(),
            json!({"html": "2", "ifMatch": "0000000000000000"}),
        ) {
            Outcome::Conflict { .. } => {}
            _ => panic!("expected a conflict"),
        }
    }

    #[test]
    fn files_patch_the_head_and_a_page_counts_as_index_html() {
        let d = tempfile::tempdir().unwrap();
        version(put(d.path(), json!({"html": "<p>a</p>"})));
        let (v, _, _) = version(put(
            d.path(),
            json!({"files": {"app.js": "1", "style.css": {"text": "x"}}}),
        ));
        let c = read_version(d.path(), &v).unwrap().unwrap();
        let Document::Files { files } = c.document else {
            panic!()
        };
        assert_eq!(
            files.keys().map(String::as_str).collect::<Vec<_>>(),
            ["app.js", "index.html", "style.css"]
        );
        let (v, _, _) = version(put(
            d.path(),
            json!({"files": {"app.js": null, "style.css": {"delete": true}}}),
        ));
        let c = read_version(d.path(), &v).unwrap().unwrap();
        let Document::Files { files } = c.document else {
            panic!()
        };
        assert_eq!(files.len(), 1);
        for bad in ["../x", "/x", "a//b", ""] {
            assert!(matches!(
                put(d.path(), json!({"files": {bad: "1"}})),
                Outcome::Bad(_)
            ));
        }
        assert!(matches!(
            put(d.path(), json!({"files": {"index.html": null}})),
            Outcome::Bad(_)
        ));
    }

    #[test]
    fn only_the_last_versions_are_kept_on_disk() {
        let d = tempfile::tempdir().unwrap();
        let legacy_bytes = br#"{"kind":"page","html":"legacy"}"#;
        let legacy = sha_of(legacy_bytes);
        let short = &legacy[..16];
        fs::create_dir(d.path().join("v")).unwrap();
        fs::write(version_path(d.path(), short), legacy_bytes).unwrap();
        fs::write(
            d.path().join("meta.json"),
            json!({"head": short, "versions": [{"sha": short, "at": ""}], "capabilities": {}})
                .to_string(),
        )
        .unwrap();
        let first = version(put(
            d.path(),
            json!({"html": "0", "dependencies": {
                "sha256-3n0bchoeBjK3zwTt9QMsjs/6n5oISSFSuSbxpafnZdc=": {
                    "mime": "text/javascript", "data": "aQ=="
                }
            }}),
        ))
        .0;
        for i in 1..=VERSIONS_KEPT {
            version(put(d.path(), json!({"html": i.to_string()})));
        }
        let stored = read_meta(d.path()).unwrap();
        assert!(!stored.legacy.contains_key(short));
        assert!(read_version(d.path(), &legacy).unwrap().is_none());
        let meta = stored.meta;
        assert_eq!(meta.versions.len(), VERSIONS_KEPT);
        assert!(!meta.versions.iter().any(|v| v.sha == first));
        assert!(read_version(d.path(), &first).unwrap().is_none());
        assert_eq!(
            fs::read_dir(d.path().join("v")).unwrap().count(),
            VERSIONS_KEPT
        );
    }

    #[test]
    fn a_mismatched_legacy_file_is_not_promoted() {
        let d = tempfile::tempdir().unwrap();
        let short = "95f90c9d2d905a7c";
        fs::create_dir(d.path().join("v")).unwrap();
        let wrong_bytes = br#"{"kind":"page","html":"wrong content"}"#;
        fs::write(version_path(d.path(), short), wrong_bytes).unwrap();
        fs::write(
            d.path().join("meta.json"),
            json!({"head": short, "versions": [{"sha": short, "at": ""}], "capabilities": {}})
                .to_string(),
        )
        .unwrap();
        assert!(matches!(
            lookup(d.path().to_path_buf(), Some(short.into()), true),
            Err(e) if e.kind() == io::ErrorKind::InvalidData
        ));
        let stored = read_meta(d.path()).unwrap();
        assert_eq!(stored.meta.head.as_deref(), Some(short));
        assert!(!version_path(d.path(), &sha_of(wrong_bytes)).exists());
    }

    #[test]
    fn dependency_limits_allow_eight_full_pins_and_reject_a_ninth() {
        let d = tempfile::tempdir().unwrap();
        let pins = [
            "sha256-MOFJVevxNSJm3C/4Bn5oEEYH51CrudOzZYK4r5Cfy1g=",
            "sha256-UWw5wHISmNkvRLDHA4jBgMQG/7vVi5dmZrg5WZR2qeY=",
            "sha256-vsBok5LwSr8PNuflrIe6y/orixjFvtDwA5ilzSLCP8Y=",
            "sha256-XEyz5aeq4dxCybYeTpLaCBFajRuJtagn5dll8cysKBU=",
            "sha256-FI251PUc/mNn1VkkxRvUre+x10pa7bIMAi3/uac75vc=",
            "sha256-qa8xBQRoKN7zv68Akf5xlYkmc6X41O6BpWs/9XSpEts=",
            "sha256-8YPKfog8jLwm4kvMxJLGm3h3hb3I76keKHlrOVfnHnU=",
            "sha256-8H2edzeWKA1ivu9SMjkrFLEts4wv1zcZ81C8YbYfD+g=",
        ];
        let mut deps = serde_json::Map::new();
        for (pin, sextet) in pins.into_iter().zip('A'..='H') {
            // A 1 MiB body of zero bytes apart from the varying second byte.
            let data = format!(
                "A{sextet}{}==",
                "A".repeat((1usize << 20).div_ceil(3) * 4 - 4)
            );
            deps.insert(pin.into(), json!({"mime": "text/css", "data": data}));
        }
        let (head, _, _) = version(put(
            d.path(),
            json!({"html": "<p>published</p>", "dependencies": deps}),
        ));
        deps.insert(
            "sha256-3n0bchoeBjK3zwTt9QMsjs/6n5oISSFSuSbxpafnZdc=".into(),
            json!({"mime": "text/css", "data": "aQ=="}),
        );
        assert!(matches!(
            put(
                d.path(),
                json!({"html": "<p>another</p>", "dependencies": deps})
            ),
            Outcome::Bad(_)
        ));
        assert_eq!(
            read_meta(d.path()).unwrap().meta.head.as_deref(),
            Some(head.as_str())
        );
    }

    #[test]
    fn files_cannot_accumulate_past_the_artifact_limit() {
        let d = tempfile::tempdir().unwrap();
        let (head, _, _) = version(put(
            d.path(),
            json!({"files": {"app.js": " ".repeat(ARTIFACT_MAX / 2)}}),
        ));
        assert!(matches!(
            put(
                d.path(),
                json!({"files": {"style.css": " ".repeat(ARTIFACT_MAX / 2)}})
            ),
            Outcome::Bad(_)
        ));
        assert_eq!(
            read_meta(d.path()).unwrap().meta.head.as_deref(),
            Some(head.as_str())
        );
    }

    #[test]
    fn capabilities_alone_need_a_head_and_make_no_version() {
        let d = tempfile::tempdir().unwrap();
        assert!(matches!(
            put(d.path(), json!({"capabilities": {"db": {}}})),
            Outcome::Bad(_)
        ));
        let (a, _, _) = version(put(
            d.path(),
            json!({"html": "x", "capabilities": {"sample": {}}}),
        ));
        let (b, changed, meta) = version(put(d.path(), json!({"capabilities": {"db": {}}})));
        assert_eq!((b, changed), (a, false));
        assert_eq!(
            meta.capabilities,
            json!({"db": {}}).as_object().unwrap().clone()
        );
        assert_eq!(meta.versions.len(), 1);
    }
}
