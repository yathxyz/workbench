//! What a tool of Codex's said, without the lines that Codex writes above it.
use std::borrow::Cow;

use serde_json::Value;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(super) enum End {
    #[default]
    Done,
    Failed,
    /// The owner stopped or refused the call.
    Stopped,
    /// It goes on, or its command does.
    Open,
}

#[derive(Debug, Default, PartialEq)]
pub(super) struct Said<'a> {
    pub text: Cow<'a, str>,
    pub end: End,
    pub exit: Option<i64>,
    pub seconds: Option<f64>,
    /// The cell or the session in which it goes on.
    pub runs: Option<String>,
    /// The helper that it started.
    pub started: Option<String>,
    /// All of it was one object of JSON.
    pub json: bool,
}

/// How a call that could not be made begins its answer.
const REFUSED: [&str; 7] = [
    "apply_patch verification failed",
    "exec_command failed",
    "write_stdin failed",
    "failed to parse",
    "unsupported call",
    "tool call error",
    "Script error:",
];

/// The text of an output, which is one or a list of parts.
fn whole(output: &Value) -> Cow<'_, str> {
    let Some(parts) = output.as_array() else {
        return output.as_str().map_or_else(
            || match output {
                Value::Null => "".into(),
                other => other.to_string().into(),
            },
            Cow::from,
        );
    };
    let mut text = String::new();
    for part in parts {
        if !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(part["text"].as_str().unwrap_or("[non-text result]"));
    }
    text.into()
}

pub(super) fn read(output: &Value) -> Said<'_> {
    let mut said = Said::default();
    let text = whole(output);
    let Some(start) = head(&text, &mut said) else {
        let mut said = Said {
            text,
            ..Said::default()
        };
        said.object();
        said.judge();
        return said;
    };
    let cell = text.starts_with("Script ");
    said.text = match text {
        Cow::Borrowed(text) => text[start..].into(),
        Cow::Owned(mut text) => {
            text.drain(..start);
            text.into()
        }
    };
    // What stands below the lines of a command or another tool is its own.
    if cell {
        said.object();
    }
    said.judge();
    said
}

/// Reads the lines above an output, and gives where that begins; none when there are no
/// such lines and all of it is the tool's.
fn head(text: &str, said: &mut Said) -> Option<usize> {
    let mut at = 0;
    for line in text.split_inclusive('\n').take(12) {
        let begin = at;
        at += line.len();
        let line = line.trim_end();
        let number = |s: &str| s.trim().trim_end_matches(" seconds").parse::<f64>().ok();
        if let Some(cell) = line.strip_prefix("Script running with cell ID ") {
            (said.end, said.runs) = (End::Open, Some(cell_of(cell)));
        } else if let Some(session) = line.strip_prefix("Process running with session ID ") {
            (said.end, said.runs) = (End::Open, Some(session_of(session)));
        } else if let Some(code) = (line.strip_prefix("Process exited with code "))
            .or_else(|| line.strip_prefix("Exit code: "))
        {
            said.exit = Some(code.parse().ok()?);
        } else if let Some(time) =
            (line.strip_prefix("Wall time: ")).or_else(|| line.strip_prefix("Wall time "))
        {
            said.seconds = Some(number(time)?);
        } else if line == "Script failed" {
            said.end = End::Failed;
        } else if line == "Script terminated" || line.starts_with("aborted by user") {
            said.end = End::Stopped;
        } else if line == "Output:" {
            return Some(at);
        } else if !(line == "Script completed"
            || line.starts_with("Chunk ID: ")
            || line.starts_with("Original token count: ")
            || line.starts_with("Total output lines: ")
            // An empty line separates the parts of an older one.
            || line.is_empty() && begin > 0)
        {
            return None;
        }
    }
    (at == text.len() && (said.end == End::Stopped || said.runs.is_some())).then_some(at)
}

pub(super) fn cell_of(id: &str) -> String {
    format!("cell {id}")
}

pub(super) fn session_of(id: &str) -> String {
    format!("session {id}")
}

impl Said<'_> {
    /// A cell that hands on the answer of its one command as it got it.
    fn object(&mut self) {
        let text = self.text.trim();
        if !(text.starts_with('{') && text.ends_with('}')) {
            return;
        }
        let Ok(mut told) = serde_json::from_str::<Value>(text) else {
            return;
        };
        self.json = true;
        if let Some(seconds) = told["wall_time_seconds"].as_f64()
            && let Value::String(output) = told["output"].take()
        {
            self.exit = told["exit_code"].as_i64();
            if let Some(session) = told["session_id"].as_i64().filter(|_| self.exit.is_none()) {
                (self.end, self.runs) = (End::Open, Some(session_of(&session.to_string())));
            }
            self.seconds = Some(seconds);
            self.text = output.into();
        } else if let Some(id) = told["agent_id"].as_str()
            && told.get("nickname").is_some()
        {
            self.started = Some(id.to_owned());
            self.text = "".into();
        } else if told["timed_out"].is_boolean()
            && let Value::String(words) = told["message"].take()
        {
            self.text = words.into();
        }
    }

    fn judge(&mut self) {
        let refused = || REFUSED.iter().any(|r| self.text.starts_with(r));
        if self.end == End::Done && self.exit.map_or_else(refused, |code| code != 0) {
            self.end = End::Failed;
        }
        if self.end == End::Failed && self.exit.is_none() && by_owner(&self.text) {
            self.end = End::Stopped;
        }
    }
}

/// Whether the owner said no to it.
pub(super) fn by_owner(text: &str) -> bool {
    let start = &text[..text.floor_char_boundary(1024.min(text.len()))];
    start.contains("rejected by user")
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn text(output: &str) -> (String, End, Option<i64>, Option<f64>, Option<String>) {
        let output = json!(output);
        let said = read(&output);
        (
            said.text.into_owned(),
            said.end,
            said.exit,
            said.seconds,
            said.runs,
        )
    }

    #[test]
    fn takes_the_lines_of_codex_off() {
        for (output, said) in [
            ("plain", ("plain", End::Done, None, None, None)),
            ("", ("", End::Done, None, None, None)),
            (
                "Chunk ID: 1a\nWall time: 0.5000 seconds\nProcess exited with code 1\nOriginal token count: 4\nOutput:\nno\n",
                ("no\n", End::Failed, Some(1), Some(0.5), None),
            ),
            (
                "Wall time: 10.0 seconds\nProcess running with session ID 42\nOutput:\n",
                ("", End::Open, None, Some(10.0), Some("session 42")),
            ),
            (
                "Exit code: 0\nWall time: 0 seconds\nOutput:\nSuccess.",
                ("Success.", End::Done, Some(0), Some(0.0), None),
            ),
            (
                "Script running with cell ID 7\nWall time 10.0 seconds\nOutput:\n",
                ("", End::Open, None, Some(10.0), Some("cell 7")),
            ),
            (
                "Wall time: 3.2 seconds\naborted by user",
                ("", End::Stopped, None, Some(3.2), None),
            ),
            (
                "aborted by user after 3.2s",
                ("", End::Stopped, None, None, None),
            ),
            (
                "apply_patch verification failed: no such line",
                (
                    "apply_patch verification failed: no such line",
                    End::Failed,
                    None,
                    None,
                    None,
                ),
            ),
            (
                "Exit code: 0\nOutput:\nfailed to parse 2 of 9",
                ("failed to parse 2 of 9", End::Done, Some(0), None, None),
            ),
            (
                "Process exited with code 0\nOutput:\n{\"wall_time_seconds\":1,\"output\":\"x\",\"exit_code\":2}",
                (
                    "{\"wall_time_seconds\":1,\"output\":\"x\",\"exit_code\":2}",
                    End::Done,
                    Some(0),
                    None,
                    None,
                ),
            ),
            // The tool's own words.
            (
                "Exit code: 3\nis what the page says",
                (
                    "Exit code: 3\nis what the page says",
                    End::Done,
                    None,
                    None,
                    None,
                ),
            ),
        ] {
            let (t, end, exit, seconds, runs) = said;
            let said = (t.to_owned(), end, exit, seconds, runs.map(str::to_owned));
            assert_eq!(text(output), said, "{output}");
        }
    }

    #[test]
    fn reads_the_parts_of_a_cell() {
        let cell = |status: &str, more: &[&str]| {
            let head = format!("{status}\nWall time 0.2 seconds\nOutput:\n");
            let mut parts = vec![json!({"type": "input_text", "text": head})];
            parts.extend(
                more.iter()
                    .map(|t| json!({"type": "input_text", "text": t})),
            );
            json!(parts)
        };
        let output = cell("Script completed", &["one", "two"]);
        assert_eq!(read(&output).text, "one\ntwo");
        let output = cell(
            "Script completed",
            &[r#"{"chunk_id":"a","wall_time_seconds":0.1,"exit_code":2,"output":"bad\n"}"#],
        );
        let said = read(&output);
        assert_eq!(
            (&*said.text, said.end, said.exit),
            ("bad\n", End::Failed, Some(2))
        );
        let output = cell(
            "Script failed",
            &["Script error:\nexec_command failed: rejected by user"],
        );
        assert_eq!(read(&output).end, End::Stopped);
        let output = json!([{"type": "input_image", "image_url": "data:"}]);
        assert_eq!(read(&output).text, "[non-text result]");
    }
}
