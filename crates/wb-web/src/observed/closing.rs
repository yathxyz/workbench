//! The record a session writes before it finishes (design F-A57): whether it has all its
//! parts, and whether the words it quotes are its owner's.

use serde::Serialize;

use super::normalize::excerpt;

/// The parts, in their order.
const PARTS: [&str; 10] = [
    "Result",
    "What needs the owner",
    "What the owner asked",
    "What we decided",
    "What we did not prove",
    "What is open",
    "Where it is",
    "What we learned",
    DETAILS,
    END,
];
/// How many of them a record must have.
const NEEDED: usize = 8;
/// Prose, as long as it likes: it may be missing, and its lines do not count.
const DETAILS: &str = "Details";
/// What comes after the parts is not looked at.
const END: &str = "Open this agent again";
const LINES_MAX: usize = 60;
/// Of a part, in a list.
const SHORT: usize = 400;
/// What the items of a Result start with.
const LABELS: [&str; 5] = ["Goal", "Done", "Proof", "Not done", "Your step"];

/// The heading a line is, as `## Result` or `**Result**`.
fn heading(line: &str) -> Option<&str> {
    let line = line.trim();
    (line.strip_prefix("## ")).or_else(|| line.strip_prefix("**")?.strip_suffix("**"))
}

/// The text of each part, or what is wrong with the record.
fn parts(record: &str) -> Result<Vec<String>, Vec<String>> {
    let mut found: Vec<(usize, Vec<&str>)> = Vec::new();
    let mut lines = 0;
    for line in record.lines() {
        let last = found.last().map(|(part, _)| PARTS[*part]);
        // A heading may say more in brackets.
        let part = heading(line).and_then(|h| {
            let name = h.split_once(" (").map_or(h, |(name, _)| name);
            PARTS.iter().position(|p| *p == name.trim())
        });
        // Details are the last part, and a heading in them is prose.
        let part = part.filter(|p| match PARTS[*p] {
            END => true,
            DETAILS => last == Some(PARTS[NEEDED - 1]),
            _ => last != Some(DETAILS),
        });
        match (part.map(|p| PARTS[p]), last) {
            (Some(END), _) => break,
            (None, Some(DETAILS)) => continue,
            (Some(DETAILS), _) => {}
            _ => lines += 1,
        }
        match (part, found.last_mut()) {
            (Some(part), _) => found.push((part, Vec::new())),
            (None, Some((_, text))) => text.push(line),
            (None, None) => {}
        }
    }
    let mut wrong = Vec::new();
    if lines > LINES_MAX {
        wrong.push(format!("the record has {lines} lines, {LINES_MAX} at most"));
    }
    let mut texts = vec![String::new(); NEEDED];
    for (part, name) in PARTS.iter().enumerate().take(NEEDED) {
        let mut of = found.iter().filter(|(p, _)| *p == part);
        match (of.next(), of.next()) {
            (None, _) => wrong.push(format!("the heading \"{name}\" is missing")),
            (_, Some(_)) => wrong.push(format!("the heading \"{name}\" is there twice")),
            (Some((_, text)), None) => {
                texts[part] = text.join("\n").trim().to_owned();
                if texts[part].is_empty() {
                    wrong.push(format!("nothing stands under \"{name}\""));
                }
            }
        }
    }
    if wrong.is_empty() && !found.is_sorted_by_key(|(part, _)| *part) {
        wrong.push(format!(
            "the headings stand in this order: {}",
            PARTS[..NEEDED].join(", ")
        ));
    }
    if wrong.is_empty() {
        Ok(texts)
    } else {
        Err(wrong)
    }
}

/// Without what a copy changes: line ends, more than one space, the kind of quotation mark.
fn plain(text: &str) -> String {
    let same = |c: char| match c {
        '\u{201c}' | '\u{201d}' => '"',
        '\u{2018}' | '\u{2019}' => '\'',
        c => c,
    };
    let words: String = text.chars().map(same).collect();
    words.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The items of a list, or its paragraphs, each on one line.
fn items(text: &str) -> Vec<String> {
    let mut out = vec![String::new()];
    for line in text.lines() {
        if line.trim().is_empty() || line.starts_with("- ") || line.starts_with("* ") {
            out.push(String::new());
        }
        if let Some(item) = out.last_mut() {
            item.push(' ');
            item.push_str(line);
        }
    }
    out.iter().map(|i| plain(i)).collect()
}

/// The folders a text names.
fn folders(text: &str) -> Vec<String> {
    let mut out: Vec<String> = text
        .split(|c: char| c.is_whitespace() || "`\"'()<>,;".contains(c))
        .filter(|w| w.starts_with('/'))
        .map(|w| w.trim_end_matches(['.', ':', '/']).to_owned())
        .filter(|w| !w.is_empty())
        .collect();
    out.sort();
    out.dedup();
    out
}

/// What a whole record says for its row, and the folders where the work is.
#[derive(Debug, PartialEq)]
pub struct Closing {
    pub result: String,
    pub folders: Vec<String>,
}

/// Whether a word is the name of a project, which is also that of its folder.
pub fn project(name: &str) -> bool {
    let fits = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-';
    (1..=64).contains(&name.len()) && name.bytes().all(fits)
}

/// What the owner is shown of a record before they open it.
#[derive(Debug, PartialEq, Serialize)]
pub struct Told {
    /// The items of the Result by their labels; none when it has no labels.
    summary: Vec<Point>,
    /// What an older record says instead.
    result: String,
    needs: String,
    open: String,
}

#[derive(Debug, PartialEq, Serialize)]
struct Point {
    label: &'static str,
    text: String,
}

impl Told {
    /// Of a text without the parts of a record.
    pub fn of(text: &str) -> Told {
        Told {
            summary: Vec::new(),
            result: short(text),
            needs: String::new(),
            open: String::new(),
        }
    }
}

pub fn told(record: &str) -> Option<Told> {
    let texts = parts(record).ok()?;
    // "Nothing" and "None" say the same, whatever stands around them.
    let unless_nothing = |text: &str| {
        let text = short(text);
        let word = text.trim_matches(|c: char| !c.is_alphanumeric());
        if ["nothing", "none"].contains(&&*word.to_lowercase()) {
            String::new()
        } else {
            text
        }
    };
    let summary = summary(&texts[0]);
    Some(Told {
        result: if summary.is_empty() {
            short(&texts[0])
        } else {
            String::new()
        },
        summary,
        needs: unless_nothing(&texts[1]),
        open: unless_nothing(&texts[5]),
    })
}

/// The items of a Result, when each has its label.
fn summary(result: &str) -> Vec<Point> {
    let labelled = |item: &str| {
        let item = item
            .strip_prefix("- ")
            .or_else(|| item.strip_prefix("* "))?;
        let (label, text) = item.split_once(": ")?;
        let label = LABELS.into_iter().find(|l| *l == label)?;
        Some((label, text.to_owned()))
    };
    // One with a label is an item of its own, however far it is indented.
    let flush = |line| Some(str::trim_start(line)).filter(|l| labelled(l).is_some());
    let lines: Vec<_> = result.lines().map(|l| flush(l).unwrap_or(l)).collect();
    let items = items(&lines.join("\n")).into_iter();
    let points = items.filter(|i| !i.is_empty()).map(|item| {
        let (label, text) = labelled(&item)?;
        Some(Point { label, text })
    });
    points.collect::<Option<_>>().unwrap_or_default()
}

/// The first three sentences, in one line.
fn short(text: &str) -> String {
    let items = items(text).into_iter().filter(|i| !i.is_empty());
    let bare = |i: String| i.trim_start_matches(['-', '*', ' ']).to_owned();
    let text = items.map(bare).collect::<Vec<_>>().join(" ");
    let ends = text.match_indices(['.', '!', '?']).map(|(at, _)| at + 1);
    let mut ends = ends.filter(|at| text[*at..].starts_with(' '));
    excerpt(ends.nth(2).map_or(&text, |at| &text[..at]), SHORT)
}

/// Reads a record, or gives all that is wrong with it; `typed` is what its owner typed in
/// the session. A quote passed on by the `coordinator` names it instead.
pub fn read(
    record: &str,
    typed: &[String],
    coordinator: Option<&str>,
) -> Result<Closing, Vec<String>> {
    let texts = parts(record)?;
    let typed: Vec<String> = typed.iter().map(|t| plain(t)).collect();
    let mut wrong = Vec::new();
    for item in items(&texts[2]) {
        if coordinator.is_some_and(|name| item.contains(name)) {
            continue;
        }
        // Every second piece between the marks is a quote.
        let quotes = item.split('"').skip(1).step_by(2);
        for quote in quotes.map(str::trim).filter(|q| !q.is_empty()) {
            if !typed.iter().any(|t| t.contains(quote)) {
                let start: String = quote.chars().take(60).collect();
                let or = coordinator.map(|name| format!(", or say that {name} passed it on"));
                wrong.push(format!(
                    "the owner did not type this in this session: \"{start}\"; \
                     quote it exactly{}",
                    or.unwrap_or_default()
                ));
            }
        }
    }
    if !wrong.is_empty() {
        return Err(wrong);
    }
    Ok(Closing {
        result: plain(&texts[0]),
        folders: folders(&texts[6]),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(asked: &str) -> String {
        format!(
            "# Closing record: harbour\n\n## Result\nThe map loads.\n\n\
             ## What needs the owner\nNothing\n\n## What the owner asked\n{asked}\n\n\
             ## What we decided\n- Names beside the piers.\n\n\
             **What we did not prove**\nNobody tried it offline.\n\n\
             ## What is open (until March)\n- The winter depths.\n\n\
             ## Where it is\n/srv/harbour\n\n## What we learned\nNothing new.\n\n\
             ## Open this agent again\nopen-again.sh harbour\n"
        )
    }

    fn faults(record: &str, typed: &[String]) -> Vec<String> {
        read(record, typed, Some("Ada")).err().unwrap_or_default()
    }

    #[test]
    fn a_record_says_its_result_and_where_the_work_is() {
        let more = "- Folder: `/srv/harbour/`, branch `main`.\n- Look in /srv/harbour, /srv/maps.";
        let read = read(&record("Nothing.").replace("/srv/harbour", more), &[], None).unwrap();
        assert_eq!(read.result, "The map loads.");
        assert_eq!(read.folders, ["/srv/harbour", "/srv/maps"]);
    }

    #[test]
    fn a_row_tells_three_sentences_and_leaves_out_nothing() {
        let result = "- The map loads.\n- All 4.5 km of piers\n  have names! Tests pass. More.";
        let told = told(&record("Nothing.").replace("The map loads.", result)).unwrap();
        assert_eq!(
            told.result,
            "The map loads. All 4.5 km of piers have names! Tests pass."
        );
        assert_eq!((&*told.needs, &*told.open), ("", "The winter depths."));
        for none in ["None.", "- Nothing.", "**none**"] {
            let record = record("Nothing.").replace("- The winter depths.", none);
            assert_eq!(super::told(&record).unwrap().open, "", "{none}");
        }
        assert_eq!(super::told("finished, 2026-12-24"), None);
    }

    #[test]
    fn a_result_with_labels_is_told_item_by_item() {
        let result = "- Goal: a map on the phone.\n- Done: it loads. In one\n  second. Even at sea. Really.\n\
                      - Done: names: all.\n- Proof: ten trials.\n- Not done: Nothing\n- Your step: Try it.";
        let labelled = record("Nothing.").replace("The map loads.", result);
        let told = |record: &str| {
            let told = super::told(record).unwrap();
            let points = told.summary.into_iter().map(|p| (p.label, p.text));
            (points.collect::<Vec<_>>(), told.result)
        };
        let (points, rest) = told(&labelled);
        let points: Vec<_> = points.iter().map(|(l, t)| (*l, &**t)).collect();
        assert_eq!(
            points,
            [
                ("Goal", "a map on the phone."),
                ("Done", "it loads. In one second. Even at sea. Really."),
                ("Done", "names: all."),
                ("Proof", "ten trials."),
                ("Not done", "Nothing"),
                ("Your step", "Try it."),
            ]
        );
        assert_eq!(rest, "");
        let indented = result.replace("- ", "  * ");
        let indented = record("Nothing.").replace("The map loads.", &indented);
        assert_eq!(told(&indented), told(&labelled));
        // One item without a label, and it is an older record.
        let (points, rest) = told(&labelled.replace("- Proof: ten", "- Ten"));
        assert!(
            points.is_empty() && rest.starts_with("Goal: a map"),
            "{rest}"
        );
    }

    #[test]
    fn details_may_follow_and_are_as_long_as_they_like() {
        let end = "## Open this agent again";
        let details = format!("## Details\n{}\n{end}", "One more line.\n".repeat(80));
        let long = record("Nothing.").replace(end, &details);
        assert_eq!(faults(&long, &[]), [""; 0]);
        assert_eq!(told(&long), told(&record("Nothing.")));
        // Nor does their heading count: 60 lines stay 60.
        let (parts, _) = long.split_once("## Details").unwrap();
        let more = "\n".repeat(LINES_MAX - parts.lines().count());
        let full = long.replace("The map loads.", &format!("The map loads.{more}"));
        assert_eq!(faults(&full, &[]), [""; 0]);
        let over = full.replace("The map loads.", "The map loads.\n");
        assert!(faults(&over, &[])[0].contains("has 61 lines"));
        // A heading in them is prose, and before the last part they are no part.
        let quoting = long.replace("## Details\n", "## Details\n**Result**\n## Details\n");
        assert_eq!(told(&quoting), told(&long));
        let early = record("Nothing.").replace("The map loads.", "It loads.\n## Details\nAll.");
        assert_eq!(told(&early).unwrap().result, "It loads. ## Details All.");
    }

    fn typed() -> Vec<String> {
        vec![
            "Please make the map \u{201c}usable\u{201d} on my phone,\nand don't lose the depths."
                .into(),
        ]
    }

    #[test]
    fn a_whole_record_with_the_owners_own_words_has_no_fault() {
        for asked in [
            "- 2026-12-24: \"on my phone, and don\u{2019}t lose the depths\"",
            "- 2026-12-24, passed on by Ada: \"Something said elsewhere.\"",
            "He typed no words in this session.",
        ] {
            assert_eq!(faults(&record(asked), &typed()), [""; 0], "{asked}");
        }
    }

    #[test]
    fn words_the_owner_did_not_type_are_named() {
        // One item that names who passed it on does not excuse the next.
        let asked = "- From Ada: \"Something.\"\n- 2026-12-24: \"make it blue\"";
        let wrong = faults(&record(asked), &typed());
        assert_eq!(wrong.len(), 1, "{wrong:?}");
        assert!(wrong[0].contains("\"make it blue\""), "{wrong:?}");
        // Without a session that coordinates, nobody passes anything on.
        let wrong = read(&record(asked), &typed(), None).unwrap_err();
        assert_eq!(wrong.len(), 2, "{wrong:?}");
    }

    #[test]
    fn a_record_that_is_not_whole_says_all_that_is_wrong() {
        let whole = record("Nothing.");
        let without = whole.replace("## What needs the owner\nNothing\n", "");
        let wrong = faults(&without.replace("/srv/harbour", ""), &[]);
        assert_eq!(
            wrong,
            [
                "the heading \"What needs the owner\" is missing",
                "nothing stands under \"Where it is\""
            ]
        );
        let swapped = (whole.replace("## Result", "## X"))
            .replace("## What we learned", "## Result")
            .replace("## X", "## What we learned");
        assert!(faults(&swapped, &[])[0].starts_with("the headings stand in this order"));
        let long = whole.replace("The map loads.", &"The map loads.\n".repeat(50));
        assert!(faults(&long, &[])[0].contains("60 at most"));
        // What stands below is the program's own.
        let below = format!("{whole}{}", "more\n".repeat(50));
        assert_eq!(faults(&below, &[]), [""; 0]);
    }
}
