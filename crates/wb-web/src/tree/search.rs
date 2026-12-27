//! Search in every word of a history, also where no row shows it, as in the output of a call.
//! The file is scanned for the rarest word, and only the records that have it are decoded.
//! What `?entry=` gives of an entry counts, not what else stands in its records.
use std::fs::File;
use std::io;
use std::os::unix::fs::FileExt;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use regex::{Regex, RegexBuilder, bytes};
use tokio::sync::Semaphore;

use super::entry::{self, Entry, Later};
use super::find::{WORDS_MAX, show};
use super::index::{Index, Location};
use super::{Answer, Kind, Node, PAGE, Query, Reader, stale};
use crate::http::ApiError;
use crate::observed::{ObservedSession, Registry};

/// How long one search may take. It ends with the record at hand, and says so.
pub(super) const TIME: Duration = Duration::from_secs(2);
/// The part of it for the scan; what was not scanned then is decoded or left out.
const SCAN: u32 = 2;
/// How much of the file is in memory at a time while it is scanned.
const CHUNK: usize = 1 << 20;
/// More than a word can take, even if all of it is written as escapes.
const OVERLAP: usize = 8 << 10;
/// The parts of the file that say which word is the rarest, and how large each is.
const SAMPLES: u64 = 16;
const SAMPLE: u64 = 64 << 10;
/// How many words are compared there, the longest first.
const COMPARED: usize = 8;
/// How many lines with a word are compared to find the one to show.
const LINES: usize = 64;
/// How much of a line is looked at before and after a word.
const BEFORE: usize = 160;
const AFTER: usize = 1024;

/// The searches at a time, whoever asks. The others wait.
pub(super) static TURNS: Semaphore = Semaphore::const_new(2);

/// Ends a search when the one who asked has gone.
pub(super) struct Gone(pub Arc<AtomicBool>);

impl Drop for Gone {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

struct Word {
    text: Regex,
    /// Its parts, as they can stand in the file. The ASCII signs between them can be written
    /// there in too many ways.
    raw: Vec<bytes::Regex>,
    /// It must not be there.
    not: bool,
}

pub(super) struct Words(Vec<Word>);

/// A character beyond ASCII: as it is, or as the escape that some programs write. The
/// arguments of a call can be JSON within JSON, with more than one backslash.
fn escaped(c: char) -> String {
    const SIGMA: &str = "σςΣ";
    let same = [
        Some(c),
        c.to_lowercase().next(),
        c.to_uppercase()
            .next()
            .filter(|_| c.to_uppercase().len() == 1),
    ];
    let sigma = SIGMA.chars().filter(|_| SIGMA.contains(c));
    let mut out = format!("(?:{c}");
    for c in same.into_iter().flatten().chain(sigma) {
        out.push('|');
        for unit in c.encode_utf16(&mut [0; 2]) {
            out.push_str(&format!(r"\\+u{unit:04x}"));
        }
    }
    out + ")"
}

fn pattern(text: &str) -> String {
    text.chars()
        .map(|c| match c.is_ascii() {
            true => c.to_string(),
            false => escaped(c),
        })
        .collect()
}

impl Words {
    /// As typed, but large and small letters are the same. `-word` must not be there.
    pub fn new(text: &str) -> Option<Self> {
        let word = |typed: &str| {
            let not = typed.strip_prefix('-');
            let not = not.filter(|rest| rest.starts_with(char::is_alphanumeric));
            let word = not.unwrap_or(typed);
            let pieces = word.split(|c: char| c.is_ascii() && !c.is_ascii_alphanumeric());
            let raw = pieces.filter(|p| !p.is_empty()).map(|piece| {
                bytes::RegexBuilder::new(&pattern(piece))
                    .case_insensitive(true)
                    .build()
            });
            Some(Word {
                raw: raw.collect::<Result<_, _>>().ok()?,
                text: RegexBuilder::new(&regex::escape(word))
                    .case_insensitive(true)
                    .build()
                    .ok()?,
                not: not.is_some(),
            })
        };
        let words = text.split_whitespace().take(WORDS_MAX).map(word);
        words.collect::<Option<_>>().map(Self)
    }

    /// The words with a mark for each: those that must be there, or must not.
    fn all(&self, not: bool) -> u8 {
        let words = self.0.iter().enumerate();
        words.fold(0, |all, (i, w)| all | u8::from(w.not == not) << i)
    }

    fn within(&self, text: &str) -> u8 {
        let words = self.0.iter().enumerate();
        words.fold(0, |all, (i, w)| all | u8::from(w.text.is_match(text)) << i)
    }

    /// A line and where the words stand in it, cut as a hit shows it.
    pub fn show(&self, line: &str) -> (String, Vec<usize>) {
        let mut marks = Vec::new();
        for word in self.0.iter().filter(|w| !w.not) {
            for m in word.text.find_iter(line) {
                let first = line[..m.start()].chars().count();
                marks.extend(first..first + m.as_str().chars().count());
            }
        }
        marks.sort_unstable();
        marks.dedup();
        let (line, marks) = show(line, &marks);
        // A character can take two units.
        let units: Vec<u16> = line.encode_utf16().collect();
        let long = |at: usize| (0xd800..0xdc00).contains(&units[at]);
        let marks = marks.into_iter();
        let marks = marks.flat_map(|at| at..=at + usize::from(long(at)));
        let marks = marks.collect();
        (line, marks)
    }
}

/// An entry that can be found: a row, for a call with its results, or a worker.
struct Unit {
    id: usize,
    /// The words in what its row shows.
    shown: u8,
    /// Where its own record starts, for a worker that of its call.
    start: u64,
    /// Where its own record is and those of its results.
    records: Vec<Location>,
}

/// Everything that a search needs of an index, so that nobody waits for its end.
pub(super) struct Search {
    file: Option<File>,
    cwd: String,
    units: Vec<Unit>,
    words: Words,
    generation: String,
    revision: String,
    total: usize,
}

/// A line with the marks in it, where that is not the line of the row itself.
pub(super) type Line = Option<(String, Vec<usize>)>;

#[derive(Default)]
pub(super) struct Found {
    /// In the order of the history.
    pub hits: Vec<(usize, Line)>,
    /// The entry after which the search goes on.
    pub next: Option<usize>,
    /// It ended there because it took too long.
    pub cut: bool,
}

enum Judged {
    Hit(Line),
    Not,
    /// The time was over before all of it was read.
    Unfinished,
}

/// The words found in an entry, and the best line of those that show no row.
#[derive(Default)]
struct Seen {
    words: u8,
    line: Line,
    /// How many different words are in it, and whether the rarest is.
    worth: (u32, bool),
}

/// The record with results that was read last, as several can come from one, and what each
/// of its blocks says until it is taken.
type Held = Option<(u64, Vec<Option<Entry>>)>;

impl Index {
    /// What to search after an entry. `wanted` tells which rows are looked for. A worker
    /// stands behind its call, whenever it appeared.
    pub fn search(
        &self,
        file: Option<&File>,
        words: Words,
        after: usize,
        wanted: impl Fn(&Node) -> bool,
    ) -> io::Result<Search> {
        let passed = self.place(after).min(self.rows.len());
        let mut units: Vec<(bool, usize, Unit)> = Vec::new();
        // Of each row from there the unit that it belongs to: a result to that of its call.
        let mut of = Vec::with_capacity(self.rows.len() - passed);
        for n in self.rows[passed..].iter().chain(self.workers(0)) {
            let place = self.place(n.id);
            if (place, n.id) <= (passed, after) {
                continue;
            }
            let call = n
                .parent
                .filter(|p| n.kind == Kind::Result && self.rows[p - 1].kind == Kind::Tool);
            let at = match call {
                Some(call) if call <= passed => None,
                Some(call) => of[call - passed - 1],
                None => Some(units.len()),
            };
            of.push(at);
            let Some(at) = at else {
                continue;
            };
            if at == units.len() {
                let unit = Unit {
                    id: n.id,
                    shown: 0,
                    start: self.location(place).map_or(0, |loc| loc.start),
                    records: Vec::new(),
                };
                units.push((false, place, unit));
            }
            let (want, _, unit) = &mut units[at];
            *want |= wanted(n);
            unit.records.extend(self.location(n.id));
        }
        units.retain(|(want, ..)| *want);
        units.sort_by_key(|(_, place, unit)| (*place, unit.id));
        for (.., unit) in &mut units {
            let shown = self.node(unit.id).map(|n| words.within(&n.line()));
            unit.shown = shown.unwrap_or_default();
        }
        Ok(Search {
            file: file.map(File::try_clone).transpose()?,
            cwd: self.cwd.clone().unwrap_or_default(),
            units: units.into_iter().map(|(.., unit)| unit).collect(),
            words,
            generation: self.generation.clone(),
            revision: self.revision(),
            total: self.rows.len(),
        })
    }

    /// When the last entry up to a row was written.
    fn reached(&self, id: usize) -> Option<u64> {
        let rows = self.rows.get(..self.place(id))?;
        rows.iter().rev().find_map(|n| n.at)
    }
}

impl Reader {
    /// Finds what a query asks for, in the order of the history. The index is free for others
    /// while the file is searched.
    pub(super) fn search(
        &self,
        registry: &Registry,
        host: &str,
        session: &ObservedSession,
        q: &Query,
        time: Duration,
    ) -> Result<Answer, ApiError> {
        // Nobody reads what this answers when it fails.
        let asked = || match q.gone.load(Ordering::Relaxed) {
            true => Err(stale()),
            false => Ok(()),
        };
        asked()?;
        let search = self.sought(registry, host, session, q)?;
        let start = Instant::now();
        let over = |part| match asked() {
            Ok(()) => Ok(start.elapsed() >= time / part),
            Err(_) => Err(io::ErrorKind::Interrupted.into()),
        };
        let found = search.run(q.limit.unwrap_or(PAGE), over);
        let found = found.map_err(|_| stale())?;
        asked()?;
        self.found(registry, host, session, q, search, found)
    }

    /// What a query looks through.
    fn sought(
        &self,
        registry: &Registry,
        host: &str,
        session: &ObservedSession,
        q: &Query,
    ) -> Result<Search, ApiError> {
        self.with(registry, host, session, q.agent.as_deref(), |at| {
            if let Some(known) = &q.revision {
                at.index.cursor(known).ok_or_else(stale)?;
            }
            let text = q.find.as_deref().unwrap_or_default();
            let words = Words::new(text).ok_or_else(super::bad)?;
            let wanted = |n: &Node| n.wanted(text, q.kind);
            let search = (at.index).search(at.file, words, q.after.unwrap_or(0), wanted);
            search.map_err(|_| stale())
        })
    }

    /// The answer, with the revision that was searched, also when the history has grown since.
    fn found(
        &self,
        registry: &Registry,
        host: &str,
        session: &ObservedSession,
        q: &Query,
        search: Search,
        found: Found,
    ) -> Result<Answer, ApiError> {
        self.with(registry, host, session, q.agent.as_deref(), |at| {
            if at.index.generation != search.generation {
                return Err(stale());
            }
            let hits = found.hits.into_iter().filter_map(|(id, line)| {
                let n = at.index.node(id)?;
                let line = line.unwrap_or_else(|| search.words.show(&n.line()));
                let mut hit = at.index.hit(n, line);
                at.index.observe(&mut hit.node, registry, at.root);
                Some(hit)
            });
            Ok(Answer::Found {
                hits: hits.collect(),
                revision: search.revision,
                total: search.total,
                more: found.next.is_some(),
                next: found.next,
                cut: found.cut,
                until: (found.next.filter(|_| found.cut)).and_then(|id| at.index.reached(id)),
            })
        })
    }
}

impl Search {
    /// Looks for at most `limit` entries. `over` tells whether a part of the time is over, and
    /// fails when nobody waits any more. The first entry is always read to its end, so that a
    /// search which goes on from `next` each time comes to an end too.
    pub fn run(&self, limit: usize, over: impl Fn(u32) -> io::Result<bool>) -> io::Result<Found> {
        let (maybe, rare) = self.scan(|| over(SCAN))?;
        let mut found = Found::default();
        let mut others = None;
        let mut n = 0;
        for group in self.units[..maybe.len()].chunk_by(|a, b| a.start == b.start) {
            // The blocks of their record are made once for all of them.
            let mut asked = group.iter().zip(&maybe[n..]);
            let asked = asked.any(|(unit, maybe)| *maybe && !self.settled(unit));
            let loc = group.iter().find_map(|unit| unit.records.first());
            let row = match (&self.file, loc) {
                (Some(file), Some(loc)) if asked => Some(Index::stored(file, *loc)?),
                _ => None,
            };
            let mut own: Vec<Option<Later>> = row.iter().flat_map(entry::each).map(Some).collect();
            for unit in group {
                let late = || Ok(over(1)? && n > 0);
                let judged = match maybe[n] {
                    true => self.judge(unit, rare, &mut own, &mut others, late)?,
                    false => Judged::Not,
                };
                let full = found.hits.len() == limit;
                match judged {
                    Judged::Hit(line) if !full => found.hits.push((unit.id, line)),
                    Judged::Not => {}
                    _ => {
                        found.next = Some(self.units[n - 1].id);
                        found.cut = matches!(judged, Judged::Unfinished);
                        return Ok(found);
                    }
                }
                n += 1;
                if n < self.units.len() && (n == maybe.len() || over(1)?) {
                    (found.next, found.cut) = (Some(unit.id), true);
                    return Ok(found);
                }
            }
        }
        Ok(found)
    }

    /// Which of the units can have the rarest word, and which word that is. There are fewer
    /// when the time was over, but always one.
    fn scan(&self, over: impl Fn() -> io::Result<bool>) -> io::Result<(Vec<bool>, usize)> {
        let mut places: Vec<(u64, u64, usize)> = Vec::new();
        for (n, unit) in self.units.iter().enumerate() {
            let records = unit.records.iter();
            places.extend(records.map(|l| (l.start, l.start + l.len as u64, n)));
        }
        places.sort_unstable();
        let end = places.iter().map(|p| p.1).max().unwrap_or(0);
        let mut at = places.first().map_or(0, |p| p.0);
        let rarest = match &self.file {
            Some(file) => self.rarest(file, at, end, &over)?,
            None => None,
        };
        let (Some(file), Some((word, rare))) = (&self.file, rarest) else {
            return Ok((vec![true; self.units.len()], 0));
        };
        let shown = |unit: &Unit| unit.shown >> word & 1 == 1;
        let mut maybe: Vec<bool> = self.units.iter().map(shown).collect();
        let mut buf = vec![0; CHUNK];
        while at < end {
            if over()? {
                let own = |unit: &Unit| unit.records.first().is_some_and(|l| l.start >= at);
                let whole = self.units.iter().position(own);
                maybe.truncate(whole.unwrap_or(maybe.len()).max(1));
                for (_, _, unit) in places.iter().filter(|p| p.1 > at) {
                    if let Some(maybe) = maybe.get_mut(*unit) {
                        *maybe = true;
                    }
                }
                break;
            }
            let bytes = &mut buf[..(end - at).min(CHUNK as u64) as usize];
            file.read_exact_at(bytes, at)?;
            let bytes = &*bytes;
            let read = at + bytes.len() as u64;
            let mut next = match read == end {
                true => end,
                false => read - OVERLAP as u64,
            };
            let mut from = 0;
            while let Some(m) = rare.find_at(bytes, from) {
                let here = at + m.start() as u64;
                let after = places.partition_point(|p| p.0 <= here);
                let inside = places[..after].last().filter(|p| here < p.1);
                if let Some((start, ..)) = inside {
                    for (_, _, unit) in places[..after].iter().rev().take_while(|p| p.0 == *start) {
                        maybe[*unit] = true;
                    }
                }
                // On behind this record, or where the next one that has rows begins.
                let on = match (inside, places.get(after)) {
                    (Some(p), _) => p.1,
                    (None, Some(p)) => p.0,
                    (None, None) => end,
                };
                if on >= read {
                    next = on;
                    break;
                }
                from = (on - at) as usize;
            }
            at = next;
        }
        Ok((maybe, word))
    }

    /// The piece of a word that is rarest in a few parts of the file, and among equals the
    /// longest. When the time is over, the best until then.
    fn rarest(
        &self,
        file: &File,
        start: u64,
        end: u64,
        over: impl Fn() -> io::Result<bool>,
    ) -> io::Result<Option<(usize, &bytes::Regex)>> {
        let words = self.words.0.iter().enumerate().filter(|(_, w)| !w.not);
        let pieces = words.flat_map(|(n, w)| w.raw.iter().map(move |piece| (n, piece)));
        let mut pieces: Vec<_> = pieces.collect();
        let key = |piece: &bytes::Regex| {
            let text = piece.as_str().to_lowercase();
            (std::cmp::Reverse(text.len()), text)
        };
        pieces.sort_by_key(|(_, piece)| key(piece));
        pieces.dedup_by_key(|(_, piece)| key(piece));
        let mut parts = Vec::new();
        for n in 0..SAMPLES {
            let at = start + (end - start) / SAMPLES * n;
            let mut part = vec![0; SAMPLE.min((end - start) / SAMPLES) as usize];
            file.read_exact_at(&mut part, at)?;
            parts.push(part);
        }
        let mut best: Option<(usize, (usize, &bytes::Regex))> = None;
        for piece in pieces.into_iter().take(COMPARED) {
            if best.is_some() && over()? {
                break;
            }
            let count = parts.iter().map(|p| piece.1.find_iter(p).count()).sum();
            if best.is_none_or(|(least, _)| count < least) {
                best = Some((count, piece));
            }
        }
        Ok(best.map(|(_, piece)| piece))
    }

    /// Whether what the row shows is enough to know that it is a hit.
    fn settled(&self, unit: &Unit) -> bool {
        let all = self.words.all(false);
        unit.shown & all == all && self.words.all(true) == 0
    }

    /// Whether an entry has the words, and the line to show for it.
    fn judge(
        &self,
        unit: &Unit,
        rare: usize,
        own: &mut [Option<Later>],
        others: &mut Held,
        over: impl Fn() -> io::Result<bool>,
    ) -> io::Result<Judged> {
        let (all, not) = (self.words.all(false), self.words.all(true));
        let row = unit.shown & all == all;
        let mut seen = Seen {
            words: unit.shown,
            ..Seen::default()
        };
        if !self.settled(unit)
            && let (Some(file), Some((first, rest))) = (&self.file, unit.records.split_first())
        {
            let entry = own.get_mut(first.block).and_then(Option::take);
            let mut entry = entry.ok_or_else(changed)?();
            for loc in rest {
                if over()? {
                    return Ok(Judged::Unfinished);
                }
                let mut more = result(file, *loc, others)?;
                // Only what counts further on is kept: there can be many results.
                if let Some(output) = more.output.take() {
                    self.look(&output.text, rare, &mut seen);
                }
                entry.join(more);
            }
            entry.localize(&self.cwd);
            for text in entry.texts() {
                self.look(text, rare, &mut seen);
            }
        }
        Ok(match seen.words & all == all && seen.words & not == 0 {
            true => Judged::Hit(seen.line.filter(|_| !row)),
            false => Judged::Not,
        })
    }

    /// Notes the words that a text has, and its line with the most of them.
    fn look(&self, text: &str, rare: usize, seen: &mut Seen) {
        let worth = |has: u8| (has.count_ones(), has >> rare & 1 == 1);
        let within = self.words.within(text);
        seen.words |= within;
        let has = within & self.words.all(false);
        for (n, word) in self.words.0.iter().enumerate() {
            let mut from = 0;
            for _ in 0..LINES {
                // No line has more than all of the text.
                if has >> n & 1 == 0 || worth(has) <= seen.worth {
                    break;
                }
                let Some(m) = word.text.find_at(text, from) else {
                    break;
                };
                let line = around(text, m.start(), m.end());
                let own = worth(self.words.within(line) & has);
                if own > seen.worth {
                    seen.worth = own;
                    seen.line = Some(self.words.show(line));
                }
                from = m.end() + text[m.end()..].find(BREAKS).unwrap_or(text.len() - m.end());
            }
        }
    }
}

fn changed() -> io::Error {
    io::Error::other("record changed")
}

/// What a result says. Those of one record are made at once.
fn result(file: &File, loc: Location, held: &mut Held) -> io::Result<Entry> {
    if held.as_ref().is_none_or(|(start, _)| *start != loc.start) {
        let row = Index::stored(file, loc)?;
        let entries = entry::each(&row).into_iter().map(|entry| Some(entry()));
        *held = Some((loc.start, entries.collect()));
    }
    let entries = held.as_mut().map(|(_, entries)| entries);
    let entry = entries.and_then(|entries| entries.get_mut(loc.block)?.take());
    entry.ok_or_else(changed)
}

/// What ends a line.
const BREAKS: [char; 2] = ['\n', '\r'];

/// The line in which a word stands, or the part of it near the word.
fn around(text: &str, start: usize, end: usize) -> &str {
    let first = text.floor_char_boundary(start.saturating_sub(BEFORE));
    let last = text.floor_char_boundary((end + AFTER).min(text.len()));
    let first = text[first..start]
        .rfind(BREAKS)
        .map_or(first, |n| first + n + 1);
    let last = text[end..last].find(BREAKS).map_or(last, |n| end + n);
    text[first..last].trim()
}

#[cfg(test)]
mod tests;
