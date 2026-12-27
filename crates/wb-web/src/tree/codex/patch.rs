//! What an edit of Codex's does to files, from its own patch and from what Codex tells of it.
use serde_json::Value;

use super::super::entry::{Change, How};

/// The files of a `*** Begin Patch`.
pub(super) fn read(patch: &str) -> Vec<Change> {
    let mut changes: Vec<Change> = Vec::new();
    for line in patch.lines() {
        if let Some(mark) = line.strip_prefix("*** ") {
            let begins = [
                ("Add File: ", How::New),
                ("Update File: ", How::Changed),
                ("Delete File: ", How::Deleted),
            ];
            let file = begins
                .iter()
                .find_map(|(m, how)| Some((mark.strip_prefix(m)?.trim(), *how)));
            if let Some((path, how)) = file {
                changes.push(Change {
                    path: path.to_owned(),
                    how,
                    was: None,
                    diff: String::new(),
                });
            } else if let Some(to) = mark.strip_prefix("Move to: ")
                && let Some(change) = changes.last_mut()
            {
                change.was = Some(std::mem::replace(&mut change.path, to.trim().to_owned()));
                change.how = How::Moved;
            }
        } else if let Some(change) = changes.last_mut() {
            keep(&mut change.diff, line);
        }
    }
    changes
}

/// The `changes` that Codex tells of, by path.
pub(super) fn told(changes: &Value) -> Vec<Change> {
    let changes = changes.as_object().into_iter().flatten();
    let each = changes.map(|(path, change)| {
        let whole = |mark: char| {
            let mut diff = String::new();
            for line in change["content"].as_str().unwrap_or_default().lines() {
                diff.push(mark);
                diff.push_str(line);
                diff.push('\n');
            }
            diff
        };
        let (how, diff) = match change["type"].as_str() {
            Some("add") => (How::New, whole('+')),
            Some("delete") => (How::Deleted, whole('-')),
            _ => {
                let told = change["unified_diff"].as_str().unwrap_or_default();
                // The names of the files stand above the first `@@`.
                let from = match told.starts_with("@@") {
                    true => 0,
                    false => told.find("\n@@").unwrap_or(0),
                };
                let mut diff = String::new();
                for line in told[from..].trim_start_matches('\n').lines() {
                    keep(&mut diff, line);
                }
                (How::Changed, diff)
            }
        };
        match change["move_path"].as_str() {
            Some(to) => Change {
                path: to.to_owned(),
                how: How::Moved,
                was: Some(path.clone()),
                diff,
            },
            None => Change {
                path: path.clone(),
                how,
                was: None,
                diff,
            },
        }
    });
    each.collect()
}

fn keep(diff: &mut String, line: &str) {
    if line.is_empty() {
        diff.push(' ');
    } else if line.starts_with(['+', '-', ' ']) {
        diff.push_str(line);
    } else {
        return;
    }
    diff.push('\n');
}

/// How many lines were added and removed.
pub(super) fn lines(changes: &[Change]) -> [usize; 2] {
    let lines = |mark| {
        let all = changes.iter().flat_map(|c| c.diff.lines());
        all.filter(|l| l.starts_with(mark)).count()
    };
    [lines('+'), lines('-')]
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_patch_and_what_is_told_of_it_give_the_same() {
        let patch = "*** Begin Patch\n*** Add File: a.txt\n+one\n+two\n*** Update File: b.txt\n@@ fn x\n \n-old\n+new\n*** End of File\n*** Update File: c.txt\n*** Move to: d.txt\n*** Delete File: e.txt\n*** End Patch";
        let read = read(patch);
        let told = told(&json!({
            "a.txt": {"type": "add", "content": "one\ntwo\n"},
            "b.txt": {"type": "update", "unified_diff": "@@ -1,2 +1,2 @@\n \n-old\n+new\n\\ No newline at end of file\n", "move_path": null},
            "c.txt": {"type": "update", "unified_diff": "", "move_path": "d.txt"},
            "e.txt": {"type": "delete", "content": "gone\n"},
        }));
        assert_eq!(read[..3], told[..3]);
        assert_eq!((read[3].how, &*read[3].diff), (How::Deleted, ""));
        assert_eq!(told[3].diff, "-gone\n");
        assert_eq!(read[1].diff, " \n-old\n+new\n");
        assert_eq!(
            (&*told[2].path, told[2].was.as_deref()),
            ("d.txt", Some("c.txt"))
        );
        assert_eq!(lines(&read), [3, 1]);
        assert_eq!(lines(&told), [3, 2]);
    }
}
