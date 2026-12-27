//! What the model had in front of it at an entry, and where a fork from there starts.
//! The index knows only how the records follow each other; the rest is read from them
//! when someone asks.
use std::collections::{BTreeSet, HashSet};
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
/// The longest path that Linux takes.
const PATH_MAX: usize = 4096;

/// A record that has an id, in the order of the file.
pub(super) struct Record {
    /// The record it continues.
    pub before: Option<usize>,
    /// It names one that is not in the file, or that could not be read.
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
    /// Claude Code's, whose summary is a record of its own and has the row of both.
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

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize)]
pub(super) struct Attached {
    kind: &'static str,
    path: String,
}

fn attached(a: &Value) -> Vec<Attached> {
    let one = |kind, path: &Value| {
        let path = path
            .as_str()
            .filter(|p| !p.is_empty() && p.len() <= PATH_MAX);
        path.map(|path| Attached {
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
    /// Entries that the model had before it and no longer after it, where that is known.
    #[serde(skip_serializing_if = "Option::is_none")]
    entries: Option<usize>,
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

#[derive(Default)]
pub(super) struct Context {
    /// Rows, in order.
    pub entries: Vec<usize>,
    pub tokens: Option<Tokens>,
    pub attached: Attachments,
    pub compacted: Option<Compacted>,
}

const GONE: &str = "what was before it is not in the transcript";
const NO_CALL: &str = "a call whose result is there is not in the transcript";
const TWICE: &str = "a call has more than one result";
const PART: &str = "a compaction before it kept only a part of a response";
const RUNNING: &str = "it was added to a running turn; choose the entry before or after it";

/// The records that count, and the last compaction with what is stored of it.
struct Held {
    records: BTreeSet<usize>,
    compaction: Option<(usize, Value)>,
}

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

    /// The calls that a record gives the results of.
    fn answers(&self, record: usize) -> impl Iterator<Item = usize> {
        let rows = self.rows[self.records[record].rows.clone()].iter();
        rows.filter(|n| n.kind == Kind::Result)
            .filter_map(|n| n.parent)
    }

    /// Whether a record has a result without its call, which then stands below something else.
    fn uncalled(&self, record: usize) -> bool {
        let mut rows = self.rows[self.records[record].rows.clone()].iter();
        rows.any(|n| {
            n.kind == Kind::Result && n.parent.is_none_or(|p| self.rows[p - 1].kind != Kind::Tool)
        })
    }

    /// The end of the round a record belongs to: the model is asked again only when every
    /// call has its result.
    fn closed(&self, record: usize) -> Result<usize, &'static str> {
        let Some(round) = self.round(record) else {
            return Ok(record);
        };
        let open = |n: &Node| n.step == Some(round) && n.kind == Kind::Tool && n.state.is_none();
        if self.rows[round - 1..].iter().any(open) {
            return Err("a call of that round has no result yet");
        }
        let mut answered = HashSet::new();
        let mut results = (0..self.records.len())
            .filter(|&r| self.round(r) == Some(round))
            .flat_map(|r| self.answers(r));
        if !results.all(|call| answered.insert(call)) {
            return Err(TWICE);
        }
        let end = (record..self.records.len()).rfind(|&r| self.round(r) == Some(round));
        Ok(end.unwrap_or(record))
    }

    /// Whether an entry is part of a message of the owner: all its parts are when its first is.
    pub fn own(&self, id: usize) -> bool {
        // Codex keeps no records.
        let first = (self.record_of(id)).map_or(id - 1, |r| self.records[r].rows.start);
        self.rows[first].kind == Kind::Turn
    }

    /// What the response of a Codex thread that an entry is of was given and gave, or the last
    /// one before it. Nothing where the thread does not surely say it.
    pub fn told_tokens(&self, id: usize) -> Option<Tokens> {
        let n = &self.rows[id - 1];
        let id = (n.parent).filter(|_| n.kind == Kind::Result).unwrap_or(id);
        let step = self.rows[id - 1].step;
        let same = |row: usize| step.is_some() && self.rows[row - 1].step == step;
        let (node, input, output) = self.thread.responses.at(id, same)?;
        Some(Tokens {
            input,
            output,
            node,
        })
    }

    /// The last record that counts at an entry; none before the first message. An own message
    /// stands for what was before it, anything else for what was after it.
    pub fn cut(&self, id: usize) -> Result<Option<usize>, &'static str> {
        let Some(record) = self.record_of(id) else {
            return Err(match self.records.is_empty() {
                true => "it is not worked out for sessions of its kind",
                false => "nothing is stored for it",
            });
        };
        let own = self.own(id);
        let last = if own {
            let said = |&r: &usize| r != record && !self.records[r].rows.is_empty();
            let mut between = self.back(Some(record)).take_while(|r| !said(r));
            if between.any(|r| self.records[r].broken) {
                return Err(GONE);
            }
            self.back(Some(record)).find(said)
        } else if self.records[record].what == What::Boundary {
            // It has a row only then.
            return Err("its summary is not in the transcript");
        } else {
            Some(record)
        };
        match last.map(|r| self.records[r].what) {
            Some(What::Boundary) => return Err(GONE),
            // Claude Code keeps no place there.
            Some(What::Attachment | What::Other) => {
                return Err(RUNNING);
            }
            _ => {}
        }
        let last = last.map(|r| self.closed(r)).transpose()?;
        if own && last.is_some_and(|last| last > record) {
            return Err(RUNNING);
        }
        Ok(last)
    }

    /// The records of a line, with everything of its rounds up to `last`: calls made at
    /// once can stand beside the line.
    fn rounded(
        &self,
        mut line: BTreeSet<usize>,
        last: usize,
    ) -> Result<BTreeSet<usize>, &'static str> {
        let rounds: BTreeSet<usize> = line.iter().filter_map(|&r| self.round(r)).collect();
        // Another result of the same call stands on a path that was left.
        let mut answered = HashSet::new();
        if !(line.iter().flat_map(|&r| self.answers(r))).all(|call| answered.insert(call)) {
            return Err(TWICE);
        }
        let beside: Vec<usize> = (0..=last)
            .filter(|r| !line.contains(r) && self.round(*r).is_some_and(|n| rounds.contains(&n)))
            .filter(|&r| self.answers(r).all(|call| !answered.contains(&call)))
            .collect();
        // No link says which of two results beside the line belongs to it.
        if !(beside.iter().flat_map(|&r| self.answers(r))).all(|call| answered.insert(call)) {
            return Err(TWICE);
        }
        line.extend(beside);
        if line.iter().any(|&r| self.uncalled(r)) {
            return Err(NO_CALL);
        }
        Ok(line)
    }

    /// Whether the session still goes through a record, or why that is not known.
    pub fn current(&self, record: usize) -> Result<bool, &'static str> {
        let Some(leaf) = self.records.iter().rposition(|r| !r.rows.is_empty()) else {
            return Ok(false);
        };
        let line = self.back(Some(leaf)).collect();
        Ok(self.rounded(line, leaf)?.contains(&record))
    }

    /// An error says why it is not known what counts.
    fn held(&self, file: &File, last: Option<usize>) -> io::Result<Result<Held, &'static str>> {
        let mut held = BTreeSet::new();
        let mut compaction = None;
        let mut kept_from = None;
        let known = |id: &Value| self.links.get(key(id)?)?.record;
        for r in self.back(last) {
            // After a compaction only what it kept counts.
            if compaction.is_some() && kept_from.is_none() {
                break;
            }
            // The summary of an earlier compaction counts no more.
            if compaction.is_none() || self.records[r].what != What::Compaction {
                held.insert(r);
            }
            if Some(r) == kept_from {
                kept_from = None;
                break;
            }
            let compacts = matches!(self.records[r].what, What::Compaction | What::Boundary);
            if compacts && compaction.is_none() {
                let row = self.value(file, r)?;
                kept_from = known(&row["firstKeptEntryId"]);
                if kept_from.is_none() && !row["firstKeptEntryId"].is_null() {
                    return Ok(Err(GONE));
                }
                let kept = &row["compactMetadata"]["preservedMessages"]["uuids"];
                for id in kept.as_array().into_iter().flatten() {
                    // It can only have kept what was there.
                    let Some(kept) = known(id).filter(|kept| *kept < r) else {
                        return Ok(Err(GONE));
                    };
                    held.insert(kept);
                }
                compaction = Some((r, row));
            }
            if self.records[r].broken && (compaction.is_none() || kept_from.is_some()) {
                return Ok(Err(GONE));
            }
        }
        // What it kept, or its summary, is not on this path.
        let summary = |b: usize| (held.range(b..)).any(|&r| self.records[r].what == What::Summary);
        if kept_from.is_some()
            || compaction
                .as_ref()
                .is_some_and(|&(b, _)| self.records[b].what == What::Boundary && !summary(b))
        {
            return Ok(Err(GONE));
        }
        let Some(last) = last else {
            return Ok(Ok(Held {
                records: held,
                compaction,
            }));
        };
        let before = compaction.as_ref().map_or(0, |&(b, _)| b);
        let kept = held.range(..before).count();
        Ok(self.rounded(held, last).and_then(|records| {
            // The rest of a round is not among what it says it kept.
            if records.range(..before).count() != kept {
                return Err(PART);
            }
            Ok(Held {
                records,
                compaction,
            })
        }))
    }

    /// What counts up to the record `last`, or why that is not known.
    pub fn context(
        &self,
        file: &File,
        last: Option<usize>,
    ) -> io::Result<Result<Context, &'static str>> {
        let Held {
            records: held,
            compaction,
        } = match self.held(file, last)? {
            Ok(held) => held,
            Err(reason) => return Ok(Err(reason)),
        };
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

        let mut seen = HashSet::new();
        let mut attachments: Vec<Attached> = Vec::new();
        for &r in held.iter().rev() {
            if self.records[r].what == What::Attachment {
                for a in attached(&self.value(file, r)?["attachment"]) {
                    if seen.insert(a.clone()) && seen.len() <= ATTACHED_MAX {
                        attachments.push(a);
                    }
                }
            }
        }

        let before = match &compaction {
            Some((r, _)) => self.held(file, self.records[*r].before)?.ok(),
            None => None,
        };
        let compacted = compaction.and_then(|(r, row)| {
            // The row of a boundary is that of its summary.
            let mut after = held.range(r..).copied();
            let node = after.find_map(|r| rows(r).next())?;
            let facts = &row["compactMetadata"];
            let number = |a: &Value, b: &Value| a.as_u64().or(b.as_u64());
            Some(Compacted {
                node,
                at: self.rows[node - 1].at,
                entries: before.map(|b| {
                    let gone = b.records.difference(&held);
                    gone.map(|&r| self.records[r].rows.len()).sum()
                }),
                trigger: facts["trigger"].as_str().map(|s| excerpt(s, 32)),
                before: number(&facts["preTokens"], &row["tokensBefore"]),
                after: number(&facts["postTokens"], &row["tokensAfter"]),
            })
        });
        Ok(Ok(Context {
            entries,
            tokens,
            attached: Attachments {
                total: seen.len(),
                items: attachments,
            },
            compacted,
        }))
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
pub(super) fn usage(u: &Value) -> Option<(u64, u64)> {
    let sum = |names: &[&str]| {
        let mut known = names.iter().filter_map(|n| u[n].as_u64());
        let first = known.next()?;
        known.try_fold(first, u64::checked_add)
    };
    let input = sum(&[
        "input_tokens",
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
        "input",
        "cacheRead",
        "cacheWrite",
    ]);
    Some((
        input.filter(|n| *n > 0)?,
        sum(&["output_tokens", "output"])?,
    ))
}
