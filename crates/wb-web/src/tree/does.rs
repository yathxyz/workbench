//! What a call does, in one word, for every client that groups or draws calls.
use serde_json::Value;

use super::record::unwrapped;

const TOOLS: [(&str, &[&str]); 7] = [
    ("run", &["bash", "eval", "monitor", "powershell"]),
    ("read", &["read", "notebookread"]),
    ("search", &["grep", "glob", "find", "ls", "toolsearch"]),
    (
        "edit",
        &["write", "edit", "multiedit", "notebookedit", "apply_patch"],
    ),
    ("web", &["webfetch", "websearch", "web_search"]),
    ("message", &["sendmessage", "subagenthandback"]),
    ("helper", &["agent", "task", "workflow"]),
];

pub(super) fn does(tool: &str, input: &Value) -> &'static str {
    let tool = tool.to_ascii_lowercase();
    let path = input["path"].as_str().unwrap_or_default();
    match TOOLS.iter().find(|(_, names)| names.contains(&&*tool)) {
        Some(("run", _)) => {
            let command = input["command"].as_str();
            command.and_then(|c| looks(&unwrapped(c))).unwrap_or("run")
        }
        // omp reads and writes more than files.
        Some(("read", _)) if path.starts_with("http") => "web",
        Some(("edit", _)) if path.starts_with("agent://") => "message",
        Some((what, _)) => what,
        None => "other",
    }
}

/// `read` or `search` for a shell command that certainly does nothing else. Most agents
/// read files through the shell. Anything this cannot follow is a plain command.
pub(super) fn looks(command: &str) -> Option<&'static str> {
    let mut parts = vec![String::new()];
    let mut quote = None;
    let quiet = command
        .replace("2>&1", "")
        .replace("2>/dev/null", "")
        .replace("2> /dev/null", "");
    let mut chars = quiet.chars();
    while let Some(c) = chars.next() {
        let part = parts.last_mut()?;
        match (c, quote) {
            ('\'', Some('\'')) | ('"', Some('"')) => quote = None,
            (_, Some('\'')) => part.push(c),
            ('`', _) => return None,
            ('$', _) if chars.as_str().starts_with('(') => return None,
            ('\\', _) => part.extend(chars.next()),
            (_, Some(_)) => part.push(c),
            ('\'' | '"', None) => quote = Some(c),
            ('<' | '>' | '(' | ')' | '{' | '}', None) => return None,
            (';' | '|' | '&' | '\n', None) => parts.push(String::new()),
            _ => part.push(c),
        }
    }
    let mut found = None;
    for part in &parts {
        let mut words = part.split_whitespace();
        let Some(word) = words.next() else { continue };
        let has = |flags: &[&str]| {
            let mut args = part.split_whitespace().skip(1);
            args.any(|a| flags.iter().any(|f| a.starts_with(f)))
        };
        let what = match word {
            "cd" | "echo" | "printf" | "true" | "sort" | "uniq" | "cut" | "tr" => {
                // A sort can write its output to a file.
                if word == "sort" && has(&["-o", "--output"]) {
                    return None;
                }
                continue;
            }
            "cat" | "head" | "tail" | "wc" | "nl" | "stat" | "jq" => "read",
            // Its scripts can write and run things; printing lines by number cannot.
            "sed"
                if words.next() == Some("-n")
                    && words
                        .next()
                        .is_some_and(|s| s.chars().all(|c| "0123456789,$p;".contains(c)))
                    && !has(&["-i", "--in"]) =>
            {
                "read"
            }
            "git" => match words.next() {
                Some("log" | "show" | "diff" | "status" | "blame") if !has(&["--output"]) => "read",
                Some("grep" | "ls-files") => "search",
                _ => return None,
            },
            "grep" | "ls" => "search",
            "rg" if !has(&["--pre"]) => "search",
            "find" if !has(&["-delete", "-exec", "-ok", "-fprint", "-fls"]) => "search",
            // An assignment on its own; before a command it may change that.
            _ if words.next().is_none() && word.contains('=') => continue,
            _ => return None,
        };
        found = found.or(Some(what));
    }
    found.filter(|_| quote.is_none())
}

#[cfg(test)]
mod tests {
    use super::does;
    use serde_json::json;

    #[test]
    fn a_shell_command_reads_or_searches_only_if_it_does_nothing_else() {
        for (command, what) in [
            ("sed -n 1,80p web/style.css; cat a.ts", "read"),
            ("cd /x && cat a | sed -n 1,2p | head -3", "read"),
            (
                "S=/tmp/x; grep -n \"a\\|b > c\" -r web 2>&1 | head",
                "search",
            ),
            ("rg 'x; rm y' src && ls", "search"),
            ("git -C /x push", "run"),
            ("git log --oneline -3", "read"),
            ("cat > a <<'E'\nx\nE", "run"),
            ("cat a > b", "run"),
            ("cat a | tee b", "run"),
            ("cat \"$(rm x)\"", "run"),
            ("sed -i s/a/b/ x", "run"),
            ("sed -n -i 1p x", "run"),
            ("sed -n 1p x -i", "run"),
            ("sed -n '/a/w out' x", "run"),
            ("find . -name x -delete", "run"),
            ("grep x y; make", "run"),
            ("cat 'open", "run"),
            ("cd /x", "run"),
            ("", "run"),
        ] {
            assert_eq!(
                does("Bash", &json!({ "command": command })),
                what,
                "{command}"
            );
        }
        assert_eq!(does("Read", &json!({})), "read");
        assert_eq!(does("read", &json!({"path":"https://example.org"})), "web");
        assert_eq!(does("write", &json!({"path":"agent://Main"})), "message");
        assert_eq!(does("bash", &json!({"command":"bash -lc 'cat a'"})), "read");
        assert_eq!(does("mcp__board__add", &json!({})), "other");
    }
}
