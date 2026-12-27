//! The tools that a cell of Codex's code calls. The code is looked through and never run:
//! an argument counts only where its value stands written out.
use serde_json::{Map, Value};

const CALLS_MAX: usize = 256;
const DEPTH_MAX: usize = 32;

pub(super) struct Call<'a> {
    pub tool: &'a str,
    pub input: Value,
    /// Every value is as written. Otherwise the code itself stands for the others.
    pub whole: bool,
}

pub(super) fn calls(code: &str) -> Vec<Call<'_>> {
    let mut script = Script {
        code,
        at: 0,
        known: Vec::new(),
        around: 0,
        left: code.len() * 4 + 4096,
        calls: Vec::new(),
    };
    script.run(0);
    script.calls
}

struct Script<'a> {
    code: &'a str,
    at: usize,
    /// The texts that have a name, and how many braces are around each.
    known: Vec<(&'a str, String, usize)>,
    /// How many braces are around the code here.
    around: usize,
    /// How many bytes the values may still take: names put together again and again would
    /// grow without end, and values inside values be read again and again. What is only gone
    /// through again counts too.
    left: usize,
    calls: Vec<Call<'a>>,
}

fn names(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '$')
}

impl<'a> Script<'a> {
    fn rest(&self) -> &'a str {
        &self.code[self.at..]
    }

    fn peek(&self) -> Option<char> {
        self.rest().chars().next()
    }

    fn next(&mut self) -> Option<char> {
        let c = self.peek()?;
        self.at += c.len_utf8();
        Some(c)
    }

    fn take(&mut self, what: &str) -> bool {
        let there = self.rest().starts_with(what);
        if there {
            self.at += what.len();
        }
        there
    }

    /// Up to and with the first `end`, or everything.
    fn past(&mut self, end: &str) {
        let rest = self.rest();
        self.at += rest.find(end).map_or(rest.len(), |n| n + end.len());
    }

    /// Goes over blanks and comments.
    fn blank(&mut self) {
        loop {
            let rest = self.rest();
            self.at += rest.len() - rest.trim_start().len();
            if self.take("//") {
                self.past("\n");
            } else if self.take("/*") {
                self.past("*/");
            } else {
                return;
            }
        }
    }

    fn name(&mut self) -> &'a str {
        let rest = self.rest();
        let name = &rest[..rest.find(|c| !names(c)).unwrap_or(rest.len())];
        self.at += name.len();
        name
    }

    /// Goes through code up to the brace that closes it.
    fn run(&mut self, depth: usize) {
        let mut braces = 0usize;
        // Whether a `/` here would begin a pattern and not divide.
        let mut begins = true;
        loop {
            self.blank();
            let Some(c) = self.peek() else { return };
            match c {
                '"' | '\'' => {
                    self.at += 1;
                    self.quoted(c, false);
                    begins = false;
                }
                '`' => {
                    self.at += 1;
                    self.pieces(depth);
                    begins = false;
                }
                '/' if begins => self.pattern(),
                '{' => {
                    self.at += 1;
                    self.around += 1;
                    braces += 1;
                    begins = true;
                }
                '}' => {
                    self.at += 1;
                    while self.known.pop_if(|(_, _, a)| *a >= self.around).is_some() {}
                    self.around = self.around.saturating_sub(1);
                    if braces == 0 && depth > 0 {
                        return;
                    }
                    braces = braces.saturating_sub(1);
                    begins = true;
                }
                c if names(c) => {
                    let word = self.name();
                    begins = matches!(word, "return" | "await" | "typeof" | "case" | "const");
                    match word {
                        "const" => self.constant(),
                        "tools" => self.call(),
                        _ => {}
                    }
                }
                _ => {
                    self.at += c.len_utf8();
                    begins = !matches!(c, ')' | ']');
                }
            }
        }
    }

    /// The rest of a template, with the code inside it.
    fn pieces(&mut self, depth: usize) {
        while let Some(c) = self.next() {
            match c {
                '\\' => {
                    self.next();
                }
                '`' => return,
                '$' if self.peek() == Some('{') => {
                    self.at += 1;
                    if depth == DEPTH_MAX {
                        self.at = self.code.len();
                        return;
                    }
                    self.around += 1;
                    self.run(depth + 1);
                }
                _ => {}
            }
        }
    }

    /// Goes over a pattern, which ends in its line. Otherwise the `/` divides.
    fn pattern(&mut self) {
        self.at += 1;
        if self.left == 0 {
            return;
        }
        let (mut escaped, mut class) = (false, false);
        for (n, c) in self.rest().char_indices() {
            match c {
                '\n' => {
                    self.left = self.left.saturating_sub(n);
                    return;
                }
                _ if escaped => escaped = false,
                '\\' => escaped = true,
                '[' => class = true,
                ']' => class = false,
                '/' if !class => {
                    self.at += n + 1;
                    return;
                }
                _ => {}
            }
        }
        self.left = self.left.saturating_sub(self.rest().len());
    }

    /// Keeps the text that a `const` names, and goes on at the value.
    fn constant(&mut self) {
        self.blank();
        let name = self.name();
        self.blank();
        if name.is_empty() || !self.take("=") || self.left == 0 {
            return;
        }
        let value = self.at;
        if let Some(Value::String(text)) = self.value(0) {
            self.blank();
            if self
                .peek()
                .is_none_or(|c| names(c) || matches!(c, ';' | ',' | '}'))
            {
                self.known.push((name, text, self.around));
            }
        }
        self.left = self.left.saturating_sub(self.at - value);
        self.at = value;
    }

    /// Keeps a call `tools.NAME(…)`, and goes on at its arguments.
    fn call(&mut self) {
        self.blank();
        if !self.take(".") {
            return;
        }
        self.blank();
        let tool = self.name();
        self.blank();
        if tool.is_empty() || !self.take("(") || self.calls.len() == CALLS_MAX {
            return;
        }
        let start = self.at;
        self.blank();
        let (input, whole) = match self.peek() {
            Some(')') => (Value::Object(Map::new()), true),
            _ => self.field(0),
        };
        self.calls.push(Call { tool, input, whole });
        self.at = start;
    }

    /// A value and what follows it, up to the comma or bracket after it. What is not
    /// written out is given as its code.
    fn field(&mut self, depth: usize) -> (Value, bool) {
        self.blank();
        let start = self.at;
        let mut whole = true;
        if let Some(value) = self.part(depth, &mut whole) {
            self.blank();
            if self.ends() {
                return (value, whole);
            }
        }
        self.at = start;
        self.skip();
        let code = self.code[start..self.at].trim();
        let code = code
            .strip_prefix('`')
            .and_then(|c| c.strip_suffix('`'))
            .unwrap_or(code);
        (Value::String(code.to_owned()), false)
    }

    fn ends(&self) -> bool {
        self.peek()
            .is_none_or(|c| matches!(c, ',' | ')' | ']' | '}'))
    }

    /// Goes over an expression.
    fn skip(&mut self) {
        let mut open = 0;
        loop {
            self.blank();
            let Some(c) = self.peek() else { return };
            if open == 0 && self.ends() {
                return;
            }
            self.at += c.len_utf8();
            match c {
                '"' | '\'' => {
                    self.quoted(c, false);
                }
                '`' => self.over(),
                '(' | '[' | '{' => open += 1,
                ')' | ']' | '}' => open -= 1,
                _ => {}
            }
        }
    }

    /// Goes over the rest of a template, whatever code is in it.
    fn over(&mut self) {
        while let Some(c) = self.next() {
            match c {
                '\\' => {
                    self.next();
                }
                '`' => return,
                _ => {}
            }
        }
    }

    /// A value that is wholly written out.
    fn value(&mut self, depth: usize) -> Option<Value> {
        let mut whole = true;
        self.part(depth, &mut whole).filter(|_| whole)
    }

    fn part(&mut self, depth: usize, whole: &mut bool) -> Option<Value> {
        let mut value = self.one(depth, whole)?;
        loop {
            self.blank();
            if self.rest().starts_with("++") || !self.take("+") {
                return Some(value);
            }
            let (Value::String(text), Value::String(more)) = (&mut value, self.one(depth, whole)?)
            else {
                return None;
            };
            text.push_str(&more);
        }
    }

    fn one(&mut self, depth: usize, whole: &mut bool) -> Option<Value> {
        if depth == DEPTH_MAX {
            return None;
        }
        self.blank();
        let c = self.peek()?;
        match c {
            '"' | '\'' | '`' => {
                self.at += 1;
                self.quoted(c, false).map(Value::String)
            }
            '(' => {
                self.at += 1;
                let value = self.part(depth + 1, whole)?;
                self.blank();
                self.take(")").then_some(value)
            }
            '[' => {
                self.at += 1;
                let list = self.list(depth, whole)?;
                self.blank();
                if !self.take(".join(") {
                    return Some(Value::Array(list));
                }
                let between = self.value(depth + 1)?;
                self.blank();
                let texts: Option<Vec<&str>> = list.iter().map(Value::as_str).collect();
                let (texts, between) = (texts?, between.as_str()?);
                let gaps = between.len().saturating_mul(texts.len());
                self.pay(texts.iter().fold(gaps, |n, t| n.saturating_add(t.len())))?;
                let text = texts.join(between);
                self.take(")").then_some(Value::String(text))
            }
            '{' => {
                self.at += 1;
                self.object(depth, whole).map(Value::Object)
            }
            c if c.is_ascii_digit() || c == '-' => {
                let rest = self.rest();
                let end = rest[1..]
                    .find(|c: char| !(names(c) || c == '.'))
                    .map_or(rest.len(), |n| n + 1);
                self.at += end;
                serde_json::from_str(&rest[..end].replace('_', "")).ok()
            }
            _ => match self.name() {
                "true" => Some(Value::Bool(true)),
                "false" => Some(Value::Bool(false)),
                "null" | "undefined" => Some(Value::Null),
                "String" if self.take(".raw`") => self.quoted('`', true).map(Value::String),
                name => self.named(name).map(Value::String),
            },
        }
    }

    fn named(&mut self, name: &str) -> Option<String> {
        self.pay(self.known.len())?;
        let (_, text, _) = self.known.iter().rev().find(|(n, _, _)| *n == name)?;
        let text = text.clone();
        self.pay(text.len())?;
        Some(text)
    }

    fn pay(&mut self, bytes: usize) -> Option<()> {
        self.left = self.left.checked_sub(bytes)?;
        Some(())
    }

    fn list(&mut self, depth: usize, whole: &mut bool) -> Option<Vec<Value>> {
        let mut list = Vec::new();
        loop {
            self.blank();
            if self.take("]") {
                return Some(list);
            }
            let (value, written) = self.field(depth + 1);
            *whole &= written;
            list.push(value);
            self.blank();
            if !self.take(",") && self.peek() != Some(']') {
                return None;
            }
        }
    }

    fn object(&mut self, depth: usize, whole: &mut bool) -> Option<Map<String, Value>> {
        let mut map = Map::new();
        loop {
            self.blank();
            let name = match self.peek()? {
                '}' => {
                    self.at += 1;
                    return Some(map);
                }
                c @ ('"' | '\'') => {
                    self.at += 1;
                    self.quoted(c, false)?
                }
                _ => self.name().to_owned(),
            };
            self.blank();
            let (value, written) = if name.is_empty() {
                // Something like `...rest`.
                let before = self.at;
                self.skip();
                if self.at == before {
                    return None;
                }
                (None, false)
            } else if self.take(":") {
                let (value, written) = self.field(depth + 1);
                (Some(value), written)
            } else if self.ends() {
                let known = self.named(&name);
                let written = known.is_some();
                let text = known.unwrap_or_else(|| name.clone());
                (Some(Value::String(text)), written)
            } else {
                return None;
            };
            *whole &= written;
            if let Some(value) = value {
                map.insert(name, value);
            }
            self.blank();
            if !self.take(",") && self.peek() != Some('}') {
                return None;
            }
        }
    }

    /// The rest of a text up to its closing `quote`; of a template only when all of it is
    /// known. Goes over the whole text in any case.
    fn quoted(&mut self, quote: char, raw: bool) -> Option<String> {
        let mut text = Some(String::new());
        let mut add = |known: Option<&str>| match (&mut text, known) {
            (Some(text), Some(more)) => text.push_str(more),
            (text, _) => *text = None,
        };
        loop {
            let rest = self.rest();
            let end = rest.find([quote, '\\', '$'])?;
            add(Some(&rest[..end]));
            self.at += end;
            match self.next()? {
                '\\' if raw => {
                    add(Some("\\"));
                    if self.peek() == Some('`') {
                        self.at += 1;
                        add(Some("`"));
                    }
                }
                '\\' => {
                    let c = self.escaped();
                    add(c.as_deref());
                }
                '$' if quote == '`' && self.take("{") => {
                    let inside = self.at;
                    self.blank();
                    let name = self.name();
                    self.blank();
                    if self.take("}") {
                        let known = self.named(name);
                        add(known.as_deref());
                    } else {
                        add(None);
                        self.at = inside;
                        self.brace();
                    }
                }
                '$' => add(Some("$")),
                _ => return text,
            }
        }
    }

    /// Goes over the code inside a template.
    fn brace(&mut self) {
        loop {
            self.skip();
            if self.take("}") || self.next().is_none() {
                return;
            }
        }
    }

    fn escaped(&mut self) -> Option<String> {
        let hex = |digits: &str| {
            let digits = Some(digits).filter(|d| d.bytes().all(|b| b.is_ascii_hexdigit()));
            u32::from_str_radix(digits?, 16).ok()
        };
        let c = self.next()?;
        let code = match c {
            'n' => return Some("\n".into()),
            't' => return Some("\t".into()),
            'r' => return Some("\r".into()),
            'b' => return Some("\u{8}".into()),
            'f' => return Some("\u{c}".into()),
            'v' => return Some("\u{b}".into()),
            '0' => return Some("\0".into()),
            '\n' => return Some(String::new()),
            'x' => {
                let code = hex(self.rest().get(..2)?)?;
                self.at += 2;
                code
            }
            'u' if self.take("{") => {
                let rest = self.rest();
                let digits = &rest[..rest.find('}')?];
                self.at += digits.len() + 1;
                hex(digits)?
            }
            'u' => {
                let mut code = hex(self.rest().get(..4)?)?;
                self.at += 4;
                // A character above the first 65,536 is written as two halves.
                if (0xd800..0xdc00).contains(&code)
                    && let Some(rest) = self.rest().strip_prefix("\\u")
                    && let Some(low) = rest.get(..4).and_then(hex)
                    && (0xdc00..0xe000).contains(&low)
                {
                    self.at += 6;
                    code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
                }
                code
            }
            c => return Some(c.into()),
        };
        char::from_u32(code).map(String::from)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::calls;

    fn read(code: &str) -> Vec<(String, serde_json::Value, bool)> {
        let calls = calls(code).into_iter();
        calls
            .map(|c| (c.tool.to_owned(), c.input, c.whole))
            .collect()
    }

    fn one(code: &str) -> (serde_json::Value, bool) {
        let mut all = read(code);
        assert_eq!(all.len(), 1, "{code}: {all:?}");
        let (_, input, whole) = all.remove(0);
        (input, whole)
    }

    #[test]
    fn reads_what_is_written_out() {
        for (code, input) in [
            (
                r#"const r = await tools.exec_command({cmd: "ls -l", "yield_time_ms": 1_000, tty: false,});"#,
                json!({"cmd": "ls -l", "yield_time_ms": 1000, "tty": false}),
            ),
            (
                r#"text(await tools . exec_command ( { cmd : 'it\'s \x41\u0042\u{43} \ud83d\ude00\n' } ))"#,
                json!({"cmd": "it's ABC 😀\n"}),
            ),
            (
                "const patch = `*** Begin Patch\n*** End Patch`;\ntext(await tools.apply_patch(patch));",
                json!("*** Begin Patch\n*** End Patch"),
            ),
            (
                "const cmd = 'a' + \"b\"\nconst dir = `/x/${cmd}`\ntools.exec_command({cmd, workdir: dir})",
                json!({"cmd": "ab", "workdir": "/x/ab"}),
            ),
            (
                "tools.apply_patch([\"one\", 'two'].join(\"\\n\"))",
                json!("one\ntwo"),
            ),
            (
                r"tools.exec_command({cmd: String.raw`grep '\d$' \`x`})",
                json!({"cmd": "grep '\\d$' \\`x"}),
            ),
            (
                "tools.update_plan({plan: [{step: 'a', status: 'done'}, {step: ('b')}], explanation: null})",
                json!({"plan": [{"step": "a", "status": "done"}, {"step": "b"}], "explanation": null}),
            ),
            ("tools.list_agents()", json!({})),
            ("tools.sleep({n: -1.5e2})", json!({"n": -150.0})),
        ] {
            assert_eq!(one(code), (input, true), "{code}");
        }
    }

    #[test]
    fn code_made_to_grow_or_to_be_read_again_ends_soon() {
        // It would be 80 GB.
        let list = "'a',".repeat(400_000);
        let long = format!("tools.x([{list}].join('{}'))", "b".repeat(200_000));
        assert!(!one(&long).1);
        assert!(read(&"/[ ".repeat(1_000_000)).is_empty());
        let names: String = (0..100_000).map(|n| format!("const a{n}='';")).collect();
        read(&(names.clone() + &"{}".repeat(500_000)));
        read(&format!("{names}tools.x([{}])", "b,".repeat(500_000)));
    }

    #[test]
    fn a_name_lasts_as_long_as_the_braces_around_it() {
        let code = "const a = 'x'; { const a = 'y'; `${b}`; {} tools.p({a}) } tools.p({a})";
        let inputs: Vec<_> = read(code).into_iter().map(|c| c.1).collect();
        assert_eq!(inputs, [json!({"a": "y"}), json!({"a": "x"})]);
    }

    #[test]
    fn gives_the_code_where_a_value_is_not_written_out() {
        for (code, input) in [
            (
                "files.map(f => tools.exec_command({cmd: `cat ${f.name}`, tty: true}))",
                json!({"cmd": "cat ${f.name}", "tty": true}),
            ),
            (
                "tools.exec_command({cmd: 'a' + b(1, [2]), workdir: '/x'})",
                json!({"cmd": "'a' + b(1, [2])", "workdir": "/x"}),
            ),
            (
                "tools.exec_command({...base, cmd: 'ls'})",
                json!({"cmd": "ls"}),
            ),
            ("tools.apply_patch(patch)", json!("patch")),
            // It can have changed since.
            ("let a = 'x'; tools.apply_patch(a)", json!("a")),
            ("{ const a = 'x'; } tools.apply_patch(a)", json!("a")),
            ("const a = 'x'.repeat(3); tools.apply_patch(a)", json!("a")),
        ] {
            assert_eq!(one(code), (input, false), "{code}");
        }
    }

    #[test]
    fn finds_only_calls() {
        assert!(read("text('tools.exec_command({})') // tools.a()\n/* tools.b() */").is_empty());
        assert!(read("const r = /tools.a('/; tools[name]('x'); mytools.a(); tools.b").is_empty());
        let names = |code: &str| -> Vec<String> { read(code).into_iter().map(|c| c.0).collect() };
        assert_eq!(names("x = a / b; tools.c(1) / 2; tools.d('/')"), ["c", "d"]);
        assert_eq!(
            names("text(`${await tools.a()} and ${{b: `${tools.b()}`}.b}`); tools.c(tools.d())"),
            ["a", "b", "c", "d"]
        );
    }

    #[test]
    fn ends_on_any_code() {
        let deep = format!("tools.a({}", "[{a:(".repeat(20_000));
        let wide = format!("tools.a({})", "`${".repeat(20_000));
        let grown: String = (1..60)
            .map(|n| format!("const a{n} = a{} + a{};", n - 1, n - 1))
            .collect();
        let grown = format!("const a0 = 'xxxxxxxxxx';{grown}tools.a(a59)");
        for code in [
            &*deep,
            &*wide,
            &*grown,
            "tools.a({",
            "tools.a('",
            "tools.a(\\",
            "'\\u12",
        ] {
            calls(code);
        }
        let text = "é😀{}[]()`$'\"\\/+,.:;tools.a constx= \n";
        for start in 0..text.len() {
            for end in start..text.len() {
                if let Some(code) = text.get(start..end) {
                    calls(&format!("tools.a({code}{code}"));
                }
            }
        }
        assert_eq!(calls(&"tools.a();".repeat(300)).len(), 256);
    }
}
