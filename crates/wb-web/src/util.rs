//! Small helpers shared by the handlers.

use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Longest sid, in bytes.
const SID_MAX: usize = 64;

/// The wall clock in ms since the epoch.
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// `^[A-Za-z0-9_-]{1,64}$`, the hub's rule for a sid.
pub fn valid_sid(sid: &str) -> bool {
    (1..=64).contains(&sid.len())
        && sid
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Keeps only the `[A-Za-z0-9_-]` characters of `s`, cut to 64 bytes. An empty result
/// means the id is unusable.
pub fn sanitize_sid(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(SID_MAX)
        .collect()
}

/// Splits `s` into pieces of at most `max` bytes without cutting a character. `max`
/// must be at least 4, the longest UTF-8 character.
pub fn split_utf8(s: &str, max: usize) -> Vec<&str> {
    let mut pieces = Vec::new();
    let mut rest = s;
    while rest.len() > max {
        let mut cut = max;
        while !rest.is_char_boundary(cut) {
            cut -= 1;
        }
        let (head, tail) = rest.split_at(cut);
        pieces.push(head);
        rest = tail;
    }
    if !rest.is_empty() {
        pieces.push(rest);
    }
    pieces
}

/// Replaces `path` with `data` atomically: a 0600 temp file next to it, fsync, rename,
/// then an fsync of the directory. Returns the metadata of the new file.
pub fn atomic_write(path: &Path, data: &[u8]) -> io::Result<Metadata> {
    atomic_save(path, data, true)
}

/// Like `atomic_write`, but fails instead of replacing an existing destination.
pub fn atomic_create(path: &Path, data: &[u8]) -> io::Result<Metadata> {
    atomic_save(path, data, false)
}

fn atomic_save(path: &Path, data: &[u8], replace: bool) -> io::Result<Metadata> {
    let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else {
        return Err(io::Error::other("not a file path"));
    };
    let name = name.to_string_lossy();
    let tmp = dir.join(if replace {
        format!(".{name}.wbtmp")
    } else {
        format!(".{name}.{}.wbtmp", std::process::id())
    });
    let _ = fs::remove_file(&tmp);
    let written = (|| -> io::Result<Metadata> {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
        let meta = f.metadata()?;
        if replace {
            fs::rename(&tmp, path)?;
        } else {
            use rustix::fs::{CWD, RenameFlags, renameat_with};
            renameat_with(CWD, &tmp, CWD, path, RenameFlags::NOREPLACE)?;
        }
        Ok(meta)
    })();
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    let meta = written?;
    File::open(dir)?.sync_all()?;
    Ok(meta)
}

/// Returns the current backoff and doubles the next one, up to `max`.
pub fn next_backoff(backoff: &mut Duration, max: Duration) -> Duration {
    let current = *backoff;
    *backoff = (current * 2).min(max);
    current
}

/// ±25 %, so restarted webs do not reconnect in lockstep.
pub fn jitter(d: Duration) -> Duration {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |t| t.subsec_nanos());
    d.mul_f64(0.75 + f64::from(nanos % 1000) / 2000.0)
}

/// `secs` since the epoch as `YYYY-MM-DDTHH:MM:SS` (UTC).
pub fn utc(secs: u64) -> String {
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

/// Milliseconds since the epoch of a `YYYY-MM-DDTHH:MM:SS[.mmm]Z` from this epoch on.
pub fn from_utc(s: &str) -> Option<u64> {
    let (time, ms) = match s.strip_suffix('Z')?.split_once('.') {
        Some((time, ms)) if ms.len() == 3 => (time, ms.parse().ok()?),
        Some(_) => return None,
        None => (s.strip_suffix('Z')?, 0),
    };
    let n = |a: usize, b: usize| time.get(a..b)?.parse::<u64>().ok();
    let (y, m, d) = (n(0, 4)?, n(5, 7)?, n(8, 10)?);
    if time.len() != 19 || y < 1970 || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    // Hinnant's days-from-civil, the inverse of `utc`.
    let y = y - u64::from(m <= 2);
    let doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    let days = (365 * y + y / 4 - y / 100 + y / 400 + doy).checked_sub(719_468)?;
    Some((days * 86_400 + n(11, 13)? * 3600 + n(14, 16)? * 60 + n(17, 19)?) * 1000 + ms)
}

/// `ms` since the epoch as RFC 3339 UTC, to the second: `YYYY-MM-DDTHH:MM:SSZ`.
pub fn rfc3339(ms: u64) -> String {
    format!("{}Z", utc(ms / 1000))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utc_formats_the_epoch_and_a_leap_day() {
        assert_eq!(utc(0), "1970-01-01T00:00:00");
        assert_eq!(utc(951_825_600), "2000-02-29T12:00:00");
        assert_eq!(utc(1_792_368_000), "2026-10-19T00:00:00");
        assert_eq!(rfc3339(1_792_368_000_999), "2026-10-19T00:00:00Z");
    }

    #[test]
    fn from_utc_is_the_inverse() {
        for secs in [0, 951_825_600, 951_868_799, 1_709_251_199, 1_792_368_000] {
            assert_eq!(from_utc(&rfc3339(secs * 1000)), Some(secs * 1000));
            assert_eq!(
                from_utc(&format!("{}.042Z", utc(secs))),
                Some(secs * 1000 + 42)
            );
        }
        for bad in [
            "",
            "Z",
            "2026-10-19",
            "2026-13-01T00:00:00Z",
            "1969-12-31T23:59:59Z",
            "2026-10-19T00:00:00é",
        ] {
            assert_eq!(from_utc(bad), None, "{bad}");
        }
    }

    #[test]
    fn sanitize_keeps_the_sid_alphabet_and_cuts_at_64() {
        assert_eq!(sanitize_sid("n_k3m9x2"), "n_k3m9x2");
        assert_eq!(sanitize_sid("../a b/é-1"), "ab-1");
        assert_eq!(sanitize_sid(""), "");
        assert_eq!(sanitize_sid("/."), "");
        assert_eq!(sanitize_sid(&"x".repeat(100)).len(), 64);
    }

    #[test]
    fn split_never_cuts_a_char_and_respects_the_cap() {
        let s = "aé€😀".repeat(1000);
        for max in [4, 5, 6, 7, 1024] {
            let pieces = split_utf8(&s, max);
            assert!(pieces.iter().all(|p| !p.is_empty() && p.len() <= max));
            assert_eq!(pieces.concat(), s);
        }
        assert!(split_utf8("", 4).is_empty());
        assert_eq!(split_utf8("abc", 4), ["abc"]);
    }

    #[test]
    fn atomic_write_replaces_the_file_with_a_new_inode() {
        use std::os::unix::fs::MetadataExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("b.json");
        let first = atomic_write(&path, b"1").unwrap();
        let second = atomic_write(&path, b"22").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"22");
        assert_ne!(first.ino(), second.ino());
        assert_eq!(second.mode() & 0o777, 0o600);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn backoff_doubles_to_the_cap() {
        let mut b = Duration::from_millis(250);
        let seq: Vec<_> = (0..7)
            .map(|_| next_backoff(&mut b, Duration::from_secs(5)).as_millis())
            .collect();
        assert_eq!(seq, [250, 500, 1000, 2000, 4000, 5000, 5000]);
    }

    #[test]
    fn jitter_stays_within_a_quarter() {
        for _ in 0..100 {
            let j = jitter(Duration::from_secs(4));
            assert!(
                j >= Duration::from_secs(3) && j < Duration::from_secs(5),
                "{j:?}"
            );
        }
    }
}
