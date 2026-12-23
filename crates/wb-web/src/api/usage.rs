//! What is used of each model provider's subscription (design §3.8.2): the last numbers
//! a host's collector sent, kept in memory only.

use std::collections::BTreeMap;
use std::sync::{Mutex, MutexGuard, PoisonError};

use axum::Router;
use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::post;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::{ApiState, Events};
use crate::http::{ApiError, Body};
use crate::util::{now_ms, rfc3339};

/// Providers kept, and windows of one provider.
const PROVIDERS_MAX: usize = 16;
const WINDOWS_MAX: usize = 8;

pub fn routes() -> Router<ApiState> {
    Router::new().route("/usage", post(report))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Report {
    providers: Vec<Reading>,
}

/// One provider's numbers, or the word for why there are none.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Reading {
    provider: String,
    /// When the provider gave the numbers, in ms; required with `windows`.
    measured_at: Option<u64>,
    #[serde(default)]
    windows: Vec<Window>,
    error: Option<String>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Window {
    window: String,
    /// The window's length.
    minutes: Option<u32>,
    used_percent: f64,
    resets_at: Option<u64>,
}

#[derive(Default)]
struct Kept {
    measured_at: Option<u64>,
    windows: Vec<Window>,
    error: Option<String>,
}

/// The last reading of each provider, and when a collector last sent any.
#[derive(Default)]
pub struct Usage(Mutex<(Option<u64>, BTreeMap<String, Kept>)>);

/// A name or an error is one short word, so no text, address or key can come along.
fn word(s: &str) -> bool {
    (1..=32).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

impl Reading {
    fn valid(&self) -> bool {
        word(&self.provider)
            && self.error.as_deref().is_none_or(word)
            && self.windows.len() <= WINDOWS_MAX
            && self.windows.is_empty() == self.measured_at.is_none()
            && (self.error.is_some() || !self.windows.is_empty())
            && self
                .windows
                .iter()
                .all(|w| word(&w.window) && (0.0..=1000.0).contains(&w.used_percent))
    }
}

impl Usage {
    fn lock(&self) -> MutexGuard<'_, (Option<u64>, BTreeMap<String, Kept>)> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Takes a whole report or, when any of it is wrong, nothing. Numbers older than the
    /// ones kept are left out; a failure keeps the last numbers beside its word.
    fn take(&self, report: Report, now: u64) -> Result<(), &'static str> {
        if !report.providers.iter().all(Reading::valid) {
            return Err("bad body");
        }
        let mut held = self.lock();
        let new = (report.providers.iter())
            .filter(|r| !held.1.contains_key(&r.provider))
            .count();
        if held.1.len() + new > PROVIDERS_MAX {
            return Err("too many providers");
        }
        for r in report.providers {
            let kept = held.1.entry(r.provider).or_default();
            kept.error = r.error;
            let at = r.measured_at.map(|at| at.min(now));
            if at.is_some() && at >= kept.measured_at {
                kept.measured_at = at;
                kept.windows = r.windows;
            }
        }
        held.0 = Some(now);
        Ok(())
    }

    /// The `usage` tool's document.
    pub fn document(&self, now: u64) -> String {
        let held = self.lock();
        let providers: Vec<Value> = (held.1.iter())
            .map(|(name, kept)| {
                let mut m = Map::new();
                m.insert("provider".into(), name.clone().into());
                if let Some(at) = kept.measured_at {
                    m.insert("measured_at".into(), rfc3339(at).into());
                    m.insert("age_seconds".into(), (now.saturating_sub(at) / 1000).into());
                }
                if let Some(error) = &kept.error {
                    m.insert("error".into(), error.clone().into());
                }
                let windows: Vec<Value> = kept.windows.iter().map(window).collect();
                m.insert("windows".into(), windows.into());
                m.into()
            })
            .collect();
        let mut doc = Map::new();
        doc.insert("generated_at".into(), rfc3339(now).into());
        if let Some(at) = held.0 {
            doc.insert("reported_at".into(), rfc3339(at).into());
        }
        doc.insert("providers".into(), providers.into());
        Value::Object(doc).to_string()
    }
}

fn window(w: &Window) -> Value {
    let mut m = json!({"window": w.window, "used_percent": w.used_percent});
    if let Some(minutes) = w.minutes {
        m["minutes"] = minutes.into();
    }
    if let Some(at) = w.resets_at {
        m["resets_at"] = rfc3339(at).into();
    }
    m
}

async fn report(
    _: Events,
    State(api): State<ApiState>,
    Body(body): Body,
) -> Result<StatusCode, ApiError> {
    let bad = |message| ApiError::new(StatusCode::BAD_REQUEST, message);
    let report = serde_json::from_slice(&body).map_err(|_| bad("bad body"))?;
    api.usage.take(report, now_ms()).map_err(bad)?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn take(usage: &Usage, providers: Value, now: u64) -> Result<(), &'static str> {
        let report = serde_json::from_value(json!({"providers": providers})).unwrap();
        usage.take(report, now)
    }

    fn first(usage: &Usage, now: u64) -> Value {
        serde_json::from_str::<Value>(&usage.document(now)).unwrap()["providers"][0].clone()
    }

    fn codex(at: u64, percent: f64) -> Value {
        json!([{"provider": "codex", "measuredAt": at,
                "windows": [{"window": "7d", "minutes": 10080, "usedPercent": percent, "resetsAt": 900_000}]}])
    }

    #[test]
    fn the_newest_numbers_stay_and_a_failure_keeps_them() {
        let usage = Usage::default();
        take(&usage, codex(50_000, 4.5), 60_000).unwrap();
        take(&usage, codex(40_000, 1.0), 61_000).unwrap();
        assert_eq!(
            first(&usage, 80_000),
            json!({"provider": "codex", "measured_at": "1970-01-01T00:00:50Z", "age_seconds": 30,
                   "windows": [{"window": "7d", "minutes": 10080, "used_percent": 4.5, "resets_at": "1970-01-01T00:15:00Z"}]})
        );
        take(
            &usage,
            json!([{"provider": "codex", "error": "no-answer"}]),
            90_000,
        )
        .unwrap();
        let failed = first(&usage, 90_000);
        assert_eq!(failed["error"], "no-answer");
        assert_eq!(failed["windows"][0]["used_percent"], 4.5);
        // A clock ahead of ours does not make numbers that nothing can replace.
        take(&usage, codex(999_000, 5.0), 100_000).unwrap();
        assert_eq!(first(&usage, 100_000)["age_seconds"], 0);
        take(&usage, codex(110_000, 6.0), 110_000).unwrap();
        let last = first(&usage, 110_000);
        assert_eq!(last["windows"][0]["used_percent"], 6.0);
        assert_eq!(last.get("error"), None);
    }

    #[test]
    fn a_report_with_anything_else_in_it_is_refused_whole() {
        let usage = Usage::default();
        let window = json!({"window": "7d", "usedPercent": 1.0});
        let wrong = [
            json!({"provider": "someone@example.org", "error": "no-answer"}),
            json!({"provider": "codex", "error": "HTTP 500: key sk-1"}),
            json!({"provider": "codex"}),
            json!({"provider": "codex", "windows": [window]}),
            json!({"provider": "codex", "measuredAt": 5}),
            json!({"provider": "codex", "measuredAt": 5, "windows": [{"window": "7 days", "usedPercent": 1.0}]}),
            json!({"provider": "codex", "measuredAt": 5, "windows": [{"window": "7d", "usedPercent": -1.0}]}),
            json!({"provider": "codex", "measuredAt": 5, "windows": vec![window; WINDOWS_MAX + 1]}),
        ];
        for reading in wrong {
            let good = json!({"provider": "claude", "error": "no-answer"});
            assert!(
                take(&usage, json!([good, reading]), 10).is_err(),
                "{reading}"
            );
        }
        let many: Vec<Value> = (0..=PROVIDERS_MAX)
            .map(|i| json!({"provider": format!("p{i}"), "error": "none"}))
            .collect();
        assert!(take(&usage, many.into(), 10).is_err());
        let doc: Value = serde_json::from_str(&usage.document(10)).unwrap();
        assert_eq!(
            doc,
            json!({"generated_at": "1970-01-01T00:00:00Z", "providers": []})
        );
    }
}
