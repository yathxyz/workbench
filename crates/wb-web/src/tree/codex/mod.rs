//! What the records of a Codex session say. Codex tells most things several times: in the
//! model's own form (`response_item`) and in its own (`event_msg`). What was said is taken
//! from the first. What was done is there only as code, so what came of it is taken from the
//! second, and [`follow`] finds the call that it belongs to.
#[cfg(test)]
mod counts;
mod files;
mod follow;
mod patch;
mod said;
mod script;
#[cfg(test)]
mod tests;
mod usage;

use std::borrow::Cow;

use serde_json::{Map, Value, json};

use super::Kind;
use super::does::looks;
use super::entry::{Entry, Later, Output, given, lines};
use super::record::{
    Block, PARENT_TASK, WAITING, first_line, headline, key, local, placed, readable, tagged,
    unwrapped,
};
pub(super) use files::{Threads, layout};
pub(super) use follow::Thread;
use said::{End, Said, by_owner, cell_of, session_of};

/// How a block belongs to others where no id says so.
#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Tie {
    /// What Codex would tell of this call: the tool, and with what.
    tool: String,
    words: Vec<String>,
    /// The directory of a command.
    place: Option<String>,
    /// All of its input is written out.
    whole: bool,
    /// Codex tells here of a call that is over, and which may stand in the history already.
    told: bool,
    /// The cell or the session in which this call goes on, or for which it waits.
    runs: Option<String>,
    /// The thread that the call started.
    worker: Option<String>,
    /// Of a call: its answer is JSON or nothing, else it was refused. Of an answer: it is JSON.
    json: bool,
}

/// The namespace of the tools for other agents.
const AGENTS: &str = "collaboration";
/// Those of them of which Codex tells when they are done, and which answer with JSON or nothing.
const ANSWERED: [&str; 5] = [
    "spawn_agent",
    "send_message",
    "followup_task",
    "interrupt_agent",
    "stop_agent",
];

/// One block of a record.
enum Part<'a> {
    Words(Words<'a>),
    Call(Call<'a>),
    Result(Told<'a>),
}

struct Words<'a> {
    kind: Kind,
    label: &'static str,
    note: Option<&'static str>,
    text: Cow<'a, str>,
    headline: Option<String>,
    /// The words are there only encrypted.
    sealed: bool,
}

struct Call<'a> {
    id: Option<&'a str>,
    /// The tool's own name, and the group that it is in.
    name: &'a str,
    group: &'a str,
    input: Cow<'a, Value>,
    whole: bool,
    told: bool,
    /// The model made the call itself, not in code.
    direct: bool,
    /// What it says to the other agent is there only encrypted.
    sealed: bool,
}

#[derive(Default)]
struct Told<'a> {
    id: Option<&'a str>,
    said: Said<'a>,
    told: bool,
    worker: Option<String>,
    /// What it did to files.
    changes: Option<&'a Value>,
    /// The command that ran.
    command: Option<String>,
}

fn words<'a>(
    kind: Kind,
    label: &'static str,
    note: Option<&'static str>,
    text: impl Into<Cow<'a, str>>,
) -> Part<'a> {
    Part::Words(Words {
        kind,
        label,
        note,
        text: text.into(),
        headline: None,
        sealed: false,
    })
}

/// Splits the name by which code knows a tool.
fn named(name: &str) -> (&str, &str) {
    match name.strip_prefix("mcp__") {
        Some(rest) => ("mcp", rest.split_once("__").map_or(rest, |(_, tool)| tool)),
        None => name.split_once("__").unwrap_or(("", name)),
    }
}

/// The last name of an agent's path.
fn last(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// A path that can be given as an address.
fn plain(path: &str) -> Cow<'_, str> {
    let Some(coded) = path.strip_prefix("file://") else {
        return path.into();
    };
    let mut bytes = Vec::with_capacity(coded.len());
    let mut rest = coded.as_bytes();
    while let Some((&b, more)) = rest.split_first() {
        let code = (more.get(..2).filter(|_| b == b'%'))
            .and_then(|hex| u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok());
        bytes.push(code.unwrap_or(b));
        rest = if code.is_some() { &more[2..] } else { more };
    }
    String::from_utf8_lossy(&bytes).into_owned().into()
}

/// The field that holds the command.
fn commanded(input: &Value) -> &'static str {
    match input.get("cmd") {
        Some(_) => "cmd",
        None => "command",
    }
}

/// A command without the shell that it was given to.
fn command(input: &Value) -> Option<String> {
    let given = &input[commanded(input)];
    if let Some(line) = given.as_str() {
        return Some(line.to_owned());
    }
    let words: Option<Vec<&str>> = given.as_array()?.iter().map(Value::as_str).collect();
    match words?[..] {
        [_, "-c" | "-lc", line] => Some(line.to_owned()),
        ref words => {
            let simple = |c: char| c.is_alphanumeric() || "-_./:=@%+,".contains(c);
            let quoted = words
                .iter()
                .map(|w| match !w.is_empty() && w.chars().all(simple) {
                    true => (*w).to_owned(),
                    false => format!("'{}'", w.replace('\'', r"'\''")),
                });
            Some(quoted.collect::<Vec<_>>().join(" "))
        }
    }
}

/// The input of a call, and which of its fields another one of the entry stands for.
struct Fields<'a> {
    input: &'a Value,
    taken: Vec<&'a str>,
}

impl<'a> Fields<'a> {
    fn text(&mut self, name: &'static str) -> Option<String> {
        let text = self.input[name].as_str().filter(|s| !s.is_empty())?;
        self.taken.push(name);
        Some(text.to_owned())
    }

    /// The words of a list, or those in a field of each of its parts. It is only stood for
    /// where nothing else is in it.
    fn list(&mut self, name: &'static str, field: &str) -> Option<String> {
        let all = self.input[name].as_array()?;
        let word = |part: &'a Value| part.as_str().or(part[field].as_str());
        let words: Vec<&str> = all.iter().filter_map(word).collect();
        let alone = |part: &Value| part.as_object().is_none_or(|part| part.len() == 1);
        if words.len() == all.len() && all.iter().all(alone) {
            self.taken.push(name);
        }
        Some(words.join(", ")).filter(|s| !s.is_empty())
    }

    fn rest(self) -> Vec<(String, String)> {
        let Some(map) = self.input.as_object() else {
            let whole = given(self.input).map(|text| ("input".to_owned(), text));
            return whole.into_iter().collect();
        };
        let rest = map
            .iter()
            .filter(|(name, _)| !self.taken.contains(&&***name));
        rest.filter_map(|(name, value)| Some((name.clone(), given(value)?)))
            .collect()
    }
}

impl<'a> Call<'a> {
    fn new(id: &'a Value, name: &'a str, group: &'a str, input: Cow<'a, Value>) -> Self {
        Self {
            id: key(id),
            name,
            group: if group.starts_with("mcp__") {
                "mcp"
            } else {
                group
            },
            input,
            whole: true,
            told: false,
            direct: false,
            sealed: false,
        }
    }

    /// One that Codex tells of when it is over.
    fn told(id: &'a Value, name: &'a str, group: &'a str, input: Cow<'a, Value>) -> Self {
        Self {
            told: true,
            ..Self::new(id, name, group, input)
        }
    }

    fn entry(&self) -> Entry {
        let input = &*self.input;
        let mut fields = Fields {
            input,
            taken: Vec::new(),
        };
        let mut entry = Entry {
            does: Some("other"),
            tool: Some(self.name.to_owned()),
            ..Entry::default()
        };
        let does = match (self.group, self.name) {
            // Its own tools have names of their own.
            ("mcp", _) => "other",
            ("web", _) | (_, "web_search") => {
                entry.query = (fields.text("query"))
                    .or_else(|| fields.list("queries", "q"))
                    .or_else(|| fields.list("search_query", "q"))
                    .or_else(|| fields.list("image_query", "q"))
                    .or_else(|| fields.text("pattern"));
                entry.url = fields.text("url");
                // Other pages are named by a number that only the model knows.
                let page = &input["open"][0]["ref_id"];
                if page.as_str().is_some_and(|page| page.starts_with("http")) {
                    entry.url = entry.url.or_else(|| fields.list("open", "ref_id"));
                }
                // Codex saves the one question twice, and what it did shows in the others.
                if input["queries"] == json!([entry.query]) {
                    fields.taken.push("queries");
                }
                if entry.query.is_some() || entry.url.is_some() {
                    fields.taken.push("type");
                }
                "web"
            }
            (_, "exec_command" | "shell" | "shell_command" | "local_shell") => {
                let given = command(input);
                fields
                    .taken
                    .extend(given.as_ref().map(|_| commanded(input)));
                let whole = unwrapped(given.as_deref().unwrap_or_default());
                let (moved, command) = placed(&whole);
                entry.command = Some(command.to_owned());
                entry.directory = match moved {
                    Some(to) if to.starts_with(['/', '~']) => Some(to),
                    moved => {
                        let from = fields.text("workdir").or_else(|| fields.text("cwd"));
                        let from = from.map(|d| plain(&d).into_owned());
                        match (moved, from) {
                            (Some(to), Some(from)) => Some(format!("{from}/{to}")),
                            (to, from) => to.or(from),
                        }
                    }
                };
                looks(&whole).unwrap_or("run")
            }
            (_, "apply_patch") => {
                let field = ["input", "patch"]
                    .into_iter()
                    .find(|f| input[f].is_string());
                let patch = input.as_str().or(field.and_then(|f| input[f].as_str()));
                entry.changes = match patch {
                    Some(patch) => patch::read(patch),
                    None => patch::told(input),
                };
                if !entry.changes.is_empty() {
                    match field {
                        Some(field) => fields.taken.push(field),
                        None => fields.input = &Value::Null,
                    }
                }
                "edit"
            }
            (_, "view_image") => {
                entry.path = fields.text("path").map(|p| plain(&p).into_owned());
                "read"
            }
            (_, "tool_search") => {
                entry.query = fields.text("query");
                "search"
            }
            (_, "spawn_agent") => {
                entry.task = fields.text("message");
                entry.agent_type = fields.text("agent_type");
                "helper"
            }
            (_, "send_message" | "followup_task" | "send_input") => {
                entry.recipient = fields.text("target").or_else(|| fields.text("id"));
                entry.text = fields.text("message");
                "message"
            }
            _ => "other",
        };
        entry.does = Some(does);
        entry.args = fields.rest();
        entry
    }

    /// What it does, on one line.
    fn headline(&self, entry: &Entry) -> String {
        let input = &*self.input;
        let first = |text: &Option<String>| {
            let line = first_line(text.as_deref()?);
            (!line.is_empty()).then(|| line.to_owned())
        };
        let says = match entry.does {
            Some("edit") => {
                let paths: Vec<&str> = entry.changes.iter().map(|c| &*c.path).collect();
                Some(paths.join(", "))
            }
            Some("message") => {
                let to = entry.recipient.as_deref().map(last).unwrap_or_default();
                Some(match first(&entry.text) {
                    Some(text) => format!("to {to}: {text}"),
                    None => format!("to {to}"),
                })
            }
            Some("helper") => key(&input["task_name"])
                .map(str::to_owned)
                .or_else(|| first(&entry.task)),
            Some("web") => first(&entry.query).or_else(|| first(&entry.url)),
            Some("other") => match self.name {
                "update_plan" => {
                    let plan = input["plan"].as_array().into_iter().flatten();
                    let mut now = plan.filter(|step| step["status"] == "in_progress");
                    let now = now.next().and_then(|step| step["step"].as_str());
                    let why = input["explanation"]
                        .as_str()
                        .filter(|s| !s.trim().is_empty());
                    why.or(now).map(|s| first_line(s).to_owned())
                }
                "exec" => input.as_str().map(|code| {
                    let mut lines = code.lines().map(str::trim);
                    let says = lines.find(|l| !l.is_empty() && !l.starts_with("//"));
                    says.unwrap_or_default().to_owned()
                }),
                "wait" | "wait_agent" | "write_stdin" => {
                    let typed = input["chars"].as_str().map(str::trim);
                    let typed = typed.filter(|s| !s.is_empty()).map(str::to_owned);
                    typed.or_else(|| Some(WAITING.to_owned()))
                }
                _ => None,
            },
            _ => (entry.command.as_deref().map(|c| first_line(c).to_owned()))
                .or_else(|| first(&entry.path))
                .or_else(|| first(&entry.query)),
        };
        (says.filter(|s| !s.is_empty())).unwrap_or_else(|| headline(self.name, input, ""))
    }

    /// The cell or the session for which it waits.
    fn runs(&self) -> Option<String> {
        let id = |name: &str| match &self.input[name] {
            Value::String(id) => Some(id.clone()),
            Value::Number(id) => Some(id.to_string()),
            _ => None,
        };
        match self.name {
            "wait" => id("cell_id").map(|id| cell_of(&id)),
            "write_stdin" => id("session_id").map(|id| session_of(&id)),
            _ => None,
        }
    }

    fn tie(&self, entry: &Entry) -> Tie {
        let word = |word: &Option<String>| word.iter().map(|w| last(w).to_owned()).collect();
        let (tool, words) = match entry.does {
            Some("edit") => {
                let paths = entry.changes.iter().map(|c| c.path.clone());
                ("apply_patch", paths.collect())
            }
            Some("web") => ("web", Vec::new()),
            Some("helper") => {
                let name = self.input["task_name"].as_str().map(str::to_owned);
                ("spawn_agent", word(&name))
            }
            Some("message") => ("message", word(&entry.recipient)),
            _ if entry.command.is_some() => ("command", command(&self.input).into_iter().collect()),
            // Code writes every other sign in a name as `_`.
            _ => (self.name, Vec::new()),
        };
        Tie {
            tool: tool.replace(|c: char| !c.is_alphanumeric(), "_"),
            words,
            whole: self.whole,
            place: entry.directory.clone(),
            told: self.told,
            runs: self.runs(),
            worker: None,
            json: self.direct && self.group == AGENTS && ANSWERED.contains(&self.name),
        }
    }

    fn block(self) -> Block<'a> {
        let entry = self.entry();
        let input = &*self.input;
        let text = if let Some(command) = &entry.command {
            command.clone()
        } else if let Some(text) = input.as_str() {
            text.to_owned()
        } else if entry.does == Some("edit") {
            let each = |c: &super::entry::Change| format!("{}\n{}", c.path, c.diff);
            entry
                .changes
                .iter()
                .map(each)
                .collect::<Vec<_>>()
                .join("\n")
        } else if let Some(text) = entry.task.as_ref().or(entry.text.as_ref()) {
            text.clone()
        } else {
            readable(input)
        };
        let mut block = Block::new(Kind::Tool, self.name, text);
        block.headline = Some(self.headline(&entry));
        block.does = entry.does;
        block.sealed = self.sealed && entry.does == Some("helper");
        block.call = self.id;
        if entry.does == Some("edit") {
            block.lines = lines(&entry.changes).filter(|_| self.whole);
            block.files = entry.changes.iter().map(|c| c.path.clone()).collect();
        }
        block.files.extend(entry.path.clone());
        block.tie = Some(self.tie(&entry));
        block
    }
}

impl<'a> Told<'a> {
    /// What stands in place of a text where there is none for the owner.
    fn silent(&self) -> Option<&'static str> {
        match self.said.end {
            _ if !self.said.text.is_empty() => None,
            End::Stopped => Some("Stopped"),
            End::Done if self.worker.is_some() => Some("Started"),
            _ => None,
        }
    }

    fn block(self, call: Option<&Block>) -> Block<'a> {
        let silent = self.silent();
        let label = match self.said.end {
            End::Failed => "Failed",
            End::Stopped => "Stopped",
            _ => "Result",
        };
        let mut block = Block::new(Kind::Result, label, self.said.text);
        block.headline = silent.map(str::to_owned);
        block.call = self.id;
        block.error = self.said.end == End::Failed;
        block.stopped = self.said.end == End::Stopped;
        // What was changed stands in the call, which is told with it.
        if let Some(call) = call.filter(|_| self.changes.is_some() && self.said.end == End::Done) {
            block.lines = call.lines;
            block.files.clone_from(&call.files);
        }
        block.tie = Some(Tie {
            told: self.told,
            runs: self.said.runs,
            worker: self.worker,
            json: self.said.json,
            ..Tie::default()
        });
        block
    }

    fn entry(self) -> Entry {
        let silent = self.silent().is_some();
        let changes = self.changes.filter(|_| self.said.end == End::Done);
        Entry {
            changes: changes.map(patch::told).unwrap_or_default(),
            command: self.command,
            output: (!silent).then(|| Output {
                text: self.said.text.trim_end_matches('\n').to_owned(),
                exit: self.said.exit,
                seconds: self.said.seconds,
            }),
            ..Entry::default()
        }
    }
}

/// The line of a call to another agent, as in the tree. Codex reports such a tool to its hooks
/// under its namespace and its name in one.
pub(super) fn reported(name: &str, input: &Value, cwd: &str) -> Option<String> {
    let name = name.strip_prefix(AGENTS).filter(|name| !name.is_empty())?;
    let mut input = Cow::Borrowed(input);
    // It does not report which words are encrypted. Those have no spaces.
    let sealed = |words: &str| !words.trim().contains(char::is_whitespace);
    if input["message"].as_str().is_some_and(sealed) {
        input
            .to_mut()
            .as_object_mut()
            .map(|map| map.remove("message"));
    }
    let call = Call::new(&Value::Null, name, AGENTS, input);
    let entry = call.entry();
    let says = call.headline(&entry);
    Some(match says.is_empty() {
        true => name.to_owned(),
        false => local(&says, entry.does.unwrap_or_default(), cwd),
    })
}

/// The blocks of a record, always the same ones in the same order.
pub(super) fn blocks(row: &Value) -> Vec<Block<'_>> {
    let mut blocks = Vec::new();
    for part in parts(row) {
        let block = match part {
            Part::Words(w) => {
                let mut block = Block::new(w.kind, w.label, w.text);
                block.note = w.note;
                block.headline = w.headline;
                block.sealed = w.sealed;
                block
            }
            Part::Call(call) => call.block(),
            Part::Result(told) => told.block(blocks.last()),
        };
        blocks.push(block);
    }
    blocks
}

/// Everything that each of the blocks says.
pub(super) fn entries(row: &Value) -> Vec<Later<'_>> {
    let says = |part: Part| match part {
        Part::Words(w) => Entry {
            text: Some(w.text.into_owned()),
            ..Entry::default()
        },
        Part::Call(call) => call.entry(),
        Part::Result(told) => told.entry(),
    };
    let parts = parts(row).into_iter();
    let later = parts.map(|part| Box::new(move || says(part)) as Later);
    later.collect()
}

/// Whether the agent was at rest after this record, where it says so.
pub(super) fn rests(row: &Value) -> Option<bool> {
    let said = row["payload"]["type"].as_str();
    match said.filter(|_| row["type"] == "event_msg")? {
        "task_complete" | "turn_aborted" => Some(true),
        "task_started" => Some(false),
        _ => None,
    }
}

/// Whether a record tells of something that went on when its turn was over. `before` are the
/// records above it, the nearest first.
pub(super) fn late(row: &Value, before: impl Iterator<Item = Value>) -> bool {
    let p = &row["payload"];
    if p["type"] != "item_completed" {
        return false;
    }
    let mut turns = before.filter_map(|row| Some((rests(&row)?, row)));
    (turns.next()).is_some_and(|(over, row)| over || row["payload"]["turn_id"] != p["turn_id"])
}

fn parts(row: &Value) -> Vec<Part<'_>> {
    let p = &row["payload"];
    // The summary for the next model is told with the compaction itself.
    if row["metadata"]["compaction_output"] == true {
        return Vec::new();
    }
    match row["type"].as_str() {
        Some("response_item") => response(p),
        Some("event_msg") => event(p),
        Some("inter_agent_communication") => message(p, p["content"].as_str().unwrap_or_default()),
        Some("compacted") => {
            let mut text = p["message"].as_str().unwrap_or_default();
            // What Codex tells the next model of the summary.
            if text.starts_with("Another language model started") {
                text = text.split_once('\n').map_or("", |(_, rest)| rest.trim());
            }
            let mut history = p["replacement_history"].as_array().into_iter().flatten();
            let summary = |part: &Value| part["type"] == "compaction" && encrypted(part);
            let sealed = text.is_empty() && history.any(summary);
            let mut compacted = Words {
                kind: Kind::Note,
                label: "Compacted",
                note: Some("compaction"),
                text: text.into(),
                headline: None,
                sealed,
            };
            compacted.headline = Some("Compacted".into());
            vec![Part::Words(compacted)]
        }
        _ => Vec::new(),
    }
}

/// What the model was given and gave.
fn response(p: &Value) -> Vec<Part<'_>> {
    let object = |text: &Value| match text.as_str() {
        Some(text) => Cow::Owned(
            serde_json::from_str(text).unwrap_or_else(|_| Value::String(text.to_owned())),
        ),
        None => Cow::Borrowed(&Value::Null),
    };
    let name = key(&p["name"]).unwrap_or("Tool");
    match p["type"].as_str() {
        Some("message") => match p["role"].as_str() {
            Some("assistant") => (texts(&p["content"]).into_iter())
                .map(|(_, text)| words(Kind::Message, "Assistant", None, text))
                .collect(),
            Some("user") => user(p),
            _ => Vec::new(),
        },
        Some("agent_message") => {
            let all: Vec<&str> = texts(&p["content"]).into_iter().map(|(_, t)| t).collect();
            message(p, &all.join("\n"))
        }
        Some("reasoning") => {
            let all: Vec<&str> = (texts(&p["summary"]).into_iter())
                .map(|(_, text)| text)
                .collect();
            vec![words(Kind::Thought, "Thought", None, all.join("\n\n"))]
        }
        Some("function_call") => {
            let group = p["namespace"].as_str().unwrap_or_default();
            let mut input = object(&p["arguments"]);
            // These were not saved in readable words.
            let sealed = p["encrypted_function_args"]
                .as_array()
                .into_iter()
                .flatten();
            let sealed: Vec<&str> = sealed.filter_map(Value::as_str).collect();
            for name in &sealed {
                input.to_mut().as_object_mut().map(|map| map.remove(*name));
            }
            let mut call = Call::new(&p["call_id"], name, group, input);
            call.direct = true;
            call.sealed = sealed.contains(&"message");
            vec![Part::Call(call)]
        }
        Some("custom_tool_call") if name == "exec" => cell(p),
        Some("custom_tool_call") => {
            let input = Cow::Borrowed(&p["input"]);
            vec![Part::Call(Call::new(&p["call_id"], name, "", input))]
        }
        Some("local_shell_call") => {
            let input = json!({"command": p["action"]["command"],
                               "workdir": p["action"]["working_directory"]});
            let call = Call::new(&p["call_id"], "local_shell", "", Cow::Owned(input));
            vec![Part::Call(call)]
        }
        Some("tool_search_call") => {
            let input = Cow::Borrowed(&p["arguments"]);
            vec![Part::Call(Call::new(
                &p["call_id"],
                "tool_search",
                "",
                input,
            ))]
        }
        Some("function_call_output" | "custom_tool_call_output") => {
            let mut said = said::read(&p["output"]);
            vec![Part::Result(Told {
                id: key(&p["call_id"]),
                worker: said.started.take(),
                said,
                ..Told::default()
            })]
        }
        Some("image_generation_call") => picture(p),
        Some("tool_search_output") => {
            let tools = p["tools"].as_array().into_iter().flatten();
            let names: Vec<&str> = tools.filter_map(|t| t["name"].as_str()).collect();
            let said = Said {
                text: names.join("\n").into(),
                ..Said::default()
            };
            vec![Part::Result(Told {
                id: key(&p["call_id"]),
                said,
                ..Told::default()
            })]
        }
        _ => Vec::new(),
    }
}

/// Whether a part of what the model is given says something to the model only.
fn encrypted(part: &Value) -> bool {
    (part["encrypted_content"].as_str()).is_some_and(|words| !words.is_empty())
}

/// The texts of a message, and where each stands in it.
fn texts(content: &Value) -> Vec<(usize, &str)> {
    let parts = content.as_array().into_iter().flatten().enumerate();
    let texts = parts.filter_map(|(n, part)| Some((n, part["text"].as_str()?)));
    texts.filter(|(_, text)| !text.trim().is_empty()).collect()
}

/// A cell of code: a call for each tool in it that the code names.
fn cell(p: &Value) -> Vec<Part<'_>> {
    let code = p["input"].as_str().unwrap_or_default();
    let calls = script::calls(code).into_iter().map(|c| {
        let (group, name) = named(c.tool);
        let mut call = Call::new(&p["call_id"], name, group, Cow::Owned(c.input));
        call.whole = c.whole;
        Part::Call(call)
    });
    let calls: Vec<_> = calls.collect();
    if calls.is_empty() {
        let input = Cow::Borrowed(&p["input"]);
        return vec![Part::Call(Call::new(&p["call_id"], "exec", "", input))];
    }
    calls
}

/// What stands under the role of the user: the owner's words, and what Codex puts there.
fn user(p: &Value) -> Vec<Part<'_>> {
    let kinds = &p["internal_chat_message_metadata_passthrough"]["content_item_kinds"];
    let mut out: Vec<Part> = Vec::new();
    let mut asked = false;
    for (n, text) in texts(&p["content"]) {
        let text = text.trim();
        let inside = |tag: &str| {
            let rest = text.strip_prefix('<')?.strip_prefix(tag)?;
            let rest = rest.strip_prefix('>')?;
            Some(rest.split(&*format!("</{tag}>")).next()?.trim())
        };
        // How it names a picture that comes with the words.
        let picture = |tag: &str| {
            text == format!("</{tag}>")
                || text.starts_with(&format!("<{tag}"))
                    && text.ends_with('>')
                    && !text.contains('\n')
        };
        let marked = || {
            text.starts_with("# AGENTS.md instructions")
                || text.starts_with("Warning: The maximum number of unified exec processes")
                || text.starts_with("Warning: apply_patch was requested via ")
                || [
                    "environment_context",
                    "user_instructions",
                    "INSTRUCTIONS",
                    "skill",
                    "hook_prompt",
                    "goal_context",
                    "codex_internal_context",
                    "recommended_plugins",
                    "agent_message_board_notification",
                ]
                .iter()
                .any(|tag| {
                    let rest = text.strip_prefix('<').and_then(|t| t.strip_prefix(tag));
                    rest.is_some_and(|rest| rest.starts_with(['>', ' ']))
                })
        };
        let own = match kinds[n].as_str() {
            None | Some("" | "unknown") => !marked(),
            Some(kind) => kind.starts_with("user.") && !kind.starts_with("user.goal"),
        };
        if picture("image") || picture("audio") {
            continue;
        }
        // Codex's own mark counts for more than what the words look like.
        let his = kinds[n] == "user.text";
        let inside = |tag: &str| inside(tag).filter(|_| !his);
        if inside("turn_aborted").is_some() {
            continue;
        }
        out.push(if let Some(told) = inside("subagent_notification") {
            notice(told)
        } else if let Some(told) = inside("user_shell_command") {
            let line = |tag: &str| {
                let (_, rest) = told.split_once(&format!("<{tag}>"))?;
                Some(rest.split_once(&format!("</{tag}>"))?.0.trim())
            };
            let command = line("command").unwrap_or(told);
            let text = match line("result") {
                Some(result) => format!("{command}\n{result}"),
                None => command.to_owned(),
            };
            Part::Words(Words {
                kind: Kind::Note,
                label: "Command",
                note: Some("command"),
                text: text.into(),
                headline: Some(first_line(command).to_owned()),
                sealed: false,
            })
        } else if !own {
            Part::Words(Words {
                kind: Kind::Note,
                label: "Context",
                note: Some("context"),
                text: text.into(),
                headline: tagged(text),
                sealed: false,
            })
        } else if !std::mem::replace(&mut asked, true) {
            words(Kind::Turn, "You", None, text)
        } else {
            words(Kind::Note, "You", Some("owner"), text)
        });
    }
    out
}

/// Codex's own word of a helper that is over.
fn notice(told: &str) -> Part<'_> {
    let mut part = Words {
        kind: Kind::Note,
        label: "Notice",
        note: Some("notice"),
        text: told.into(),
        headline: None,
        sealed: false,
    };
    if let Ok(told) = serde_json::from_str::<Value>(told) {
        let name = told["agent_path"].as_str().or(told["agent_id"].as_str());
        let (state, words) = match &told["status"] {
            Value::Object(map) => map.iter().next().map_or(("", ""), |(state, words)| {
                (&**state, words.as_str().unwrap_or_default())
            }),
            state => (state.as_str().unwrap_or_default(), ""),
        };
        let name = last(name.unwrap_or_default());
        part.headline = Some(format!("{name}: {state}"));
        if !words.is_empty() {
            part.text = words.to_owned().into();
        }
    }
    Part::Words(part)
}

/// What one agent wrote to another.
fn message<'a>(p: &'a Value, text: &str) -> Vec<Part<'a>> {
    let (head, body) = match text.split_once("Payload:\n") {
        Some((head, body)) if head.starts_with("Message Type: ") => (head, body),
        _ => ("", text),
    };
    let field = |name: &str| head.lines().find_map(|l| l.strip_prefix(name));
    let body = body.trim();
    let mut part = Words {
        kind: Kind::Note,
        label: "Agent message",
        note: Some("agent"),
        text: body.to_owned().into(),
        headline: None,
        sealed: false,
    };
    if field("Message Type: ") == Some("NEW_TASK") {
        (part.label, part.note) = (PARENT_TASK, Some("task"));
        if body.is_empty() {
            // Its words are saved only for the model.
            part.headline = field("Task name: ").map(|name| last(name).to_owned());
            let mut content = p["content"].as_array().into_iter().flatten();
            part.sealed = content.any(encrypted);
        }
    } else {
        let name = last(p["author"].as_str().unwrap_or_default());
        // The first agent has no other name than the root of the paths.
        let name = if name == "root" { "" } else { name };
        part.headline = Some(match (name, first_line(body)) {
            ("", line) => line.to_owned(),
            (name, "") => name.to_owned(),
            (name, line) => format!("{name}: {line}"),
        });
    }
    vec![Part::Words(part)]
}

/// A call together with what came of it.
fn over<'a>(call: Call<'a>, said: Said<'a>, worker: Option<String>) -> Vec<Part<'a>> {
    let id = call.id;
    let told = Told {
        id,
        said,
        told: true,
        worker,
        changes: None,
        command: None,
    };
    vec![Part::Call(call), Part::Result(told)]
}

/// What Codex tells of its own work.
fn event(p: &Value) -> Vec<Part<'_>> {
    match p["type"].as_str() {
        Some("item_completed") => item(&p["item"], &p["item"]["id"]),
        Some("patch_apply_end") => edit(p, &p["call_id"]),
        Some("sub_agent_activity") => helper(p, &p["event_id"]),
        Some("web_search_end") => search(p, &p["call_id"]),
        Some("mcp_tool_call_end") => {
            let asked = &p["invocation"];
            let result = &p["result"];
            let failed = result["Err"].as_str();
            tool(
                &p["call_id"],
                &asked["tool"],
                "mcp",
                &asked["arguments"],
                content(&result["Ok"]["content"]),
                failed,
                result["Ok"]["is_error"] == true || result["Ok"]["isError"] == true,
            )
        }
        Some("turn_aborted") => {
            let mut out = vec![words(
                Kind::Note,
                "Interrupted",
                Some("interruption"),
                "Interrupted",
            )];
            out.extend(broken(p));
            out
        }
        Some("task_complete") => broken(p).into_iter().collect(),
        _ => Vec::new(),
    }
}

/// The error that ended a turn.
fn broken(p: &Value) -> Option<Part<'_>> {
    let text = p["error"]["message"].as_str().or(p["error"].as_str())?;
    Some(words(Kind::Error, "Error", None, text))
}

fn seconds(duration: &Value) -> Option<f64> {
    let nanos = duration["nanos"].as_f64().unwrap_or_default();
    Some(duration["secs"].as_f64()? + nanos / 1e9)
}

/// The text of what a tool of someone else's gave.
fn content(parts: &Value) -> Cow<'_, str> {
    match parts.is_null() {
        true => "".into(),
        false => said::read(parts).text,
    }
}

fn tool<'a>(
    id: &'a Value,
    name: &'a Value,
    group: &'a str,
    input: &'a Value,
    text: Cow<'a, str>,
    error: Option<&'a str>,
    failed: bool,
) -> Vec<Part<'a>> {
    let name = key(name).unwrap_or("Tool");
    let mut said = Said {
        text,
        ..Said::default()
    };
    if let Some(error) = error {
        said.text = error.into();
    }
    if failed || error.is_some() {
        said.end = match by_owner(&said.text) {
            true => End::Stopped,
            false => End::Failed,
        };
    }
    over(
        Call::told(id, name, group, Cow::Borrowed(input)),
        said,
        None,
    )
}

/// How a command or an edit ended.
fn ended(status: &Value, text: &str) -> End {
    match status.as_str() {
        // Codex also says so of what it could not start.
        Some("declined") if by_owner(text) => End::Stopped,
        Some("failed" | "declined") => End::Failed,
        _ => End::Done,
    }
}

fn item<'a>(item: &'a Value, id: &'a Value) -> Vec<Part<'a>> {
    match item["type"].as_str() {
        Some("CommandExecution") => {
            // The owner's own commands are told as his words.
            if matches!(
                item["source"].as_str(),
                Some("user_shell" | "unified_exec_interaction")
            ) {
                return Vec::new();
            }
            let input = json!({"command": item["command"], "cwd": item["cwd"]});
            let text = item["aggregated_output"].as_str().unwrap_or_default();
            // Codex writes -1 where there is no code.
            let exit = item["exit_code"].as_i64().filter(|code| *code >= 0);
            let said = Said {
                text: text.into(),
                end: ended(&item["status"], text),
                exit,
                seconds: seconds(&item["duration"]),
                ..Said::default()
            };
            let call = Call::told(id, "exec_command", "", Cow::Owned(input));
            let command = call.entry().command;
            let mut both = over(call, said, None);
            if let Some(Part::Result(result)) = both.last_mut() {
                result.command = command;
            }
            both
        }
        Some("FileChange") => edit(item, id),
        Some("McpToolCall") => tool(
            id,
            &item["tool"],
            "mcp",
            &item["arguments"],
            content(&item["result"]["content"]),
            item["error"]["message"].as_str(),
            item["status"] == "failed",
        ),
        Some("DynamicToolCall") => tool(
            id,
            &item["tool"],
            item["namespace"].as_str().unwrap_or_default(),
            &item["arguments"],
            content(&item["content_items"]),
            item["error"].as_str(),
            item["success"] == false,
        ),
        Some("WebSearch") => search(item, id),
        Some("Extension") if item["kind"] == "web.search" => search(item, id),
        Some("Extension") if item["kind"] == "image_gen.generation" => picture(item),
        Some("ImageView") => {
            let input = Cow::Owned(json!({"path": item["path"]}));
            let call = Call::told(id, "view_image", "", input);
            over(call, Said::default(), None)
        }
        Some("SubAgentActivity") => helper(item, id),
        Some("CollabAgentToolCall") => {
            let name = match item["tool"].as_str() {
                Some("spawn_agent" | "spawnAgent") => "spawn_agent",
                Some("send_input" | "sendInput") => "send_input",
                // The others change nothing that is not told elsewhere.
                _ => return Vec::new(),
            };
            let to = key(&item["receiver_thread_ids"][0]);
            let target = to.filter(|_| name != "spawn_agent");
            let input = json!({"message": item["prompt"], "target": target});
            let said = Said {
                end: ended(&item["status"], ""),
                ..Said::default()
            };
            let worker = to.filter(|_| name == "spawn_agent");
            let worker = worker.map(str::to_owned);
            over(Call::told(id, name, "", Cow::Owned(input)), said, worker)
        }
        // Thinking in the open is not in the model's own form.
        Some("Reasoning") if item["summary_text"].as_array().is_none_or(Vec::is_empty) => {
            let raw = item["raw_content"].as_array().into_iter().flatten();
            let raw: Vec<&str> = raw.filter_map(Value::as_str).collect();
            match raw.is_empty() {
                true => Vec::new(),
                false => vec![words(Kind::Thought, "Thought", None, raw.join("\n\n"))],
            }
        }
        _ => Vec::new(),
    }
}

fn edit<'a>(p: &'a Value, id: &'a Value) -> Vec<Part<'a>> {
    let part = |name: &str| p[name].as_str().unwrap_or_default();
    let (out, err) = (part("stdout"), part("stderr"));
    let text: Cow<str> = match (out, err) {
        (out, "") => out.into(),
        ("", err) => err.into(),
        (out, err) => format!("{out}\n{err}").into(),
    };
    let end = match p["success"] == false && p["status"].is_null() {
        true => End::Failed,
        false => ended(&p["status"], &text),
    };
    let said = Said {
        text,
        end,
        ..Said::default()
    };
    let call = Call::told(id, "apply_patch", "", Cow::Borrowed(&p["changes"]));
    let mut both = over(call, said, None);
    if let Some(Part::Result(result)) = both.last_mut() {
        result.changes = Some(&p["changes"]);
    }
    both
}

fn search<'a>(p: &'a Value, id: &'a Value) -> Vec<Part<'a>> {
    let mut input = match &p["action"] {
        Value::Object(action) => action.clone(),
        _ => Map::new(),
    };
    if input.get("query").is_none_or(Value::is_null) && p["query"].is_string() {
        input.insert("query".into(), p["query"].clone());
    }
    let found = p["results"].as_array().into_iter().flatten();
    let found: Vec<String> = found
        .filter_map(|r| {
            let words = [&r["title"], &r["url"]];
            let words: Vec<&str> = words.iter().filter_map(|w| w.as_str()).collect();
            (!words.is_empty()).then(|| words.join("\n"))
        })
        .collect();
    let said = Said {
        text: found.join("\n\n").into(),
        ..Said::default()
    };
    let call = Call::told(id, "web_search", "", Cow::Owned(Value::Object(input)));
    over(call, said, None)
}

/// A picture that was made.
fn picture(p: &Value) -> Vec<Part<'_>> {
    let prompt = p.get("revised_prompt").unwrap_or(&p["revisedPrompt"]);
    let input = Cow::Owned(json!({"prompt": prompt}));
    let said = Said {
        end: ended(&p["status"], ""),
        ..Said::default()
    };
    over(
        Call::told(&p["id"], "image_generation", "", input),
        said,
        None,
    )
}

/// Something between this agent and a helper.
fn helper<'a>(p: &'a Value, id: &'a Value) -> Vec<Part<'a>> {
    let path = p["agent_path"].as_str().unwrap_or_default();
    let (name, input) = match p["kind"].as_str() {
        Some("started") => ("spawn_agent", json!({"task_name": last(path)})),
        Some("interacted") => ("send_message", json!({"target": path})),
        Some("interrupted") => ("interrupt_agent", json!({"target": path})),
        _ => return Vec::new(),
    };
    let worker = key(&p["agent_thread_id"]).filter(|_| name == "spawn_agent");
    let call = Call::told(id, name, "", Cow::Owned(input));
    over(call, Said::default(), worker.map(str::to_owned))
}
