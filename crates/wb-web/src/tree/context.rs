//! What the model had in front of it at an entry, and where a fork from there starts.
//! The index knows only how the records follow each other; the rest is read from them
//! when someone asks.
use std::collections::BTreeSet;
use std::fs::File;
use std::io;
use std::os::unix::fs::FileExt;

use serde::Serialize;
use serde_json::Value;

use super::index::Index;
use super::record::{key, typed};
use super::{FORK_TEXT_MAX, Kind, Node};
use crate::observed::excerpt;

/// Of what was attached, the newest.
const ATTACHED_MAX: usize = 64;

/// A record that has an id, in the order of the file.
pub(super) struct Record {
    /// The record it continues.
    pub before: Option<usize>,
    /// It names one that is not in the file.
    pub broken: bool,
    pub what: What,
    pub start: u64,
    pub len: usize,
    /// Its rows, as positions in the index's.
    pub rows: std::ops::Range<usize>,
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum What {
    /// Said by the user's side or the agent.
    Message,
    /// omp's record of a compaction, with its summary.
    Compaction,
    /// Claude Code's, whose summary is a record of its own.
    Boundary,
    Summary,
    /// Names files or instructions that went to the model.
    Attachment,
    Other,
}

impl What {
    pub fn of(row: &Value) -> Self {
        match row["type"].as_str() {
            Some("user") if row["isCompactSummary"] == true => Self::Summary,
            Some("user" | "assistant" | "message") => Self::Message,
            Some("compaction") => Self::Compaction,
            Some("system") if row["subtype"] == "compact_boundary" => Self::Boundary,
            Some("attachment") if !attached(&row["attachment"]).is_empty() => Self::Attachment,
            _ => Self::Other,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub(super) struct Attached {
    kind: &'static str,
    path: String,
}

fn attached(a: &Value) -> Vec<Attached> {
    let one = |kind, path: &Value| {
        key(path).map(|path| Attached {
            kind,
            path: path.to_owned(),
        })
    };
    let each = |kind, list: &Value| {
        let list = list.as_array().into_iter().flatten();
        list.filter_map(|item| one(kind, &item["path"])).collect()
    };
    match a["type"].as_str() {
        Some("instructions") => each("instructions", &a["files"]),
        Some("nested_memory") => one("instructions", &a["path"]).into_iter().collect(),
        Some("invoked_skills") => each("skill", &a["skills"]),
        Some("file" | "compact_file_reference" | "edited_text_file") => {
            one("file", &a["filename"]).into_iter().collect()
        }
        _ => Vec::new(),
    }
}

/// What the last model response up to the entry says that it was given and gave.
#[derive(Serialize)]
pub(super) struct Tokens {
    input: u64,
    output: u64,
    /// The row of that response.
    node: usize,
}

#[derive(Serialize)]
pub(super) struct Compacted {
    node: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    at: Option<u64>,
    /// Entries of this conversation that the model no longer had.
    entries: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    trigger: Option<String>,
    #[serde(rename = "tokensBefore", skip_serializing_if = "Option::is_none")]
    before: Option<u64>,
    #[serde(rename = "tokensAfter", skip_serializing_if = "Option::is_none")]
    after: Option<u64>,
}

#[derive(Default, Serialize)]
pub(super) struct Attachments {
    /// How many there are; `items` holds the newest first.
    total: usize,
    items: Vec<Attached>,
}

#[derive(Serialize)]
pub(super) struct Draft {
    text: String,
    /// The message is longer than a fork takes, and `text` only its start.
    cut: bool,
    /// Files and pictures in the message, which a draft cannot carry.
    files: usize,
}

/// Where the conversation stands at an entry.
pub(super) struct Cut {
    /// The last record that counts; none before the first message.
    pub last: Option<usize>,
    /// The entry is the owner's own message, which the draft replaces.
    pub own: bool,
}

#[derive(Default)]
pub(super) struct Context {
    /// Rows, in order.
    pub entries: Vec<usize>,
    pub tokens: Option<Tokens>,
    pub attached: Attachments,
    pub compacted: Option<Compacted>,
}

const GONE: &str = "what was before it is not in the transcript";

impl Index {
    fn value(&self, file: &File, record: usize) -> io::Result<Value> {
        let r = &self.records[record];
        let mut bytes = vec![0; r.len];
        file.read_exact_at(&mut bytes, r.start)?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    /// From a record back to the first one, over compactions.
    fn back(&self, from: Option<usize>) -> impl Iterator<Item = usize> {
        std::iter::successors(from, |&r| self.records[r].before)
    }

    /// The model response a record belongs to, by its first row: that of the call for a
    /// result.
    fn round(&self, record: usize) -> Option<usize> {
        let n = self.rows[self.records[record].rows.clone()].first()?;
        match n.kind {
            Kind::Result => self.rows[n.parent? - 1].step,
            _ => n.step,
        }
    }

    /// The end of the round a record belongs to: a call without its result is no place to
    /// go on from.
    fn closed(&self, record: usize) -> Result<usize, &'static str> {
        let Some(round) = self.round(record) else {
            return Ok(record);
        };
        let open = |n: &Node| n.step == Some(round) && n.kind == Kind::Tool && n.state.is_none();
        if self.rows[round - 1..].iter().any(open) {
            return Err("a call of that round has no result yet");
        }
        let end = (record..self.records.len()).rfind(|&r| self.round(r) == Some(round));
        Ok(end.unwrap_or(record))
    }

    /// An own message stands for what was before it, anything else for what was after it.
    pub fn cut(&self, id: usize) -> Result<Cut, &'static str> {
        let Some(record) = self.record_of(id) else {
            return Err("nothing is stored for it");
        };
        let own = self.rows[id - 1].kind == Kind::Turn;
        let last = if own {
            let mut before = self.back(Some(record)).skip(1);
            let said = before.find(|&r| !self.records[r].rows.is_empty());
            let first = said.is_none();
            if first && self.back(Some(record)).any(|r| self.records[r].broken) {
                return Err(GONE);
            }
            said
        } else if self.records[record].what == What::Boundary {
            // The boundary itself holds nothing.
            let summary =
                (record + 1..self.records.len()).find(|&r| self.records[r].what == What::Summary);
            Some(summary.ok_or("its summary is not in the transcript")?)
        } else {
            Some(record)
        };
        match last.map(|r| self.records[r].what) {
            Some(What::Boundary) => return Err(GONE),
            // Claude Code keeps no place there.
            Some(What::Attachment | What::Other) => {
                return Err("it was added to a running turn; choose the entry before or after it");
            }
            _ => {}
        }
        Ok(Cut {
            last: last.map(|r| self.closed(r)).transpose()?,
            own,
        })
    }

    /// The records of a line, with everything of its rounds up to `last`: calls made at
    /// once can stand beside the line.
    fn rounded(&self, mut line: BTreeSet<usize>, last: usize) -> BTreeSet<usize> {
        let rounds: BTreeSet<usize> = line.iter().filter_map(|&r| self.round(r)).collect();
        line.extend((0..=last).filter(|&r| self.round(r).is_some_and(|n| rounds.contains(&n))));
        line
    }

    /// Whether the session still goes through a record.
    pub fn current(&self, record: usize) -> bool {
        let Some(leaf) = self.records.iter().rposition(|r| !r.rows.is_empty()) else {
            return false;
        };
        let line = self.back(Some(leaf)).collect();
        self.rounded(line, leaf).contains(&record)
    }

    pub fn context(&self, file: &File, last: Option<usize>) -> io::Result<Context> {
        let mut held = BTreeSet::new();
        let mut compaction = None;
        let mut kept_from = None;
        let known = |id: &Value| self.links.get(key(id)?)?.record;
        for r in self.back(last) {
            // After a compaction only what it kept counts.
            if compaction.is_some() && kept_from.is_none() {
                break;
            }
            held.insert(r);
            if Some(r) == kept_from {
                break;
            }
            let compacts = matches!(self.records[r].what, What::Compaction | What::Boundary);
            if compacts && compaction.is_none() {
                let row = self.value(file, r)?;
                kept_from = known(&row["firstKeptEntryId"]);
                let kept = &row["compactMetadata"]["preservedMessages"]["uuids"];
                held.extend(kept.as_array().into_iter().flatten().filter_map(known));
                compaction = Some((r, row));
            }
        }
        let held = last.map_or_else(BTreeSet::new, |last| self.rounded(held, last));
        let rows = |r: usize| self.records[r].rows.clone().map(|i| i + 1);
        let entries = held.iter().flat_map(|&r| rows(r)).collect();

        let since = compaction.as_ref().map_or(0, |(r, _)| *r);
        let mut tokens = None;
        for &r in held.iter().rev().take_while(|&&r| r >= since) {
            let node = match self.records[r].rows.clone().next_back() {
                Some(i) if self.rows[i].step.is_some() => i + 1,
                _ => continue,
            };
            let row = self.value(file, r)?;
            if let Some((input, output)) = usage(&row["message"]["usage"]) {
                tokens = Some(Tokens {
                    input,
                    output,
                    node,
                });
                break;
            }
        }

        let mut attachments: Vec<Attached> = Vec::new();
        for &r in held.iter().rev() {
            if self.records[r].what == What::Attachment {
                for a in attached(&self.value(file, r)?["attachment"]) {
                    if !attachments.contains(&a) {
                        attachments.push(a);
                    }
                }
            }
        }
        let total = attachments.len();
        attachments.truncate(ATTACHED_MAX);

        let compacted = compaction.and_then(|(r, row)| {
            let node = rows(r).next()?;
            let line = self.back(self.records[r].before).collect();
            let facts = &row["compactMetadata"];
            let number = |a: &Value, b: &Value| a.as_u64().or(b.as_u64());
            Some(Compacted {
                node,
                at: self.rows[node - 1].at,
                entries: (self.rounded(line, r).difference(&held))
                    .map(|&r| self.records[r].rows.len())
                    .sum(),
                trigger: facts["trigger"].as_str().map(|s| excerpt(s, 32)),
                before: number(&facts["preTokens"], &row["tokensBefore"]),
                after: facts["postTokens"].as_u64(),
            })
        });
        Ok(Context {
            entries,
            tokens,
            attached: Attachments {
                total,
                items: attachments,
            },
            compacted,
        })
    }

    /// The owner's message at a row, to be sent again or changed.
    pub fn draft(&self, file: &File, id: usize) -> io::Result<Draft> {
        let Some(record) = self.record_of(id) else {
            return Err(io::ErrorKind::NotFound.into());
        };
        let (text, files) = typed(&self.value(file, record)?);
        let end = text.floor_char_boundary(FORK_TEXT_MAX.min(text.len()));
        Ok(Draft {
            cut: end < text.len(),
            text: text[..end].to_owned(),
            files,
        })
    }

    /// The id that the harness gave a record, and the model that spoke last up to it.
    pub fn native(&self, file: &File, record: usize) -> io::Result<(String, Option<String>)> {
        let id = |row: &Value| key(&row["uuid"]).map(str::to_owned);
        let own = id(&self.value(file, record)?).ok_or(io::ErrorKind::InvalidData)?;
        for r in self.back(Some(record)) {
            let rows = &self.rows[self.records[r].rows.clone()];
            if rows.iter().any(|n| n.step.is_some()) {
                let row = self.value(file, r)?;
                // Claude Code signs its own error messages so.
                let model = key(&row["message"]["model"]).filter(|m| *m != "<synthetic>");
                if let Some(model) = model {
                    return Ok((own, Some(model.to_owned())));
                }
            }
        }
        Ok((own, None))
    }

    pub fn last_row(&self, record: usize) -> Option<&Node> {
        self.rows[self.records[record].rows.clone()].last()
    }
}

/// Everything a request carried, cached or not, and what came back.
fn usage(u: &Value) -> Option<(u64, u64)> {
    let sum = |names: &[&str]| names.iter().filter_map(|n| u[n].as_u64()).sum::<u64>();
    let input = sum(&[
        "input_tokens",
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
        "input",
        "cacheRead",
        "cacheWrite",
    ]);
    (input > 0).then(|| (input, sum(&["output_tokens", "output"])))
}
