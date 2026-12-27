//! Fuzzy search over an index. The weights are those of the palette's `fuzzy`
//! (web/shell/palette.ts): runs, word starts and prefixes win.
//! Unlike a title, a long text holds almost any letters in order. So a word's letters
//! must stay close together, and a word found whole counts far above strewn letters.
use serde::Serialize;

use super::Node;

pub(super) const TEXT_MAX: usize = 200;
pub(super) const WORDS_MAX: usize = 8;
/// Letters shown before the first match in a long text.
const LEAD: usize = 40;

#[derive(Serialize)]
pub(super) struct Hit {
    pub node: Node,
    /// The text that matched, on one line, and its matched UTF-16 positions.
    pub line: String,
    pub marks: Vec<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn: Option<Turn>,
}

#[derive(Serialize)]
pub(super) struct Turn {
    pub id: usize,
    pub key: String,
    pub summary: String,
}

pub(super) struct Words(Vec<Vec<char>>);

fn lower(c: char) -> char {
    c.to_lowercase().next().unwrap_or(c)
}

impl Words {
    pub fn new(text: &str) -> Self {
        let words = text.split_whitespace().take(WORDS_MAX);
        Self(words.map(|w| w.chars().map(lower).collect()).collect())
    }

    /// The score and the matched positions. Every word must match, in any order.
    pub fn find(&self, text: &str) -> Option<(f32, Vec<usize>)> {
        let text: Vec<char> = text.chars().map(lower).collect();
        let (mut score, mut marks) = (0.0, Vec::new());
        for word in &self.0 {
            let (s, at) = best(word, &text)?;
            score += s;
            marks.extend(at);
        }
        marks.sort_unstable();
        marks.dedup();
        Some((score, marks))
    }
}

fn best(word: &[char], text: &[char]) -> Option<(f32, Vec<usize>)> {
    let reach = word.len() * 3 + 10;
    let mut best: Option<(f32, Vec<usize>)> = None;
    for start in 0..text.len() {
        if text[start] != word[0] {
            continue;
        }
        let (mut score, mut marks) = (0.0, Vec::with_capacity(word.len()));
        for (i, c) in text.iter().enumerate().skip(start).take(reach) {
            if *c != word[marks.len()] {
                continue;
            }
            score += 1.0;
            if marks.last().is_some_and(|last| last + 1 == i) {
                score += 5.0;
            }
            if i == 0 || !text[i - 1].is_alphanumeric() {
                score += 8.0;
            }
            marks.push(i);
            if marks.len() == word.len() {
                break;
            }
        }
        // Single letters strewn over a sentence are no match: some must stand in a row
        // or start a word.
        if marks.len() < word.len() || (word.len() > 2 && score < word.len() as f32 * 3.0) {
            continue;
        }
        let gaps = marks[marks.len() - 1] - start + 1 - word.len();
        if gaps == 0 {
            score += word.len() as f32 * 3.0 + if start == 0 { 12.0 } else { 0.0 };
        }
        score -= gaps as f32 * 0.5;
        score -= text.len().min(200) as f32 * 0.03 + start.min(60) as f32 * 0.2;
        if best.as_ref().is_none_or(|(s, _)| score > *s) {
            best = Some((score, marks));
        }
    }
    best
}

/// Starts a long line shortly before its first match.
pub(super) fn show(text: &str, marks: &[usize]) -> (String, Vec<usize>) {
    let chars: Vec<char> = text.chars().collect();
    let first = marks.first().copied().unwrap_or(0);
    let mut cut = 0;
    if first > LEAD * 2 {
        cut = first - LEAD;
        cut = (cut..first)
            .find(|i| chars[i - 1].is_whitespace())
            .unwrap_or(cut);
    }
    let mut line = String::from(if cut > 0 { "…" } else { "" });
    let (mut at, mut shown) = (line.encode_utf16().count(), Vec::new());
    let mut marks = marks.iter().peekable();
    for (i, c) in chars.into_iter().enumerate().skip(cut).take(240) {
        if marks.next_if_eq(&&i).is_some() {
            shown.push(at);
        }
        at += c.len_utf16();
        line.push(c);
    }
    (line, shown)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn score(q: &str, text: &str) -> Option<f32> {
        Words::new(q).find(text).map(|(s, _)| s)
    }

    #[test]
    fn letters_in_order_with_gaps_and_words_in_any_order() {
        assert!(score("wgtest", "Run the WireGuard test").is_some());
        assert!(score("test wire", "Run the WireGuard test").is_some());
        assert!(score("bttn", "a literal <button>").is_some());
        assert!(score("tsetgw", "Run the WireGuard test").is_none());
        assert!(score("wgtest nix", "Run the WireGuard test").is_none());
        assert!(score("test", "The test passed") > score("test", "The best attempt"));
        let strewn = "Merge Workbench, tag both releases";
        assert!(score("worktree", "All four worktrees are clean") > score("worktree", strewn));
        assert!(score("eater", "the last time she wrote").is_none());
        // The letters are there, but a paragraph apart.
        let far = format!("w{}g{}test", " ".repeat(40), " ".repeat(40));
        assert!(score("wgtest", &far).is_none());
    }

    #[test]
    fn a_long_line_starts_near_its_match_and_counts_utf16() {
        let text = format!("{}😀 needle", "word ".repeat(40));
        let (_, marks) = Words::new("needle").find(&text).unwrap();
        let (line, marks) = show(&text, &marks);
        assert!(line.starts_with("…word") && line.len() < 80);
        let units: Vec<u16> = line.encode_utf16().collect();
        let found: Vec<u16> = marks.iter().map(|&i| units[i]).collect();
        assert_eq!(String::from_utf16(&found).unwrap(), "needle");
    }
}
