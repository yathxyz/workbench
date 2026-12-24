//! The queue of heavy commands on this host (design §3.8.2): a program that lets few of
//! them run at once keeps one small file for each, `jobsDir/<pid>`, that says which
//! agent session it is for and whether it waits or runs.

use std::collections::HashMap;
use std::path::Path;
use std::time::UNIX_EPOCH;

use serde::Deserialize;

use crate::observed::{self, ObservedSession, SKEW, Work};

/// How many files are looked at.
const JOBS_MAX: usize = 512;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JobState {
    Waiting,
    Running,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct Job {
    pid: u32,
    /// The session id its harness gave it.
    pub session: String,
    /// Jobs of one lane wait for each other.
    pub lane: String,
    pub state: JobState,
    /// When it came to that state, in seconds.
    since: u64,
}

impl Job {
    /// In milliseconds, up to one second early.
    pub fn since(&self) -> u64 {
        self.since.saturating_mul(1000)
    }
}

/// The jobs in `dir` at `now`, in milliseconds, whose process lives: one that was killed
/// leaves its file behind.
pub fn jobs(dir: &Path, proc_root: &Path, now: u64) -> Vec<Job> {
    let Ok(files) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut all: Vec<Job> = files
        .take(JOBS_MAX)
        .filter_map(|f| {
            let f = f.ok()?;
            let pid: u32 = f.file_name().to_str()?.parse().ok()?;
            let text = crate::git_metadata::read(&f.path()).ok()?;
            let job: Job = serde_json::from_str(&text).ok()?;
            let live = job.pid == pid && proc_root.join(pid.to_string()).exists();
            // A process that is younger than the file only has the number of the one that
            // left it.
            let written = f.metadata().ok().and_then(|m| m.modified().ok());
            let written = written.and_then(|t| t.duration_since(UNIX_EPOCH).ok());
            let other = (observed::started(proc_root, pid).zip(written))
                .is_some_and(|(start, at)| start > at.as_millis() as u64 + SKEW);
            (live && !other && job.since() <= now).then_some(job)
        })
        .collect();
    all.sort_by_key(|j| (j.since, j.pid));
    all
}

/// A session that waits in one lane of the queue.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Waiting {
    /// The id of its observed record.
    pub id: String,
    pub lane: String,
    /// In milliseconds.
    pub since: u64,
    /// The first to get its turn is 1.
    pub place: usize,
    /// The sessions whose jobs run in the lane, itself left out.
    pub holders: Vec<String>,
}

/// Which sessions of `host` wait, and for whose `jobs`, the oldest wait of a session in a
/// lane first. A job names its session, but not which of its agents gave it: that is the
/// one whose command was open when the job came, the newest if there are several. A job
/// without one was left in the background, and is waited for only by a session whose turn
/// is over.
pub fn waiting<'a>(
    jobs: &[Job],
    host: &str,
    observed: &[&'a ObservedSession],
    work: impl Fn(&str) -> Option<&'a Work>,
) -> Vec<Waiting> {
    let of = |job: &Job| -> Vec<&'a ObservedSession> {
        let all = observed.iter().copied();
        all.filter(|o| o.host == host && o.ended_at.is_none() && o.session_id == job.session)
            .collect()
    };
    let top = |own: &[&'a ObservedSession]| own.iter().copied().find(|o| o.is_top_level());
    let mut found: Vec<Waiting> = Vec::new();
    let mut places: HashMap<&str, usize> = HashMap::new();
    for job in jobs.iter().filter(|j| j.state == JobState::Waiting) {
        let place = places.entry(&job.lane).or_default();
        *place += 1;
        let own = of(job);
        let given = |o: &&'a ObservedSession| {
            let open = work(&o.id)?.open.iter().filter(|c| c.is_command());
            open.map(|c| c.since)
                .filter(|at| *at < job.since() + 1000)
                .max()
        };
        let who = (own.iter().copied())
            .filter_map(|o| Some((given(&o)?, o)))
            .max_by_key(|(at, o)| (*at, o.id.as_str()))
            .map(|(_, o)| o)
            .or_else(|| top(&own).filter(|o| o.turn_is_over()));
        let Some(who) = who else { continue };
        if found.iter().any(|w| w.id == who.id && w.lane == job.lane) {
            continue;
        }
        let mut holders = Vec::new();
        for held in (jobs.iter())
            .filter(|j| j.state == JobState::Running && j.lane == job.lane)
            .filter(|j| j.session != job.session)
        {
            if let Some(o) = top(&of(held))
                && !holders.contains(&o.id)
            {
                holders.push(o.id.clone());
            }
        }
        found.push(Waiting {
            id: who.id.clone(),
            lane: job.lane.clone(),
            since: job.since(),
            place: *place,
            holders,
        });
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_whole_files_of_living_processes_count() {
        let (dir, proc_root) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let file = |name: &str, text: &str| std::fs::write(dir.path().join(name), text).unwrap();
        let job = |pid: u32, state: &str, since: u64| {
            format!(
                r#"{{"pid":{pid},"session":"s-1","lane":"big","state":"{state}","since":{since}}}"#
            )
        };
        for pid in ["11", "12", "14", "15", "16", "18", "19"] {
            std::fs::create_dir(proc_root.path().join(pid)).unwrap();
        }
        std::fs::write(proc_root.path().join("stat"), "btime 4000000000\n").unwrap();
        let young = format!("19 (other) S 1{} 5 0\n", " 0".repeat(17));
        std::fs::write(proc_root.path().join("19/stat"), young).unwrap();
        file("11", &job(11, "waiting", 9));
        file("12", &job(12, "running", 5));
        file("13", &job(13, "running", 5));
        file("14", "{\"pid\":14,");
        file("15", &job(12, "running", 5));
        file("16", &job(16, "resting", 5));
        file("18", &job(18, "waiting", u64::MAX));
        file("19", &job(19, "running", 5));
        file("11.new", &job(11, "running", 9));
        std::fs::create_dir(dir.path().join("17")).unwrap();
        let found = jobs(dir.path(), proc_root.path(), 9000);
        let brief: Vec<_> = found.iter().map(|j| (j.pid, j.state, j.since())).collect();
        assert_eq!(
            brief,
            [(12, JobState::Running, 5000), (11, JobState::Waiting, 9000)]
        );
        assert!(jobs(&dir.path().join("none"), proc_root.path(), 9000).is_empty());
    }
}
