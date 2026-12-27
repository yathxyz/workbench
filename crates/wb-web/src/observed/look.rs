//! What this host shows of its sessions beside the events they send: the processes of the
//! commands they started, the queue of heavy commands, and their own files. Of a process
//! only its name, its times and where its output goes are read, never its command line,
//! which can hold secrets.

use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use crate::queue::Job;

/// Programs that are no work themselves: shells, what wraps another command, what passes
/// another one's output on, and what waits.
const QUIET: [&str; 25] = [
    "awk",
    "bash",
    "cat",
    "cut",
    "dash",
    "env",
    "fish",
    "gawk",
    "grep",
    "head",
    "inotifywait",
    "nohup",
    "nu",
    "pgrep",
    "ps",
    "sed",
    "setsid",
    "sh",
    "sleep",
    "stdbuf",
    "tail",
    "tee",
    "timeout",
    "tr",
    "zsh",
];
const SHELLS: [&str; 6] = ["bash", "dash", "fish", "nu", "sh", "zsh"];
const SLEEPERS: [&str; 2] = ["sleep", "inotifywait"];
/// A loop that sleeps runs short commands in between, to see whether what it waits for
/// is there: only one that lives this long is work.
const SHORT: u64 = 10_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Does {
    Works,
    /// Only shells and what sleeps: it waits for something.
    Waits,
    /// Only programs that listen on a port.
    Serves,
}

/// A command that a session started and that still runs.
#[derive(Debug, PartialEq)]
pub(super) struct Command {
    pub pid: u32,
    /// Claude Code's id for it; not known when the command sent its output elsewhere.
    pub task: Option<String>,
    pub started: u64,
    pub does: Does,
    /// A shell runs it, as one runs each command.
    pub shell: bool,
    /// It has been seen to sleep.
    slept: bool,
}

/// What a session's own file says.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct OwnFile {
    /// When its transcript was last written to.
    pub written: Option<u64>,
    /// When its harness noted that this worker is over.
    pub finished: Option<u64>,
    /// When its owner stopped its turn, if nothing came after that.
    pub stopped: Option<u64>,
}

#[derive(Debug, Default)]
pub(super) struct Seen {
    pub at: u64,
    /// By the process id of the session.
    pub commands: HashMap<u32, Vec<Command>>,
    pub jobs: Vec<Job>,
    /// By the id of the record.
    pub files: HashMap<String, OwnFile>,
}

struct Process {
    pid: u32,
    parent: u32,
    name: String,
    started: u64,
}

impl Process {
    /// `boot` is when the host started, in milliseconds.
    fn read(proc_root: &Path, pid: u32, boot: u64, tick: u64) -> Option<Self> {
        // The kernel cuts a name at 15 bytes, which can be inside a letter.
        let stat = fs::read(proc_root.join(pid.to_string()).join("stat")).ok()?;
        let stat = String::from_utf8_lossy(&stat);
        // The name may hold anything but is closed by the last `)`.
        let (open, close) = (stat.find('(')?, stat.rfind(')')?);
        let mut rest = stat[close + 1..].split_whitespace().skip(1);
        Some(Self {
            pid,
            parent: rest.next()?.parse().ok()?,
            name: stat.get(open + 1..close)?.to_owned(),
            started: boot + rest.nth(17)?.parse::<u64>().ok()? * 1000 / tick,
        })
    }
}

/// The commands that run under each of the `sessions`, by its process id. `before` is
/// what was seen the last time.
pub(super) fn commands(
    proc_root: &Path,
    sessions: &HashSet<u32>,
    before: &HashSet<String>,
    now: u64,
) -> HashMap<u32, Vec<Command>> {
    let mut found: HashMap<u32, Vec<Command>> = HashMap::new();
    let Some(boot) = boot(proc_root) else {
        return found;
    };
    let tick = rustix::param::clock_ticks_per_second();
    let mut below: HashMap<u32, Vec<Process>> = HashMap::new();
    for entry in fs::read_dir(proc_root).into_iter().flatten().flatten() {
        if let Some(pid) = entry.file_name().to_str().and_then(|n| n.parse().ok())
            && let Some(p) = Process::read(proc_root, pid, boot, tick)
        {
            below.entry(p.parent).or_default().push(p);
        }
    }
    let ports = OnceCell::new();
    for session in sessions {
        for root in below.get(session).into_iter().flatten() {
            let mut tree = vec![root];
            let mut at = 0;
            while let Some(p) = tree.get(at) {
                tree.extend(below.get(&p.pid).into_iter().flatten());
                at += 1;
            }
            let task = task(proc_root, root.pid);
            let slept = tree.iter().any(|p| SLEEPERS.contains(&p.name.as_str()))
                || task.as_ref().is_some_and(|t| before.contains(t));
            let quiet =
                |p: &Process| QUIET.contains(&p.name.as_str()) || slept && now < p.started + SHORT;
            let busy: Vec<_> = tree.into_iter().filter(|p| !quiet(p)).collect();
            let serves = |p: &&Process| {
                let ports = ports.get_or_init(|| listening(proc_root));
                fs::read_dir(proc_root.join(p.pid.to_string()).join("fd"))
                    .into_iter()
                    .flatten()
                    .flatten()
                    .filter_map(|fd| fs::read_link(fd.path()).ok())
                    .any(|to| to.to_str().is_some_and(|to| ports.contains(to)))
            };
            let does = match &busy[..] {
                [] => Does::Waits,
                busy if busy.iter().all(serves) => Does::Serves,
                _ => Does::Works,
            };
            found.entry(*session).or_default().push(Command {
                pid: root.pid,
                task,
                started: root.started,
                does,
                shell: SHELLS.contains(&root.name.as_str()),
                slept,
            });
        }
    }
    found
}

/// The tasks among `commands` that have been seen to sleep.
pub(super) fn slept(commands: &HashMap<u32, Vec<Command>>) -> HashSet<String> {
    (commands.values().flatten())
        .filter(|c| c.slept)
        .filter_map(|c| c.task.clone())
        .collect()
}

/// When the process `pid` started, in milliseconds.
pub(crate) fn started(proc_root: &Path, pid: u32) -> Option<u64> {
    let tick = rustix::param::clock_ticks_per_second();
    Some(Process::read(proc_root, pid, boot(proc_root)?, tick)?.started)
}

/// When the host started, in milliseconds.
fn boot(proc_root: &Path) -> Option<u64> {
    let stat = fs::read_to_string(proc_root.join("stat")).ok()?;
    let seconds = stat.lines().find_map(|l| l.strip_prefix("btime "))?;
    Some(seconds.trim().parse::<u64>().ok()? * 1000)
}

/// Claude Code sends the output of each command to `…/tasks/<id>.output`.
fn task(proc_root: &Path, pid: u32) -> Option<String> {
    ["1", "2"].iter().find_map(|fd| {
        let to = fs::read_link(proc_root.join(pid.to_string()).join("fd").join(fd)).ok()?;
        let in_tasks = to.parent()?.file_name()? == "tasks";
        let id = to.file_name()?.to_str()?.strip_suffix(".output")?;
        in_tasks.then(|| id.to_owned())
    })
}

/// The sockets that listen for TCP connections, as a link in `fd` names them.
fn listening(proc_root: &Path) -> HashSet<String> {
    let mut found = HashSet::new();
    for table in ["net/tcp", "net/tcp6"] {
        let text = fs::read_to_string(proc_root.join(table)).unwrap_or_default();
        for line in text.lines().skip(1) {
            let fields: Vec<&str> = line.split_whitespace().collect();
            if let (Some(&"0A"), Some(inode)) = (fields.get(3), fields.get(9)) {
                found.insert(format!("socket:[{inode}]"));
            }
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::symlink;

    use super::*;

    const NOW: u64 = 1_000_000;

    /// A process that started `age` ms before [`NOW`], with what its descriptors lead to.
    fn process(root: &Path, pid: u32, parent: u32, name: &str, age: u64, fds: &[&str]) {
        let dir = root.join(pid.to_string());
        fs::create_dir_all(dir.join("fd")).unwrap();
        let tick = rustix::param::clock_ticks_per_second();
        let start = (NOW - age) * tick / 1000;
        let stat = format!("{pid} ({name}) S {parent}{} {start} 0\n", " 0".repeat(17));
        fs::write(dir.join("stat"), stat).unwrap();
        for (n, to) in fds.iter().enumerate() {
            symlink(to, dir.join("fd").join((n + 1).to_string())).unwrap();
        }
    }

    fn look(root: &Path, before: &[&str]) -> Vec<(Option<String>, Does)> {
        let before = before.iter().map(|s| (*s).to_owned()).collect();
        let mut found = commands(root, &HashSet::from([7]), &before, NOW);
        let mut all: Vec<_> = (found.remove(&7).unwrap_or_default().into_iter())
            .map(|c| (c.task, c.does))
            .collect();
        all.sort_by(|a, b| a.0.cmp(&b.0));
        all
    }

    fn host() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("stat"), "cpu 1\nbtime 0\n").unwrap();
        fs::create_dir(dir.path().join("net")).unwrap();
        fs::write(
            dir.path().join("net/tcp"),
            "  sl local rem st tx tr re uid to inode\n 0: a b 0A 0 0 0 1000 0 55 1\n 1: a b 01 0 0 0 1000 0 56 1\n",
        )
        .unwrap();
        dir
    }

    #[test]
    fn a_command_works_waits_or_serves() {
        let dir = host();
        let root = dir.path();
        let out = |id: &str| format!("/tmp/x/s-1/tasks/{id}.output");
        process(root, 7, 1, "claude", 900_000, &[]);
        // A build behind a filter.
        process(root, 10, 7, "bash", 60_000, &[&out("a")]);
        process(root, 11, 10, "cargo", 59_000, &[]);
        process(root, 12, 10, "tail", 59_000, &[]);
        // A loop, asleep.
        process(root, 20, 7, "bash", 60_000, &[&out("b")]);
        process(root, 21, 20, "sleep", 1_000, &[]);
        // A server started without a shell; a connection is no listening socket.
        process(root, 30, 7, "python3", 60_000, &[&out("c"), "socket:[55]"]);
        process(root, 40, 7, "python3", 60_000, &[&out("d"), "socket:[56]"]);
        // Its output goes elsewhere.
        process(root, 50, 7, "make) (x", 60_000, &["/dev/null"]);
        // Another session's.
        process(root, 60, 8, "cargo", 60_000, &[&out("e")]);
        let some = |id: &str| Some(id.to_owned());
        assert_eq!(
            look(root, &[]),
            [
                (None, Does::Works),
                (some("a"), Does::Works),
                (some("b"), Does::Waits),
                (some("c"), Does::Serves),
                (some("d"), Does::Works),
            ]
        );
    }

    #[test]
    fn a_name_cut_inside_a_letter_is_still_seen() {
        let dir = host();
        let root = dir.path();
        process(root, 7, 1, "claude", 900_000, &[]);
        process(root, 10, 7, "bash", 60_000, &["/tmp/x/s-1/tasks/a.output"]);
        process(root, 11, 10, "bibliothek-pr?", 59_000, &[]);
        let file = root.join("11/stat");
        let mut stat = fs::read(&file).unwrap();
        *stat.iter_mut().find(|b| **b == b'?').unwrap() = 0xc3;
        fs::write(file, stat).unwrap();
        assert_eq!(look(root, &[]), [(Some("a".to_owned()), Does::Works)]);
        assert_eq!(started(root, 11), Some(NOW - 59_000));
    }

    #[test]
    fn a_short_command_of_a_loop_is_no_work() {
        let dir = host();
        let root = dir.path();
        process(root, 7, 1, "claude", 900_000, &[]);
        process(root, 10, 7, "bash", 60_000, &["/t/tasks/a.output"]);
        process(root, 11, 10, "gh", 1_000, &[]);
        // Not known to sleep: it can be one of many short steps.
        assert_eq!(look(root, &[])[0].1, Does::Works);
        assert_eq!(look(root, &["a"])[0].1, Does::Waits);
        // One that lasts is work all the same.
        process(root, 12, 10, "ffmpeg", 30_000, &[]);
        assert_eq!(look(root, &["a"])[0].1, Does::Works);
    }
}
