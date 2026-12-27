//! Counts what the reader makes of the real threads of this machine. It prints numbers and
//! names of types only: no text, title, path or ID, also when something breaks.
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::panic::{AssertUnwindSafe, catch_unwind, set_hook, take_hook};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::Value;

use super::super::files::Sources;
use super::super::index::{Index, RECORD_MAX};
use super::super::{Kind, Node};
use super::{blocks, rests};
use crate::observed::ObservedSession;

type Tally = BTreeMap<String, usize>;

/// Records of one type: how many, how many gave rows, and from which versions.
#[derive(Default)]
struct Type {
    records: usize,
    told: usize,
    versions: BTreeSet<Vec<u32>>,
}

#[derive(Default)]
struct Counts {
    all: Tally,
    rows: Tally,
    gaps: Tally,
    orphans: Tally,
    /// By version, what may show a form that is not read.
    odd: BTreeMap<Vec<u32>, Tally>,
    types: BTreeMap<String, Type>,
    /// Who a text of the user role is from, as Codex marks it, and the row it got.
    marks: Tally,
    slowest: (Duration, u64),
    bytes: u64,
    time: Duration,
}

fn add(tally: &mut Tally, name: impl Into<String>, n: usize) {
    *tally.entry(name.into()).or_default() += n;
}

/// A name of a type, and nothing else that could stand in its place.
fn name(v: &Value) -> &str {
    let plain = |s: &&str| {
        let fits = |c: char| c.is_ascii_alphanumeric() || "_-.".contains(c);
        s.len() <= 48 && s.chars().all(fits) && s.chars().filter(char::is_ascii_digit).count() < 5
    };
    match v {
        Value::Null => "-",
        v => v.as_str().filter(plain).unwrap_or("(odd)"),
    }
}

fn version(v: &Value) -> Vec<u32> {
    let parts = v.as_str().unwrap_or_default().split(['.', '-']);
    parts.map_while(|n| n.parse().ok()).take(3).collect()
}

fn dotted(v: &[u32]) -> String {
    let parts: Vec<_> = v.iter().map(u32::to_string).collect();
    parts.join(".")
}

fn files(dir: &Path, depth: usize, out: &mut Vec<PathBuf>, counts: &mut Counts) {
    let Ok(entries) = fs::read_dir(dir) else {
        return add(&mut counts.all, "folders that cannot be read", 1);
    };
    for entry in entries.flatten() {
        let path = entry.path();
        match entry.file_type() {
            Ok(t) if t.is_dir() && depth > 0 => files(&path, depth - 1, out, counts),
            Ok(t) if t.is_file() && path.extension().is_some_and(|e| e == "jsonl") => {
                out.push(path);
            }
            _ => add(&mut counts.all, "other files", 1),
        }
    }
}

/// The types of a file's records; also the keys of the calls that Codex told of itself.
fn types(path: &Path, counts: &mut Counts) -> Option<(Vec<u32>, HashSet<String>)> {
    let mut input = BufReader::with_capacity(1 << 20, File::open(path).ok()?);
    let (mut line, mut start, mut told) = (Vec::new(), 0, HashSet::new());
    let mut wrote = Vec::new();
    loop {
        line.clear();
        let n = input.read_until(b'\n', &mut line).ok()?;
        if n == 0 {
            return Some((wrote, told));
        }
        let at = start;
        start += n;
        add(&mut counts.all, "records", 1);
        let Some(row) = (n <= RECORD_MAX)
            .then(|| serde_json::from_slice::<Value>(&line).ok())
            .flatten()
        else {
            continue;
        };
        let p = &row["payload"];
        if row["type"] == "session_meta" {
            wrote = version(&p["cli_version"]);
        }
        let parts = blocks(&row);
        for (i, part) in parts.iter().enumerate() {
            let itself = part.tie.as_ref().is_some_and(|t| t.told);
            if part.kind == Kind::Tool && itself {
                told.insert(format!("@{at}.{i}"));
            }
        }
        let mut label = format!("{} {}", name(&row["type"]), name(&p["type"]));
        if p["item"].is_object() {
            label += &format!(" {}", name(&p["item"]["type"]));
            if p["item"]["type"] == "Extension" {
                label += &format!(" {}", name(&p["item"]["kind"]));
            }
        }
        if p["type"] == "message" {
            label += &format!(" {}", name(&p["role"]));
            if p["role"] == "user" {
                let kinds = &p["internal_chat_message_metadata_passthrough"]["content_item_kinds"];
                for (n, _) in super::texts(&p["content"]) {
                    let row = if parts.len() == 1 {
                        parts[0].note.unwrap_or("turn")
                    } else {
                        "several or none"
                    };
                    add(
                        &mut counts.marks,
                        format!("{} as {row}", name(&kinds[n])),
                        1,
                    );
                }
            }
        }
        let kind = counts.types.entry(label).or_default();
        kind.records += 1;
        kind.told += usize::from(!parts.is_empty() || rests(&row).is_some());
        kind.versions.insert(wrote.clone());
    }
}

fn row(n: &Node) -> String {
    let kind = serde_json::to_value(n.kind).unwrap_or_default();
    let more = [n.note, n.does, n.state];
    let more: Vec<_> = more.into_iter().flatten().collect();
    format!("{} {}", name(&kind), more.join(" "))
}

fn count(path: &Path, sources: &Sources, counts: &mut Counts) -> Option<()> {
    let head = {
        let mut line = Vec::new();
        BufReader::new(File::open(path).ok()?)
            .read_until(b'\n', &mut line)
            .ok()?;
        serde_json::from_slice::<Value>(&line).ok()?
    };
    let p = &head["payload"];
    let id = p["id"].as_str()?;
    let session = |id: &str| ObservedSession::blank("here", "codex", id, None, 0);
    if sources.open(&session(id), None).is_err() {
        add(&mut counts.all, "threads not found by their ID", 1);
    }
    let above = (p["session_id"].as_str().filter(|top| *top != id))
        .or_else(|| p["parent_thread_id"].as_str());
    if let Some(top) = above {
        let found = sources.worker(&session(top), id).is_ok();
        let says = if found { "accepted" } else { "refused" };
        add(&mut counts.all, format!("threads of helpers, {says}"), 1);
    }
    let mut s = session(id);
    s.transcript_path = Some(path.to_str()?.to_owned());
    let start = Instant::now();
    let mut file = match sources.open(&s, None) {
        Ok(file) => file,
        Err(e) => {
            add(&mut counts.all, format!("not opened: {:?}", e.kind()), 1);
            return Some(());
        }
    };
    let mut index = Index::default();
    index.update(&mut file, sources, &s).ok()?;
    let took = start.elapsed();
    let bytes = file.metadata().ok()?.len();
    counts.slowest = counts.slowest.max((took, bytes));
    counts.bytes += bytes;
    counts.time += took;

    let (wrote, told) = types(path, counts)?;
    let odd = counts.odd.entry(wrote).or_default();
    add(odd, "files", 1);
    for w in index.workers(0) {
        let found = (w.agent.as_deref()).is_some_and(|id| sources.worker(&s, id).is_ok());
        let says = if found { "found" } else { "not found" };
        add(&mut counts.all, format!("helpers below a call, {says}"), 1);
        add(odd, format!("helpers {says}"), 1);
    }
    let helpers: HashSet<_> = index.workers(0).filter_map(|w| w.parent).collect();
    let last = index.rows.iter().rposition(|n| n.did.is_some());
    for n in &index.rows {
        add(&mut counts.rows, row(n), 1);
        if n.parent.is_none() && n.did.is_none() {
            add(&mut counts.orphans, row(n), 1);
        }
        match n.kind {
            Kind::Gap => {
                let why = match &*n.summary {
                    "Record exceeds 16 MiB" => "record over 16 MiB",
                    "Invalid transcript record" => "invalid record",
                    _ => "other",
                };
                add(&mut counts.gaps, why, 1);
            }
            Kind::Turn if n.summary.starts_with('<') => add(odd, "prompts that open with <", 1),
            Kind::Tool => {
                add(odd, "calls", 1);
                if told.contains(&n.key) {
                    let what = format!("told without a call: {}", n.does.unwrap_or("-"));
                    add(odd, what, 1);
                }
                if n.state.is_none() && last.is_some_and(|l| n.id < l) {
                    let what = format!("no end in an old turn: {}", n.does.unwrap_or("-"));
                    add(odd, what, 1);
                }
                if n.does == Some("helper") && !helpers.contains(&n.id) {
                    let state = n.state.unwrap_or("open");
                    add(odd, format!("spawned without a helper: {state}"), 1);
                }
                if n.label == "exec" {
                    add(odd, "code without a call by name", 1);
                }
            }
            _ => {}
        }
    }
    Some(())
}

#[test]
#[ignore = "counts over the real threads of this machine; run it alone, by hand"]
fn count_the_real_threads() {
    let Some(home) = std::env::var_os("HOME") else {
        return;
    };
    let home = Path::new(&home);
    let mut counts = Counts::default();
    let mut all = Vec::new();
    files(&home.join(".codex/sessions"), 3, &mut all, &mut counts);
    add(&mut counts.all, "files", all.len());
    let sources = Sources::new(home);
    // A message of a panic can hold what was read.
    let hook = take_hook();
    set_hook(Box::new(|p| {
        let at = p.location();
        let file = at.and_then(|l| Path::new(l.file()).file_name()?.to_str());
        println!("panic in {file:?}, line {:?}", at.map(|l| l.line()));
    }));
    for path in &all {
        let done = catch_unwind(AssertUnwindSafe(|| count(path, &sources, &mut counts)));
        match done {
            Ok(Some(())) => {}
            Ok(None) => add(&mut counts.all, "files not counted", 1),
            Err(_) => add(&mut counts.all, "files that broke the reader", 1),
        }
    }
    set_hook(hook);
    let show = |title: &str, tally: &Tally| {
        println!("\n{title}");
        for (name, n) in tally {
            println!("{n:>9}  {name}");
        }
    };
    show("All", &counts.all);
    show("Rows", &counts.rows);
    show("Gaps", &counts.gaps);
    show("Rows without a parent that head nothing", &counts.orphans);
    show("Texts of the user role by Codex's mark", &counts.marks);
    for (version, tally) in &counts.odd {
        show(&format!("Codex {}", dotted(version)), tally);
    }
    println!("\nRecord types: records, those that gave something, versions");
    for (label, t) in &counts.types {
        let first = dotted(t.versions.first().map_or(&[], |v| v));
        let last = dotted(t.versions.last().map_or(&[], |v| v));
        println!("{:>9} {:>9}  {label}  {first} to {last}", t.records, t.told);
    }
    let (took, bytes) = counts.slowest;
    println!(
        "\n{} MB read and indexed in {:.1} s; the slowest file {} MB in {:.2} s",
        counts.bytes / 1_000_000,
        counts.time.as_secs_f64(),
        bytes / 1_000_000,
        took.as_secs_f64()
    );
}
