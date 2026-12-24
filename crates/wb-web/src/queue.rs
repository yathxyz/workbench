//! The queue of heavy commands on this host (design §3.8.2): a program that lets few of
//! them run at once keeps one small file for each, `jobsDir/<pid>`, that says which
//! agent session it is for and whether it waits or runs.

use std::path::Path;

use serde::Deserialize;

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
            (live && job.since() <= now).then_some(job)
        })
        .collect();
    all.sort_by_key(|j| (j.since, j.pid));
    all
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
        for pid in ["11", "12", "14", "15", "16", "18"] {
            std::fs::create_dir(proc_root.path().join(pid)).unwrap();
        }
        file("11", &job(11, "waiting", 9));
        file("12", &job(12, "running", 5));
        file("13", &job(13, "running", 5));
        file("14", "{\"pid\":14,");
        file("15", &job(12, "running", 5));
        file("16", &job(16, "resting", 5));
        file("18", &job(18, "waiting", u64::MAX));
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
