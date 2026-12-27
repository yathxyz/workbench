use std::cell::Cell;
use std::collections::BTreeSet;
use std::fs::OpenOptions;
use std::io::{BufWriter, Write};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::super::Query;
use super::super::tests::{Fixture, worker};
use super::super::told::told;
use super::*;

impl Fixture {
    fn search(&self, text: &str) -> Value {
        self.get(json!({"find": text, "in": "all"}))
    }

    /// The ids of the rows that are found, and the line of each.
    fn finds(&self, text: &str) -> Vec<(u64, String)> {
        let found = self.search(text);
        assert_eq!(found["cut"], Value::Null);
        let hits = found["hits"].as_array().unwrap().iter();
        hits.map(|h| {
            let line = h["line"].as_str().unwrap().to_owned();
            (h["node"]["id"].as_u64().unwrap(), line)
        })
        .collect()
    }

    fn ids(&self, text: &str) -> Vec<u64> {
        self.finds(text).into_iter().map(|(id, _)| id).collect()
    }

    /// A record as another program would write it.
    fn write(&self, line: &str) {
        let mut file = OpenOptions::new().append(true).open(&self.file).unwrap();
        writeln!(file, "{line}").unwrap();
    }
}

fn owner(id: &str, text: &str) -> Value {
    json!({"uuid":id, "parentUuid":null, "type":"user", "cwd":"/home/me/garden",
        "message":{"role":"user", "content":text}})
}

fn calls(id: &str, input: Value) -> Value {
    json!({"uuid":format!("{id}.call"), "parentUuid":"q", "message":{"role":"assistant",
        "content":[{"type":"tool_use", "id":id, "name":"Bash", "input":input}]}})
}

fn gives(id: &str, content: &str) -> Value {
    json!({"uuid":format!("{id}.result"), "parentUuid":format!("{id}.call"), "message":{"role":"user",
        "content":[{"type":"tool_result", "tool_use_id":id, "content":content}]}})
}

/// The marked letters of a hit.
fn marked(hit: &Value) -> String {
    let line: Vec<u16> = hit["line"].as_str().unwrap().encode_utf16().collect();
    let marks = hit["marks"].as_array().unwrap().iter();
    let units: Vec<u16> = marks.map(|m| line[m.as_u64().unwrap() as usize]).collect();
    String::from_utf16_lossy(&units)
}

#[test]
fn a_call_is_found_by_every_word_of_its_own_and_its_results() {
    let f = Fixture::new("claude");
    f.add(owner("q", "Look at the pond"));
    f.add(calls(
        "a",
        json!({"command":"ls pond\ncat notes/heron.txt", "description":"Look", "timeout":7000}),
    ));
    f.add(calls("b", json!({"command":"true", "description":"Wait"})));
    f.add(gives("b", "nothing"));
    let long = "a frog\n".repeat(300);
    f.add(gives(
        "a",
        &format!("{long}the Kingfisher sat here\n{long}"),
    ));
    // Without `in` only what the rows show is searched.
    assert_eq!(f.get(json!({"find":"kingfisher"}))["hits"], json!([]));
    let found = f.search("kingfisher");
    let hit = &found["hits"][0];
    assert_eq!(found["hits"].as_array().unwrap().len(), 1);
    assert_eq!(
        (&hit["node"]["id"], &hit["node"]["kind"], &found["more"]),
        (&json!(2), &json!("tool"), &json!(false))
    );
    assert_eq!(hit["line"], "the Kingfisher sat here");
    assert_eq!(marked(hit), "Kingfisher");
    assert_eq!(hit["turn"]["summary"], "Look at the pond");
    // One word is in the call and the other in its result, in any order.
    let both = f.finds("KINGFISHER heron");
    assert_eq!((both.len(), both[0].0), (1, 2));
    assert!(f.ids("heron nothing").is_empty());
    assert_eq!(f.ids("7000"), [2]);
    // Not fuzzy.
    assert!(f.ids("kngfshr").is_empty());
    // In the order of the history, the row's own line where that has the words.
    let look = f.finds("look");
    assert_eq!(look[0], (1, "Look at the pond".to_owned()));
    assert_eq!(look[1], (2, "Bash Look".to_owned()));
    assert_eq!(f.ids("pond -heron"), [1]);
    assert_eq!(f.ids("-pond"), [3]);
    // A kind counts for the results too.
    let kind = |kind: &str| f.get(json!({"find":"pond", "in":"all", "kind":kind}));
    assert_eq!(kind("you")["hits"][0]["node"]["id"], 1);
    assert_eq!(kind("error")["hits"], json!([]));
}

#[test]
fn letters_that_json_escapes_and_large_ones_are_found() {
    let f = Fixture::new("claude");
    f.add(owner("q", "Grüße aus ÖSTERREICH, привет"));
    let raw = |id: &str, text: &str| {
        f.write(&format!(
            r#"{{"uuid":"{id}","parentUuid":"q","type":"assistant","message":{{"role":"assistant","content":[{{"type":"text","text":"{text}"}}]}}}}"#
        ));
    };
    raw("a", r"\u00d6sterreich \u043f\u0420\u0438\u0432\u0435\u0442");
    raw("b", r#"say \"quiet\"\nC:\\Temp\/new \ud83d\uDC38 frog"#);
    raw("c", "🐸 again");
    assert_eq!(f.ids("österreich"), [1, 2]);
    assert_eq!(f.ids("ПРИВЕТ"), [1, 2]);
    assert_eq!(f.ids("🐸"), [3, 4]);
    for text in ["\"quiet\"", r"c:\temp/NEW", r"\temp"] {
        assert_eq!(f.ids(text), [3], "{text}");
    }
    // Both units of a character that takes two are marked.
    assert_eq!(marked(&f.search("🐸 FROG")["hits"][0]), "🐸frog");
    // What JSON writes for a new line is no letter of the text.
    assert!(f.ids("nC:").is_empty());
    assert!(f.ids("u00d6").is_empty());
    // A letter with two small forms.
    raw(
        "d",
        r"\u03bf\u03b4\u03cc\u03c2 \u03a3\u03bf\u03c6\u03af\u03b1",
    );
    for text in ["οδός", "ΟΔΌΣ", "οδόσ", "ςοφία"] {
        assert_eq!(f.ids(text), [5], "{text}");
    }
    // Codex stores the input of a call as JSON within JSON.
    let f = Fixture::new("codex");
    f.write(r#"{"type":"response_item","payload":{"type":"function_call","call_id":"c","name":"note","arguments":"{\"text\":\"K\\u00f6nig \\\"Lear\\\" \\ud83d\\udc38\"}"}}"#);
    assert_eq!(f.ids("KÖNIG"), [1]);
    assert_eq!(f.ids("\"lear\""), [1]);
    assert_eq!(f.ids("🐸"), [1]);
}

#[test]
fn what_no_row_shows_is_not_found() {
    let f = Fixture::new("claude");
    f.add(owner("q", "Go"));
    f.add(json!({"uuid":"a", "parentUuid":"q", "requestId":"hidden1", "message":{"role":"assistant",
        "id":"hidden2", "model":"hidden3", "content":[
        {"type":"thinking", "thinking":"", "signature":"hidden4"},
        {"type":"redacted_thinking", "data":"hidden5"},
        {"type":"tool_use", "id":"hidden6", "name":"Read", "input":{"file_path":"/home/me/garden/a.txt"}}]}}));
    f.add(
        json!({"type":"file-history-snapshot", "messageId":"hidden7", "snapshot":{"x":"hidden8"}}),
    );
    f.add(json!({"uuid":"b", "parentUuid":"a", "message":{"role":"user", "content":[
        {"type":"tool_result", "tool_use_id":"hidden6", "content":"1\tshown"}]},
        "toolUseResult":{"file":{"filePath":"/home/me/garden/a.txt", "content":"shown", "startLine":1}, "x":"hidden9"}}));
    assert!(f.ids("hidden").is_empty());
    assert_eq!(f.ids("shown"), [2]);
    // The paths are shown from the session's directory.
    assert!(f.ids("garden").is_empty());
    assert_eq!(f.ids("a.txt"), [2]);

    let f = Fixture::new("codex");
    let item = |payload: Value| f.add(json!({"type":"response_item", "payload":payload}));
    item(json!({"type":"message", "role":"assistant", "id":"hidden1",
        "content":[{"type":"output_text", "text":"shown"}]}));
    item(json!({"type":"reasoning", "summary":[], "encrypted_content":"hidden2"}));
    item(
        json!({"type":"function_call", "call_id":"hidden3", "name":"spawn_agent",
        "arguments":json!({"task_name":"dig", "message":"hidden4"}).to_string(),
        "encrypted_function_args":["message"]}),
    );
    f.add(json!({"type":"event_msg", "payload":{"type":"token_count", "x":"hidden5"}}));
    assert!(f.ids("hidden").is_empty());
    assert_eq!((f.ids("shown"), f.ids("dig")), (vec![1], vec![2]));

    let f = Fixture::new("omp");
    f.add(
        json!({"type":"message", "id":"hidden1", "message":{"role":"assistant", "content":[
        {"type":"thinking", "thinking":"", "thinkingSignature":"hidden2"},
        {"type":"text", "text":"shown", "textSignature":"hidden3"}]}}),
    );
    f.add(json!({"type":"model_change", "model":"hidden4"}));
    assert!(f.ids("hidden").is_empty());
    assert_eq!(f.ids("shown").len(), 1);
}

/// The texts of an entry in an answer.
fn strings(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::String(s) => out.push(s.to_lowercase()),
        Value::Array(all) => all.iter().for_each(|v| strings(v, out)),
        Value::Object(all) => {
            let named = all.iter();
            let named = named.filter(|(name, _)| !["does", "how", "workers"].contains(&&***name));
            named.for_each(|(_, v)| strings(v, out));
        }
        _ => {}
    }
}

/// Every word that `entry` gives is found there and nowhere else, in all three harnesses.
#[test]
fn what_an_entry_says_is_what_is_found() {
    for harness in ["claude", "omp", "codex"] {
        let f = told(harness);
        let page = f.get(json!({"limit": 1024}));
        let nodes = page["nodes"].as_array().unwrap();
        let own = |n: &&Value| {
            let up = nodes.iter().find(|up| up["id"] == n["parent"]);
            n["kind"] != "result" || up.is_none_or(|up| up["kind"] != "tool")
        };
        let entries: Vec<(u64, Vec<String>)> = nodes
            .iter()
            .filter(own)
            .map(|n| {
                let entry = json!({"entry": n["id"], "revision": page["revision"]});
                let text = |k: &str| n[k].as_str().unwrap_or_default().to_lowercase();
                let mut all = vec![match &n["kind"] {
                    kind if kind == "tool" => format!("{} {}", text("label"), text("summary")),
                    _ if n["text"].is_string() => text("text"),
                    _ => text("summary"),
                }];
                strings(&f.get(entry), &mut all);
                (n["id"].as_u64().unwrap(), all)
            })
            .collect();
        let texts = entries.iter().flat_map(|(_, all)| all);
        let words: BTreeSet<&str> = texts.flat_map(|t| t.split_whitespace()).collect();
        let words = words
            .iter()
            .filter(|w| w.len() <= 200 && !w.starts_with('-'));
        let mut count = 0;
        for word in words {
            let has = entries
                .iter()
                .filter(|(_, all)| all.iter().any(|t| t.contains(word)));
            let has: Vec<u64> = has.map(|(id, _)| *id).collect();
            let found = f.get(json!({"find":word, "in":"all", "limit":1024}));
            let hits = found["hits"].as_array().unwrap().iter();
            let rows = hits.filter(|h| h["node"]["kind"] != "agent");
            let rows = rows.map(|h| {
                assert!(!h["marks"].as_array().unwrap().is_empty(), "{word}: {h}");
                h["node"]["id"].as_u64().unwrap()
            });
            assert_eq!(rows.collect::<Vec<_>>(), has, "{harness}: {word}");
            count += 1;
        }
        assert!(count > 100, "{harness}: {count}");
    }
}

#[test]
fn a_search_goes_on_where_it_ended_and_says_when_it_was_cut_off() {
    let f = Fixture::new("claude");
    f.add(owner("q", "Go"));
    for i in 0..5 {
        let mut call = calls(&format!("c{i}"), json!({"command":"x"}));
        call["timestamp"] = json!(format!("2026-03-19T13:14:1{}.000Z", i + 1));
        f.add(call);
        f.add(gives(
            &format!("c{i}"),
            &format!("{} reed {i}", "x ".repeat(200)),
        ));
    }
    f.add(owner("r", "reed"));
    let all = f.ids("reed");
    assert_eq!(all.len(), 6);
    let mut query = json!({"find":"reed", "in":"all", "limit":4});
    let first = f.get(query.clone());
    assert_eq!(first["hits"].as_array().unwrap().len(), 4);
    assert_eq!(
        (&first["more"], &first["cut"]),
        (&json!(true), &Value::Null)
    );
    query["after"] = first["next"].clone();
    query["revision"] = first["revision"].clone();
    let rest = f.get(query.clone());
    let ids = rest["hits"].as_array().unwrap().iter();
    let ids: Vec<u64> = ids.map(|h| h["node"]["id"].as_u64().unwrap()).collect();
    assert_eq!((ids.as_slice(), &rest["next"]), (&all[4..], &Value::Null));

    // Each time it is ended at once, and still comes to the end.
    let (mut found, mut after, mut cuts) = (Vec::new(), None, 0u64);
    loop {
        let mut q: Query = serde_json::from_value(json!({"find":"reed", "in":"all"})).unwrap();
        q.after = after;
        let answer = f
            .reader
            .search(&f.registry, "here", &f.session(), &q, Duration::ZERO);
        let answer = serde_json::to_value(answer.unwrap_or_else(|_| panic!("search"))).unwrap();
        let hits = answer["hits"].as_array().unwrap().iter();
        found.extend(hits.map(|h| h["node"]["id"].as_u64().unwrap()));
        after = answer["next"].as_u64().map(|n| n as usize);
        assert_eq!(answer["cut"] == true, after.is_some());
        assert_eq!(answer["more"], after.is_some());
        // How far it came: only the calls have a time here.
        let until = after
            .filter(|_| cuts > 0)
            .map(|_| 1_773_926_050_000 + cuts * 1000);
        assert_eq!(answer["until"], json!(until));
        if after.is_none() {
            break;
        }
        cuts += 1;
    }
    assert_eq!((found, cuts), (all, 6));
    // Nothing is read for one who has gone.
    let q: Query = serde_json::from_value(json!({"find":"reed", "in":"all"})).unwrap();
    drop(Gone(q.gone.clone()));
    assert!(
        f.reader
            .query(&f.registry, "here", &f.session(), &q)
            .is_err()
    );
}

/// The hits of a search that goes on from `next` until it ends, when each part of it is cut
/// off after so many looks at the clock.
fn in_parts(f: &Fixture, text: &str, looks: usize) -> Vec<usize> {
    let (mut hits, mut after) = (Vec::new(), 0);
    loop {
        let q = json!({"find":text, "in":"all", "after":after});
        let q = serde_json::from_value(q).unwrap();
        let search = f.reader.sought(&f.registry, "here", &f.session(), &q);
        let search = search.unwrap_or_else(|_| panic!("search"));
        let left = Cell::new(looks);
        let over = |_| {
            let old = left.replace(left.get().saturating_sub(1));
            Ok(old == 0)
        };
        let found = search.run(64, over).unwrap();
        hits.extend(found.hits.iter().map(|(id, _)| *id));
        let Some(next) = found.next else {
            return hits;
        };
        assert!(next > after, "{text}: {next} after {after}");
        after = next;
    }
}

#[test]
fn a_call_that_is_cut_off_between_its_results_is_not_passed_over() {
    let f = Fixture::new("claude");
    f.add(owner("q", "Go"));
    for call in ["a", "b", "c"] {
        f.add(calls(call, json!({"command":format!("dig {call}")})));
        for i in 0..6 {
            let last =
                ["", " a mole", " a newt"][usize::from(i == 5) * (1 + usize::from(call == "b"))];
            f.add(gives(call, &format!("spade {i}{last}")));
        }
    }
    let [a, b, c] = [2, 9, 16];
    for looks in 0..60 {
        for (text, all) in [
            ("mole", vec![a, c]),
            ("dig newt", vec![b]),
            ("spade -mole", vec![b]),
            ("spade -newt", vec![a, c]),
            ("spade -5", vec![]),
        ] {
            assert_eq!(in_parts(&f, text, looks), all, "{text} after {looks}");
        }
    }
}

#[test]
fn a_worker_stands_behind_its_call_and_hides_no_newer_rows() {
    let f = Fixture::new("claude");
    f.add(owner("q", "Go"));
    f.add(
        json!({"uuid":"a", "parentUuid":"q", "message":{"role":"assistant", "content":[
        {"type":"tool_use", "id":"t", "name":"Agent", "input":{"prompt":"Count"}}]}}),
    );
    let meta = json!({"agentType":"badger", "description":"Count the setts", "toolUseId":"t"});
    worker(&f, "", "mine", meta, &[owner("w", "Count")]);
    f.add(owner("r", "a badger"));
    let query = json!({"find":"badger", "in":"all", "limit":1});
    let first = f.get(query.clone());
    assert_eq!(first["hits"][0]["node"]["kind"], "agent");
    f.add(owner("s", "one more badger"));
    let mut next = query;
    next["after"] = first["next"].clone();
    next["limit"] = json!(64);
    let rest = f.get(next);
    let rest = rest["hits"].as_array().unwrap().iter();
    let rest: Vec<_> = rest
        .map(|h| h["node"]["summary"].as_str().unwrap())
        .collect();
    assert_eq!(rest, ["a badger", "one more badger"]);
}

#[test]
fn the_revision_is_the_one_that_was_searched() {
    let f = Fixture::new("claude");
    f.add(owner("q", "an otter"));
    let q = serde_json::from_value(json!({"find":"otter", "in":"all"})).unwrap();
    let before = f.search("otter");
    let search = f.reader.sought(&f.registry, "here", &f.session(), &q);
    let search = search.unwrap_or_else(|_| panic!("search"));
    f.add(owner("r", "an otter"));
    f.get(json!({}));
    let found = search.run(64, |_| Ok(false)).unwrap();
    let answer = f
        .reader
        .found(&f.registry, "here", &f.session(), &q, search, found);
    let answer = serde_json::to_value(answer.unwrap_or_else(|_| panic!("answer"))).unwrap();
    assert_eq!(answer, before);
    assert_ne!(f.search("otter")["revision"], before["revision"]);
}

#[test]
fn the_line_with_the_most_of_the_words_is_shown() {
    let f = Fixture::new("claude");
    f.add(owner("q", "Go"));
    f.add(calls("a", json!({"command":"x"})));
    for text in ["an otter", "the reed", "no more", "the otter in the reed"] {
        f.add(gives("a", text));
    }
    assert_eq!(
        f.finds("otter reed"),
        [(2, "the otter in the reed".to_owned())]
    );
}

/// A record with many calls and one with all their results.
#[test]
fn the_calls_of_one_record_are_told_apart() {
    let f = Fixture::new("claude");
    f.add(owner("q", "Go"));
    let (calls, results): (Vec<Value>, Vec<Value>) = (0..40)
        .map(|n| {
            let id = format!("c{n}");
            (
                json!({"type":"tool_use", "id":id, "name":"Bash", "input":{"command":"x", "timeout":7000 + n}}),
                json!({"type":"tool_result", "tool_use_id":id, "content":format!("newt {n}.")}),
            )
        })
        .unzip();
    f.add(json!({"uuid":"a", "parentUuid":"q", "message":{"role":"assistant", "content":calls}}));
    f.add(json!({"uuid":"b", "parentUuid":"a", "message":{"role":"user", "content":results}}));
    assert_eq!(f.ids("7007 newt"), [9]);
    assert_eq!(f.ids("7008 7.").len(), 0);
    assert_eq!(f.ids("newt").len(), 40);
    assert_eq!(f.ids("newt 39."), [41]);
}

#[test]
fn a_growing_file_and_one_that_is_replaced_are_searched_as_they_are() {
    let f = Fixture::new("claude");
    f.add(owner("q", "Go"));
    assert!(f.ids("otter").is_empty());
    f.add(calls("a", json!({"command":"cat river"})));
    f.add(gives("a", "an otter"));
    assert_eq!(f.ids("otter river"), [2]);
    let half = owner("r", "otter").to_string();
    let mut file = OpenOptions::new().append(true).open(&f.file).unwrap();
    write!(file, "{half}").unwrap();
    assert_eq!(f.ids("otter"), [2]);
    writeln!(file).unwrap();
    assert_eq!(f.ids("otter"), [2, 4]);
    let old = f.search("otter")["revision"].clone();
    let new = f.file.with_extension("new");
    std::fs::write(&new, format!("{}\n", owner("q", "a stoat"))).unwrap();
    std::fs::rename(&new, &f.file).unwrap();
    assert_eq!((f.ids("otter"), f.ids("stoat")), (vec![], vec![1]));
    let q = json!({"find":"stoat", "in":"all", "revision":old});
    let q = serde_json::from_value(q).unwrap();
    let answer = f.reader.query(&f.registry, "here", &f.session(), &q);
    assert!(answer.is_err());
}

#[test]
fn a_history_without_a_file_and_odd_queries() {
    let f = Fixture::new("claude");
    std::fs::remove_file(&f.file).unwrap();
    assert_eq!(f.ids("ONLY observed").len(), 1);
    let f = Fixture::new("claude");
    assert!(f.ids("anything").is_empty());
    f.add(owner("q", "a -- b"));
    f.add(calls("a", json!({"command":"echo '.*' --"})));
    assert_eq!(f.ids("--"), [1, 2]);
    assert_eq!(f.ids(".*"), [2]);
    // Without a word it lists what is asked for.
    assert_eq!(f.ids(" "), [1]);
    let query = |q: Value| serde_json::from_value::<Query>(q);
    for bad in [
        json!({"in":"all"}),
        json!({"in":"all", "jump":"last"}),
        json!({"find":"x", "after":1}),
    ] {
        assert!(query(bad).unwrap().validate().is_err());
    }
    assert!(query(json!({"find":"x", "in":"rows"})).is_err());
}

#[test]
fn a_word_across_two_parts_of_a_large_file_and_long_records_is_found() {
    let f = Fixture::new("claude");
    f.add(owner("q", "Go"));
    let mut end = f.file.metadata().unwrap().len() as usize;
    // Each record ends its word near the end of a part that is read at once.
    for i in 0..3 {
        let id = format!("a{i}");
        let bare = calls(&id, json!({"command":"dragonfly"})).to_string().len() + 30;
        let fill = CHUNK - (end + bare) % CHUNK + i * 20;
        let command = format!("{}\ndragonfly", "x".repeat(fill));
        f.add(calls(&id, json!({"command":command})));
        end = f.file.metadata().unwrap().len() as usize;
    }
    assert_eq!(f.ids("dragonfly"), [2, 3, 4]);
}

/// Prints how long searches in a made-up history of 100 MB take.
#[test]
#[ignore = "manual measurement; run this test alone in an optimized build"]
fn measure_search() {
    let pieces = (0..100).map(|i| char::from(b'a' + i % 26).to_string());
    let pieces = pieces.collect::<Vec<_>>().join(".");
    const WORDS: [&str; 12] = [
        "garden", "water", "stone", "light", "path", "early", "seed", "wall", "bridge", "leaf",
        "north", "rain",
    ];
    for harness in ["claude", "omp", "codex"] {
        let f = Fixture::new(harness);
        let mut file = BufWriter::new(std::fs::File::create(&f.file).unwrap());
        let (mut size, mut n) = (0, 0usize);
        if harness == "claude" {
            writeln!(file, "{}", owner("q", "Go")).unwrap();
        }
        while size < 100 << 20 {
            let mut text = String::new();
            for i in 0..600 {
                text += WORDS[(n * 7 + i * i + i / 5) % WORDS.len()];
                text.push(if i % 11 == 10 { '\n' } else { ' ' });
            }
            // Each is in every second call, but never both in one.
            text += ["evening", "morning"][n % 2];
            if n == 9000 {
                text += "\na Kingfisher";
            }
            let command = format!("cat notes/{n}.txt");
            let rows = match harness {
                "claude" => [
                    calls(&format!("c{n}"), json!({"command":command})),
                    gives(&format!("c{n}"), &text),
                ],
                "omp" => [
                    json!({"type":"message", "message":{"role":"assistant", "content":[
                        {"type":"toolCall", "id":format!("c{n}"), "name":"bash", "arguments":{"command":command}}]}}),
                    json!({"type":"message", "message":{"role":"toolResult", "toolCallId":format!("c{n}"),
                        "content":[{"type":"text", "text":text}], "details":{}}}),
                ],
                _ => [
                    json!({"type":"response_item", "payload":{"type":"function_call", "call_id":format!("c{n}"),
                        "name":"shell_command", "arguments":json!({"command":command}).to_string()}}),
                    json!({"type":"response_item", "payload":{"type":"function_call_output",
                        "call_id":format!("c{n}"), "output":text}}),
                ],
            };
            for mut row in rows {
                if harness == "claude" {
                    row["type"] = row["message"]["role"].clone();
                }
                let line = row.to_string();
                writeln!(file, "{line}").unwrap();
                size += line.len() + 1;
            }
            n += 1;
        }
        drop(file);
        let start = Instant::now();
        let page = f.get(json!({}));
        assert_eq!(page["total"], 2 * n + usize::from(harness == "claude"));
        println!(
            "{harness}: {} MiB, {} rows, read at first in {:?}",
            size >> 20,
            page["total"],
            start.elapsed()
        );
        for (what, text, limit) in [
            ("one unusual word", "kingfisher", 64),
            ("a word that is not there", "albatross", 64),
            ("a name with signs", "notes/9000.txt", 64),
            ("letters beyond ASCII, not there", "königsfischer", 64),
            ("a word in most records, 64 hits", "garden", 64),
            ("a word in most records, 1024 hits", "garden", 1024),
            ("an unusual one with it", "garden kingfisher", 64),
            ("two frequent ones never together", "evening morning", 64),
            ("only signs", "%%", 64),
            ("many small pieces", &pieces, 64),
        ] {
            let mut best = Duration::MAX;
            let mut found = Value::Null;
            for _ in 0..5 {
                let start = Instant::now();
                found = f.get(json!({"find":text, "in":"all", "limit":limit}));
                best = best.min(start.elapsed());
            }
            println!(
                "  {what}: {best:?}, {} hits, more {}, cut {}",
                found["hits"].as_array().unwrap().len(),
                found["more"],
                found["cut"]
            );
        }
        let memory = std::fs::read_to_string("/proc/self/status").unwrap();
        let peak = memory.lines().find(|l| l.starts_with("VmHWM:"));
        println!("  {}", peak.unwrap());
    }
    // Large records with very many calls each, and one with all their results.
    let f = Fixture::new("claude");
    f.add(owner("q", "Go"));
    for r in 0..60 {
        let (mut calls, mut results) = (Vec::new(), Vec::new());
        for n in 0..1000 {
            let id = format!("c{r}.{n}");
            calls.push(json!({"type":"tool_use", "id":id, "name":"Bash", "input":{"command":format!("echo {n}"), "timeout":7000}}));
            results.push(json!({"type":"tool_result", "tool_use_id":id, "content":format!("{} {n}", "stone ".repeat(100))}));
        }
        f.add(json!({"uuid":format!("a{r}"), "parentUuid":"q", "message":{"role":"assistant", "content":calls}}));
        f.add(json!({"uuid":format!("b{r}"), "parentUuid":format!("a{r}"), "message":{"role":"user", "content":results}}));
    }
    let start = Instant::now();
    let page = f.get(json!({}));
    println!(
        "records of 1000 calls: {} MiB, {} rows, read at first in {:?}",
        f.file.metadata().unwrap().len() >> 20,
        page["total"],
        start.elapsed()
    );
    let start = Instant::now();
    let found = f.search("7000 -stone");
    println!(
        "  all is decoded: {:?}, {} hits, cut {}",
        start.elapsed(),
        found["hits"].as_array().unwrap().len(),
        found["cut"]
    );
}
