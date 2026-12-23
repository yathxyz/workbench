//! Where a worker works. Its harness reports the folder of the session that started it,
//! so this goes by the folders its calls name.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::OBS_TEXT_MAX;

/// How many calls have to name a repository before the worker counts as working there.
const ENOUGH: u32 = 3;
/// After this many calls the older ones count half, so that a worker can move on.
const RECENT: u32 = 60;

/// The repository a worker works in.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorksIn {
    pub repo: String,
    pub repo_root: String,
}

/// The folder that a worker's call names: the one its command changes to, the one its file
/// is in, or else the one it runs in. Scratch folders say nothing about a project.
pub(crate) fn place(event: &Value) -> Option<PathBuf> {
    let payload = &event["payload"];
    if payload["hook_event_name"] != "PreToolUse" || !payload["agent_id"].is_string() {
        return None;
    }
    let input = &payload["tool_input"];
    let file = || Path::new(input["file_path"].as_str()?).parent();
    let dir = (input["command"]
        .as_str()
        .and_then(changes_to)
        .map(Path::new))
    .or_else(file)
    .or_else(|| payload["cwd"].as_str().map(Path::new))?;
    let fits = dir.is_absolute() && dir.as_os_str().len() <= OBS_TEXT_MAX;
    (fits && !dir.starts_with("/tmp")).then(|| dir.to_owned())
}

/// The first absolute folder that `command` changes to. A quoted one that holds a
/// character that ends a command is passed over.
fn changes_to(command: &str) -> Option<&str> {
    command
        .split([';', '&', '|', '(', '\n'])
        .filter_map(|part| part.trim_start().strip_prefix("cd "))
        .map(str::trim_start)
        .filter_map(|to| match to.chars().next() {
            Some(q @ ('"' | '\'')) => Some(to[1..].split_once(q)?.0),
            _ => to.split([' ', '\t', ')']).next(),
        })
        .find(|to| to.starts_with('/'))
}

/// The repositories a worker's calls have named, by root: the name and how often.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub(super) struct Places(BTreeMap<String, (String, u32)>);

impl Places {
    /// Counts one more call in `at` and gives where the worker works, which is still
    /// `now` while no other place is named more often.
    pub fn count(&mut self, at: WorksIn, now: Option<&WorksIn>) -> Option<WorksIn> {
        self.0.entry(at.repo_root).or_insert((at.repo, 0)).1 += 1;
        if self.0.values().map(|(_, n)| n).sum::<u32>() > RECENT {
            self.0.retain(|_, (_, n)| {
                *n /= 2;
                *n > 0
            });
        }
        let is_now = |root: &String| now.is_some_and(|w| w.repo_root == *root);
        let (root, (repo, n)) = (self.0.iter()).max_by_key(|(root, (_, n))| (*n, is_now(root)))?;
        if *n < ENOUGH {
            return now.cloned();
        }
        Some(WorksIn {
            repo: repo.clone(),
            repo_root: root.clone(),
        })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn call(input: Value) -> Option<String> {
        let payload = json!({"hook_event_name": "PreToolUse", "agent_id": "a", "cwd": "/home/a",
            "tool_input": input});
        place(&json!({"payload": payload})).map(|p| p.to_str().unwrap().to_owned())
    }

    #[test]
    fn a_call_names_the_folder_it_changes_to_or_whose_file_it_takes() {
        let cd = |command: &str| call(json!({"command": command})).unwrap();
        assert_eq!(cd("cd /srv/x && make"), "/srv/x");
        assert_eq!(cd("S=1; cd '/srv/a b'; ls"), "/srv/a b");
        assert_eq!(cd("(cd \"/srv/x\")\ncd /srv/y"), "/srv/x");
        assert_eq!(cd("(cd /srv/x)"), "/srv/x");
        assert_eq!(cd("cd src && cd /srv/x"), "/srv/x");
        assert_eq!(cd("abcd /srv/x; ls"), "/home/a");
        assert_eq!(cd("cd '"), "/home/a");
        assert_eq!(cd("cd '/srv/R&D' && make"), "/home/a");
        assert_eq!(call(json!({"file_path": "/srv/x/a.rs"})).unwrap(), "/srv/x");
        assert_eq!(call(json!({"command": "cd /tmp/x"})), None);
        // The main agent's own folder is reported as it is.
        let main = json!({"hook_event_name": "PreToolUse", "cwd": "/srv/x"});
        assert_eq!(place(&json!({"payload": main})), None);
    }

    #[test]
    fn a_worker_works_where_most_of_its_recent_calls_are() {
        let at = |root: &str| WorksIn {
            repo: root[1..].to_owned(),
            repo_root: root.to_owned(),
        };
        let (mut places, mut now) = (Places::default(), None);
        let mut calls = |root: &str, n: u32| {
            for _ in 0..n {
                now = places.count(at(root), now.as_ref());
            }
            now.clone()
        };
        assert_eq!(calls("/a", 2), None);
        assert_eq!(calls("/a", 1), Some(at("/a")));
        // A look elsewhere changes nothing, nor does as much work there.
        assert_eq!(calls("/b", 3), Some(at("/a")));
        assert_eq!(calls("/b", 1), Some(at("/b")));
        assert_eq!(calls("/a", 200), Some(at("/a")));
        // Long work in one place does not hold it there for as long again.
        assert_eq!(calls("/b", 60), Some(at("/b")));
    }
}
