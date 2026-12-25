//! Short permanent numbers for sessions, in the way of a slip box (design §3.8.3): 12
//! is a session, 12a its first worker, 12a1 that one's first. Each is given once, in
//! the order the sessions become known, and is never given again.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs::{DirBuilder, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::time::timeout;
use wb_proto::hub::{FaultCode, Kind, Summary};

use crate::AppState;
use crate::hub::HubStatus;
use crate::observed::ObservedSession;

const FILE: &str = "numbers.jsonl";
/// How long the first numbering waits for the hub, whose sessions take part in it.
const HUB_WAIT: Duration = Duration::from_secs(10);

const LETTERS: [&str; 26] = [
    "Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf", "Hotel", "India", "Juliett",
    "Kilo", "Lima", "Mike", "November", "Oscar", "Papa", "Quebec", "Romeo", "Sierra", "Tango",
    "Uniform", "Victor", "Whiskey", "X-ray", "Yankee", "Zulu",
];
const SPELLINGS: [(&str, u32); 2] = [("alfa", 1), ("juliet", 10)];
const COUNTS: [&str; 20] = [
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
    "eleven",
    "twelve",
    "thirteen",
    "fourteen",
    "fifteen",
    "sixteen",
    "seventeen",
    "eighteen",
    "nineteen",
    "twenty",
];
/// More letters than this in a row are words, not a place.
const LETTERS_MAX: usize = 3;

/// The place of a session: one count for each level, shown as numbers and letters in turn.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Number(Vec<u32>);

#[derive(Clone, Copy)]
enum Part {
    Count(u32),
    Letter(u32),
}

/// The letters of the `n`th place: a to z, then aa.
fn letters(mut n: u32) -> Vec<usize> {
    let mut out = Vec::new();
    while n > 0 {
        out.insert(0, (n as usize - 1) % 26);
        n = (n - 1) / 26;
    }
    out
}

impl fmt::Display for Number {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        for (level, n) in self.0.iter().enumerate() {
            if level % 2 == 0 {
                write!(f, "{n}")?;
            } else {
                for l in letters(*n) {
                    write!(f, "{}", (b'a' + l as u8) as char)?;
                }
            }
        }
        Ok(())
    }
}

impl Number {
    /// As one says it: `12 Alpha 1`.
    pub fn spoken(&self) -> String {
        let mut words = Vec::new();
        for (level, n) in self.0.iter().enumerate() {
            if level % 2 == 0 {
                words.push(n.to_string());
            } else {
                words.extend(letters(*n).into_iter().map(|l| LETTERS[l].to_owned()));
            }
        }
        words.join(" ")
    }

    /// Reads a number as written or as spoken; case and spaces do not count. `web/core/number.ts`
    /// does the same on the page, and number/said.json holds both to it.
    pub fn read(said: &str) -> Option<Number> {
        let said = said.trim().to_lowercase();
        let mut number = Number::default();
        let mut rest = said.as_str();
        while let Some(first) = rest.chars().next() {
            let digit = |c: char| c.is_ascii_digit();
            let end = if digit(first) {
                rest.find(|c| !digit(c))
            } else {
                rest.find(digit)
            };
            let (run, after) = rest.split_at(end.unwrap_or(rest.len()));
            rest = after;
            if digit(first) {
                if run.starts_with('0') {
                    return None;
                }
                number = number.with(&[Part::Count(run.parse().ok()?)])?;
                continue;
            }
            let word: String = (run.chars())
                .filter(|c| !c.is_whitespace() && *c != '-')
                .collect();
            let spelled = words(&word).and_then(|parts| number.with(&parts));
            number = match spelled {
                Some(number) => number,
                None => number.with(&plain(&word)?)?,
            };
        }
        (!number.0.is_empty()).then_some(number)
    }

    fn with(&self, parts: &[Part]) -> Option<Number> {
        let mut levels = self.0.clone();
        for part in parts {
            match (*part, levels.len() % 2) {
                (Part::Count(n), 0) => levels.push(n),
                (Part::Letter(n), 1) => levels.push(n),
                (Part::Letter(n), _) => {
                    let last = levels.last_mut()?;
                    *last = last.checked_mul(26)?.checked_add(n)?;
                }
                (Part::Count(_), _) => return None,
            }
        }
        // Between two numbers there is a letter, not only a space.
        (!parts.is_empty()).then_some(Number(levels))
    }
}

/// `run` as words of the phonetic alphabet and counts, without anything left over.
fn words(mut run: &str) -> Option<Vec<Part>> {
    let mut parts = Vec::new();
    while !run.is_empty() {
        let named = (LETTERS.iter().zip(1..))
            .map(|(w, n)| (w.to_lowercase().replace('-', ""), Part::Letter(n)))
            .chain(SPELLINGS.map(|(w, n)| (w.to_owned(), Part::Letter(n))))
            .chain((COUNTS.iter().zip(1..)).map(|(w, n)| ((*w).to_owned(), Part::Count(n))));
        // The longest: "sixteen" also starts with "six".
        let (word, part) = named
            .filter(|(w, _)| run.starts_with(w.as_str()))
            .max_by_key(|(w, _)| w.len())?;
        parts.push(part);
        run = &run[word.len()..];
    }
    Some(parts)
}

fn plain(run: &str) -> Option<Vec<Part>> {
    let letters = run.len() <= LETTERS_MAX && run.bytes().all(|b| b.is_ascii_lowercase());
    letters.then(|| {
        run.bytes()
            .map(|b| Part::Letter(u32::from(b - b'a') + 1))
            .collect()
    })
}

/// One line of the file.
#[derive(Serialize, Deserialize)]
struct Given {
    id: String,
    number: Number,
    /// The `HOST/SID` of the hub that it is, or that this main session runs in.
    #[serde(rename = "in", default, skip_serializing_if = "Option::is_none")]
    at: Option<String>,
}

#[derive(Default)]
struct Book {
    /// `None` when the numbers cannot be kept: then none is given, as one could be given
    /// again after a restart.
    file: Option<File>,
    len: u64,
    /// By the id of an observed session, or `SID@EPOCH` for one of the hub.
    given: HashMap<String, Number>,
    /// How many each place has given to those below it; the top is the empty place.
    below: HashMap<Vec<u32>, u32>,
    /// No count is below this: what an unusable line gave is not known, but no count
    /// is above that of the lines written until then.
    floor: u32,
    /// The latest session of the hub under each `HOST/SID`.
    hub: HashMap<String, String>,
    /// Numbers of observed sessions that run in a session of the hub not seen yet.
    waiting: HashMap<String, Number>,
    /// Each `HOST/SID` that is, or last was, a terminal: an agent in there has a number of
    /// its own.
    terminals: HashSet<String>,
    /// Nothing is numbered until those known at the first start are, in order.
    open: bool,
}

/// Every number given; sessions gone long ago keep theirs, so it is not given again.
#[derive(Default)]
pub struct Numbers(Mutex<Book>);

fn place(host: &str, sid: &str) -> String {
    format!("{host}/{sid}")
}

fn hub_id(s: &Summary) -> String {
    format!("{}@{}", s.sid, s.created_at)
}

fn of_hub(id: &str) -> bool {
    id.contains('@')
}

impl Book {
    fn load(path: &Path) -> io::Result<Book> {
        let mut book = Book {
            open: path.exists(),
            ..Book::default()
        };
        let mut file = (OpenOptions::new().read(true).append(true).create(true))
            .mode(0o600)
            .open(path)?;
        let mut data = Vec::new();
        file.read_to_end(&mut data)?;
        // A last line without its end was never given out.
        let whole = data.iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1);
        file.set_len(whole as u64)?;
        // Who has each number, until both a session of the hub and the agent in it have it.
        let mut held: HashMap<Number, Option<(bool, Option<String>)>> = HashMap::new();
        for (line, i) in data[..whole].split_inclusive(|b| *b == b'\n').zip(1..) {
            let given = serde_json::from_slice::<Given>(line).ok().filter(|g| {
                let whole = !g.number.0.is_empty() && !g.number.0.contains(&0);
                let own = held.get(&g.number).is_none_or(|by| {
                    (by.as_ref()).is_some_and(|(hub, at)| *hub != of_hub(&g.id) && *at == g.at)
                });
                whole && own && !book.given.contains_key(&g.id)
            });
            if let Some(g) = given {
                (held.entry(g.number.clone()).and_modify(|by| *by = None))
                    .or_insert_with(|| Some((of_hub(&g.id), g.at.clone())));
                book.note(g);
            } else {
                tracing::warn!("numbers: line {i} of {} is unusable", path.display());
                book.floor = i;
            }
        }
        book.len = whole as u64;
        book.file = Some(file);
        Ok(book)
    }

    fn note(&mut self, Given { id, number, at }: Given) {
        if let Some((last, above)) = number.0.split_last() {
            let count = self.below.entry(above.to_vec()).or_default();
            *count = (*count).max(*last);
        }
        if let Some(at) = at {
            if of_hub(&id) {
                self.waiting.remove(&at);
                self.hub.insert(at, id.clone());
            } else if !self.hub.contains_key(&at) {
                self.waiting.entry(at).or_insert_with(|| number.clone());
            }
        }
        self.given.insert(id, number);
    }

    /// Gives `number` to `id`, once that is on disk.
    fn give(&mut self, id: &str, number: Number, at: Option<String>) -> Option<Number> {
        let given = Given {
            id: id.to_owned(),
            number,
            at,
        };
        let mut line = serde_json::to_vec(&given).ok()?;
        line.push(b'\n');
        let file = self.file.as_mut()?;
        if let Err(e) = file.write_all(&line).and_then(|()| file.sync_data()) {
            tracing::warn!("numbers: cannot save one: {e}");
            if file.set_len(self.len).is_err() {
                self.file = None;
            }
            return None;
        }
        self.len += line.len() as u64;
        let number = given.number.clone();
        self.note(given);
        Some(number)
    }

    fn next(&self, above: &[u32]) -> Option<Number> {
        let last = self.below.get(above).copied().unwrap_or(0).max(self.floor);
        Some(Number([above, &[last.checked_add(1)?]].concat()))
    }

    fn terminal(&mut self, s: &Summary) {
        let at = place(&s.host, &s.sid);
        self.waiting.remove(&at);
        self.hub.remove(&at);
        self.terminals.insert(at);
    }

    fn hub(&mut self, s: &Summary) -> Option<Number> {
        let (id, at) = (hub_id(s), place(&s.host, &s.sid));
        self.terminals.remove(&at);
        if let Some(n) = self.given.get(&id) {
            self.waiting.remove(&at);
            self.hub.insert(at, id);
            return Some(n.clone());
        }
        // The hub gives a session it cannot read another time of creation at each start.
        // It is the last one known in its place, which the file already says.
        let unread = (s.fault.as_ref()).is_some_and(|f| f.code == FaultCode::LoadFailed);
        let known = self.hub.get(&at).and_then(|id| self.given.get(id)).cloned();
        if let Some(n) = known.filter(|_| unread) {
            self.given.insert(id, n.clone());
            return Some(n);
        }
        let number = self.waiting.get(&at).cloned().or_else(|| self.next(&[]))?;
        self.give(&id, number, Some(at))
    }

    /// The number of the main session `id`, which runs in the hub's session `at`. That is
    /// one agent with one number, unless another agent in there has it already.
    fn main(&mut self, id: &str, at: Option<String>) -> Option<Number> {
        if let Some(n) = self.given.get(id) {
            return Some(n.clone());
        }
        let at = at.filter(|at| !self.terminals.contains(at));
        let hub = at.as_ref().and_then(|at| self.hub.get(at));
        let shared = hub
            .and_then(|hub| Some((hub, self.given.get(hub)?.clone())))
            .filter(|(hub, n)| !self.given.iter().any(|(k, of)| of == n && k != *hub))
            .map(|(_, n)| n);
        let number = shared.or_else(|| self.next(&[]))?;
        self.give(id, number, at)
    }

    fn observed(&mut self, o: &ObservedSession) -> Option<Number> {
        if let Some(n) = self.given.get(&o.id) {
            return Some(n.clone());
        }
        let at = o.wb_session.as_ref().map(|sid| place(&o.host, sid));
        let Some(parent) = &o.parent else {
            return self.main(&o.id, at);
        };
        // A parent that never reported is known from now on. A subagent runs in the same
        // session of the hub as its parent; of any other worker nothing says so.
        let same = o.key.split('/').nth(3).is_some();
        let above = self.main(parent, at.filter(|_| same))?;
        self.give(&o.id, self.next(&above.0)?, None)
    }
}

impl Numbers {
    pub fn load(state_dir: &Path) -> Numbers {
        let path = state_dir.join(FILE);
        let dir = DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(state_dir);
        let book = dir.and_then(|()| Book::load(&path)).unwrap_or_else(|e| {
            tracing::warn!("numbers: cannot use {}: {e}", path.display());
            Book::default()
        });
        Numbers(Mutex::new(book))
    }

    fn lock(&self) -> MutexGuard<'_, Book> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Numbers a session of the hub, and says whether it had none. A terminal is no agent
    /// and gets none.
    pub fn hub(&self, s: &Summary) -> bool {
        let mut book = self.lock();
        if s.kind != Kind::Acp {
            book.terminal(s);
            return false;
        }
        let new = book.open && !book.given.contains_key(&hub_id(s));
        book.open && book.hub(s).is_some() && new
    }

    pub fn of_hub(&self, s: &Summary) -> Option<Number> {
        self.of(&hub_id(s))
    }

    pub fn of(&self, id: &str) -> Option<Number> {
        self.lock().given.get(id).cloned()
    }

    /// Numbers an observed session, whose parent and session of the hub are known.
    pub fn observed(&self, o: &ObservedSession) -> Option<Number> {
        let mut book = self.lock();
        if book.open { book.observed(o) } else { None }
    }

    /// Numbers all that are known, in the order they started, each parent before its workers.
    pub fn all(&self, hub: &[Arc<Summary>], observed: &[ObservedSession]) {
        let mut book = self.lock();
        book.open = true;
        for s in hub.iter().filter(|s| s.kind != Kind::Acp) {
            book.terminal(s);
        }
        let of: HashMap<&str, &ObservedSession> =
            observed.iter().map(|o| (o.id.as_str(), o)).collect();
        // A session and those above it, the first of them last.
        let line = |o| {
            let (mut line, mut seen): (Vec<&ObservedSession>, _) = (vec![o], HashSet::new());
            while let Some(up) = (line.last().and_then(|o| o.parent.as_deref()))
                .filter(|id| seen.insert(*id))
                .and_then(|id| of.get(id))
            {
                line.push(up);
            }
            line
        };
        let mut order: Vec<(u64, Result<&Summary, Vec<&ObservedSession>>)> = (hub.iter())
            .filter(|s| s.kind == Kind::Acp)
            .map(|s| (s.created_at, Ok(&**s)))
            .collect();
        for o in observed {
            let line = line(o);
            // None starts before the one that starts it, whatever their clocks say.
            let at = line.iter().map(|o| o.started_at).max();
            order.push((at.unwrap_or(o.started_at), Err(line)));
        }
        order.sort_by_key(|(at, _)| *at);
        for (_, session) in order {
            match session {
                Ok(s) => {
                    book.hub(s);
                }
                Err(line) => {
                    for o in line.into_iter().rev() {
                        book.observed(o);
                    }
                }
            }
        }
    }
}

/// Numbers what is known at the start and has no number: at the very first start all of
/// it, which then waits for the hub's sessions.
pub async fn start(app: AppState) {
    if !app.numbers.lock().open {
        let mut feed = app.feed.subscribe();
        let _ = timeout(HUB_WAIT, async {
            while !matches!(app.hub.status(), HubStatus::Up(_)) {
                let _ = feed.recv().await;
            }
        })
        .await;
    }
    let work = tokio::task::spawn_blocking(move || {
        let registry = app.observed.as_ref().map(|o| &o.registry);
        let hub = app.hub.sessions();
        let observed = registry.map(|r| r.list()).unwrap_or_default();
        app.numbers.all(&hub, &observed);
        if let Some(registry) = registry {
            registry.number();
        }
        for s in app.hub.sessions() {
            // One that came in between.
            app.numbers.hub(&s);
            app.tell(&s.sid);
        }
    });
    let _ = work.await;
}

#[cfg(test)]
pub mod tests;
