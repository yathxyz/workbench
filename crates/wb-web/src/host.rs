//! The system manager's unit counts for `/api/status`.

use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value, json};
use tokio::process::Command;
use tokio::time::timeout;

/// How long a `systemctl` call may take.
const SYSTEMCTL_WAIT: Duration = Duration::from_secs(5);
/// How long `/api/status` may reuse the counts.
const UNITS_FRESH: Duration = Duration::from_secs(10);

async fn unit_counts_from_systemctl() -> Result<Value, String> {
    let child = Command::new("systemctl")
        .args(["list-units", "--output=json", "--no-pager", "--plain"])
        .env("SYSTEMD_COLORS", "0")
        .env("SYSTEMD_PAGER", "")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("systemctl is not available: {e}"))?;
    let out = timeout(SYSTEMCTL_WAIT, child.wait_with_output())
        .await
        .map_err(|_| "systemctl did not answer within 5 s".to_owned())?
        .map_err(|e| format!("systemctl failed: {e}"))?;
    if out.status.success() {
        parse_counts(&out.stdout)
    } else {
        let err = String::from_utf8_lossy(&out.stderr);
        Err(err
            .trim()
            .lines()
            .next()
            .unwrap_or("systemctl failed")
            .to_owned())
    }
}

/// Only the unit name and state matter for the aggregate.
fn parse_counts(bytes: &[u8]) -> Result<Value, String> {
    #[derive(Deserialize)]
    struct Unit {
        unit: Option<String>,
        active: Option<String>,
    }

    let rows: Vec<Unit> =
        serde_json::from_slice(bytes).map_err(|e| format!("cannot read systemctl's list: {e}"))?;
    let mut total = 0;
    let mut active = 0;
    let mut failed = Vec::new();
    for row in rows {
        let Some(name) = row.unit else { continue };
        total += 1;
        match row.active.as_deref() {
            Some("active") => active += 1,
            Some("failed") => failed.push(name),
            _ => {}
        }
    }
    Ok(json!({"total": total, "active": active, "failed": failed.len(), "failedNames": failed}))
}

static COUNTS: Mutex<Option<(Instant, Value)>> = Mutex::new(None);

/// `{total, active, failed, failedNames}`, with zero counts and an error if unavailable.
pub async fn unit_counts() -> Value {
    if let Some((at, counts)) = COUNTS.lock().unwrap_or_else(|e| e.into_inner()).as_ref()
        && at.elapsed() < UNITS_FRESH
    {
        return counts.clone();
    }
    let counts = unit_counts_from_systemctl().await.unwrap_or_else(
        |e| json!({"total": 0, "active": 0, "failed": 0, "failedNames": [], "error": e}),
    );
    *COUNTS.lock().unwrap_or_else(|e| e.into_inner()) = Some((Instant::now(), counts.clone()));
    counts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_ignore_unnamed_rows_and_include_inactive_units() {
        let text = br#"[{"unit":"a.service","active":"failed"},{"active":"active"},{"unit":"b.service","active":"inactive"}]"#;
        assert_eq!(
            parse_counts(text).unwrap(),
            json!({"total": 2, "active": 0, "failed": 1, "failedNames": ["a.service"]})
        );
        assert!(parse_counts(b"not json").is_err());
    }
}
