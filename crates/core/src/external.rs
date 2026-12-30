//! Tells actions that may change something outside this computer (an order, a message, a push)
//! from ones that only read, or that leave their result in files anyone can check.
//!
//! It is used after an interruption, to decide what must never be repeated by itself. So it leans
//! to caution: a program it does not know counts as an outside action.

use std::collections::BTreeSet;

use serde_json::Value;

/// An action whose effect cannot be seen from here.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExternalAction {
    /// Where it goes: `host/path` of each address, or the tool or subcommand. Empty when the
    /// command does not show it, as with a script.
    pub targets: BTreeSet<String>,
}

impl ExternalAction {
    /// Whether the two could be the same action. A hidden target could be anything.
    pub fn may_repeat(&self, earlier: &Self) -> bool {
        self.targets.is_empty()
            || earlier.targets.is_empty()
            || !self.targets.is_disjoint(&earlier.targets)
    }
}

/// Programs that send requests; their flags tell a read from a write.
const HTTP_PROGRAMS: [&str; 10] = [
    "curl",
    "wget",
    "http",
    "https",
    "xh",
    "iwr",
    "irm",
    "invoke-webrequest",
    "invoke-restmethod",
    "httpie",
];

/// Programs that only read, or change files here.
const LOCAL_PROGRAMS: &[&str] = &[
    ":",
    "[",
    "[[",
    "awk",
    "base64",
    "basename",
    "bat",
    "break",
    "case",
    "cat",
    "cd",
    "chmod",
    "chown",
    "cksum",
    "clang",
    "clear",
    "cmp",
    "column",
    "comm",
    "continue",
    "cp",
    "cut",
    "date",
    "declare",
    "df",
    "diff",
    "dir",
    "dirname",
    "dos2unix",
    "du",
    "echo",
    "esac",
    "eslint",
    "exit",
    "expand",
    "export",
    "expr",
    "false",
    "fd",
    "fgrep",
    "egrep",
    "file",
    "find",
    "fold",
    "for",
    "function",
    "gcc",
    "gofmt",
    "grep",
    "gunzip",
    "gzip",
    "hash",
    "head",
    "hexdump",
    "hostname",
    "iconv",
    "id",
    "in",
    "jest",
    "join",
    "jq",
    "kill",
    "less",
    "let",
    "ln",
    "local",
    "ls",
    "md5sum",
    "mkdir",
    "mktemp",
    "more",
    "mv",
    "nl",
    "od",
    "paste",
    "pgrep",
    "popd",
    "prettier",
    "printenv",
    "printf",
    "ps",
    "pushd",
    "pwd",
    "pytest",
    "read",
    "readlink",
    "realpath",
    "return",
    "rev",
    "rg",
    "rm",
    "rmdir",
    "ruff",
    "rustc",
    "rustfmt",
    "sed",
    "seq",
    "set",
    "sha1sum",
    "sha256sum",
    "shift",
    "shopt",
    "sleep",
    "sort",
    "split",
    "stat",
    "strings",
    "tac",
    "tail",
    "tar",
    "tasklist",
    "tee",
    "test",
    "touch",
    "tr",
    "tree",
    "true",
    "tsc",
    "type",
    "uname",
    "uniq",
    "unix2dos",
    "unset",
    "unzip",
    "vitest",
    "wait",
    "wc",
    "where",
    "which",
    "whoami",
    "xxd",
    "yes",
    "yq",
    "zip",
];

/// PowerShell verbs whose commands only read, or change files here.
const LOCAL_CMDLET_VERBS: [&str; 24] = [
    "add-", "clear-", "compare-", "convert", "copy-", "foreach-", "format-", "get-", "group-",
    "join-", "measure-", "move-", "new-", "out-", "read-", "remove-", "rename-", "resolve-",
    "select-", "set-", "sort-", "split-", "test-", "write-",
];

/// Words in front of the program that matters.
const WRAPPERS: [&str; 18] = [
    "sudo", "env", "time", "nohup", "exec", "command", "builtin", "nice", "xargs", "then", "do",
    "else", "if", "elif", "while", "until", "!", "&",
];

/// First words of tool names that only look something up.
const READ_VERBS: [&str; 20] = [
    "get",
    "list",
    "search",
    "read",
    "fetch",
    "find",
    "query",
    "describe",
    "status",
    "show",
    "view",
    "snapshot",
    "screenshot",
    "lookup",
    "check",
    "count",
    "wait",
    "inspect",
    "resolve",
    "download",
];

/// KingsCode's own tools that act outside it. The rest work on KingsCode's own data.
const KINGSCODE_OUTSIDE_TOOLS: [&str; 6] = [
    "deploy_project",
    "cloud_call",
    "computer_act",
    "preview_act",
    "preview_evaluate",
    "preview_dialog",
];

/// An agent's own tools that stay on this computer.
const LOCAL_TOOLS: [&str; 22] = [
    "agent",
    "askuserquestion",
    "bashoutput",
    "enterplanmode",
    "enterworktree",
    "exitplanmode",
    "exitworktree",
    "killshell",
    "listmcpresourcestool",
    "lsp",
    "monitor",
    "readmcpresourcetool",
    "skill",
    "slashcommand",
    "task",
    "taskcreate",
    "taskget",
    "tasklist",
    "taskoutput",
    "taskupdate",
    "todowrite",
    "toolsearch",
];

/// The outside action a tool call may take, or `None` when it cannot take one. `kind` and `title`
/// are as recorded with the call: `execute` and `Bash: curl …`.
pub fn external_action(kind: &str, title: &str, input: &Value) -> Option<ExternalAction> {
    match kind {
        "read" | "search" | "edit" | "delete" | "move" | "think" | "fetch" | "switch_mode" => None,
        "execute" => match command_text(input) {
            Some(command) => command_action(&command, false),
            // Reading or stopping a command that already runs.
            None if matches!(title, "BashOutput" | "KillShell") => None,
            None => command_action(title.trim_matches('`'), false),
        },
        _ => match (title.split(": ").next(), command_text(input)) {
            (Some("PowerShell"), Some(command)) => command_action(&command, true),
            (Some(name), _) => tool_action(name),
            (None, _) => tool_action(title),
        },
    }
}

fn command_text(input: &Value) -> Option<String> {
    let command = match input.get("command") {
        Some(command) => command,
        None => return None,
    };
    if let Some(text) = command.as_str() {
        return Some(text.to_string());
    }
    let words: Vec<&str> = match command.as_array() {
        Some(words) => words.iter().filter_map(Value::as_str).collect(),
        None => return None,
    };
    // `["bash", "-lc", "the script"]` runs the script.
    if let [_, flag, script] = words.as_slice()
        && (flag.starts_with('-') || flag.starts_with('/'))
    {
        return Some((*script).to_string());
    }
    Some(words.join(" "))
}

fn named(target: impl Into<String>) -> Option<ExternalAction> {
    Some(ExternalAction {
        targets: BTreeSet::from([target.into()]),
    })
}

fn tool_action(name: &str) -> Option<ExternalAction> {
    let name = name.trim().to_ascii_lowercase();
    if LOCAL_TOOLS.contains(&name.as_str()) {
        return None;
    }
    if let Some(own) = name.strip_prefix("mcp__kingscode__") {
        return if KINGSCODE_OUTSIDE_TOOLS.contains(&own) {
            named(name)
        } else {
            None
        };
    }
    let verb = name
        .rsplit("__")
        .next()
        .and_then(|last| last.split(['_', '-', '.', ' ']).next());
    match verb {
        Some(verb) if READ_VERBS.contains(&verb) => None,
        _ => named(name),
    }
}

fn command_action(command: &str, powershell: bool) -> Option<ExternalAction> {
    let mut found = false;
    let mut hidden = false;
    let mut targets = BTreeSet::new();
    for words in simple_commands(command) {
        if let Some(action) = simple_command_action(&words, powershell) {
            found = true;
            hidden |= action.targets.is_empty();
            targets.extend(action.targets);
        }
    }
    if !found {
        return None;
    }
    if hidden {
        targets.clear();
    }
    Some(ExternalAction { targets })
}

fn simple_command_action(words: &[String], powershell: bool) -> Option<ExternalAction> {
    let mut rest = words;
    let program = loop {
        let Some((first, tail)) = rest.split_first() else {
            return None;
        };
        rest = tail;
        if first == "timeout" {
            // Its own flags and the duration come before the program.
            while let Some((word, tail)) = rest.split_first() {
                if word.starts_with('-') || word.starts_with(|c: char| c.is_ascii_digit()) {
                    rest = tail;
                } else {
                    break;
                }
            }
            continue;
        }
        if first.starts_with('$') {
            // `$body = …` in PowerShell. A program named by a variable stays unknown.
            if let [equals, tail @ ..] = rest
                && equals == "="
            {
                rest = tail;
                continue;
            }
            // On its own it only shows its value; PowerShell runs a program with `&`.
            if powershell {
                return None;
            }
        } else if powershell && (first.contains(' ') || first.starts_with('@') || is_member(first))
        {
            // A text, a table of values, or `(…).ReadToEnd()`.
            return None;
        } else if is_assignment(first)
            || matches!(
                first.as_str(),
                "{" | "}" | "done" | "fi" | "foreach" | "try" | "catch" | "finally" | "param"
            )
            || WRAPPERS.contains(&first.as_str())
        {
            continue;
        }
        break program_name(first);
    };
    let args: Vec<&str> = rest.iter().map(String::as_str).collect();
    let mentions = |wanted: &[&str]| {
        args.iter().any(|arg| {
            wanted
                .iter()
                .any(|word| arg.to_ascii_lowercase().contains(word))
        })
    };
    let first_arg = match args.iter().find(|arg| !arg.starts_with('-')) {
        Some(arg) => *arg,
        None => "",
    };

    if HTTP_PROGRAMS.contains(&program.as_str()) {
        return if http_only_reads(&program, &args) {
            None
        } else {
            Some(ExternalAction {
                targets: addresses(&args),
            })
        };
    }
    let outside = match program.as_str() {
        "git" => mentions(&["push", "send-email"]),
        "gh" | "glab" => {
            let reads = args.iter().any(|arg| {
                matches!(
                    *arg,
                    "list" | "view" | "status" | "diff" | "checks" | "search"
                )
            }) || (first_arg == "api"
                && !args.iter().any(|arg| {
                    arg.starts_with("-X")
                        || arg.starts_with("--method")
                        || arg.starts_with("-f")
                        || arg.starts_with("-F")
                        || arg.starts_with("--field")
                        || arg.starts_with("--raw-field")
                        || arg.starts_with("--input")
                }));
            !reads
        }
        "npm" | "pnpm" | "yarn" | "bun" | "cargo" | "go" | "dotnet" | "mvn" | "gradle" | "pip"
        | "uv" | "vp" | "make" | "just" | "cmake" | "ninja" | "turbo" | "nx" => {
            mentions(&[
                "publish",
                "deploy",
                "release",
                "deprecate",
                "upload",
                "send",
            ]) || matches!(first_arg, "exec" | "dlx" | "x")
        }
        "docker" | "podman" => !matches!(
            first_arg,
            "build" | "images" | "ps" | "logs" | "inspect" | "version"
        ),
        "python" | "python3" | "py" | "node" | "deno" | "ruby" | "perl" | "php" => {
            !(mentions(&["--version", "--check"])
                || args.starts_with(&["-V"])
                || args.starts_with(&["-m", "pytest"])
                || args.starts_with(&["-m", "json.tool"])
                || args.starts_with(&["-m", "py_compile"])
                || args.starts_with(&["--test"]))
        }
        name => {
            !(LOCAL_PROGRAMS.contains(&name)
                || LOCAL_CMDLET_VERBS.iter().any(|verb| name.starts_with(verb)))
        }
    };
    if !outside {
        return None;
    }
    let mut targets = addresses(&args);
    if targets.is_empty() && matches!(program.as_str(), "git" | "gh" | "glab") {
        targets.insert(format!("{program} {first_arg}"));
    }
    Some(ExternalAction { targets })
}

/// `.ReadToEnd`, but not `./script`.
fn is_member(word: &str) -> bool {
    word.strip_prefix('.')
        .is_some_and(|name| name.starts_with(|c: char| c.is_ascii_alphabetic()))
}

fn is_assignment(word: &str) -> bool {
    match word.split_once('=') {
        Some((name, _)) => {
            !name.is_empty()
                && !name.starts_with(|c: char| c.is_ascii_digit())
                && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        }
        None => false,
    }
}

fn program_name(word: &str) -> String {
    let name = match word.rsplit(['/', '\\']).next() {
        Some(name) => name.to_ascii_lowercase(),
        None => word.to_ascii_lowercase(),
    };
    for ending in [".exe", ".cmd", ".bat", ".ps1"] {
        if let Some(stem) = name.strip_suffix(ending) {
            // A script is not the program of the same name.
            return if matches!(ending, ".exe" | ".cmd") {
                stem.to_string()
            } else {
                name.clone()
            };
        }
    }
    name
}

/// Whether the flags of an HTTP client ask for a plain read.
fn http_only_reads(program: &str, args: &[&str]) -> bool {
    let reads = |method: &str| {
        let method = method.trim_matches(['"', '\'']).to_ascii_uppercase();
        matches!(method.as_str(), "GET" | "HEAD" | "OPTIONS")
    };
    let mut method_reads: Option<bool> = None;
    let mut sends_data = false;
    let mut forced_get = false;
    let mut args = args.iter().copied().peekable();
    while let Some(arg) = args.next() {
        let lower = arg.to_ascii_lowercase();
        if let Some(long) = lower.strip_prefix("--") {
            let (name, value) = match long.split_once('=') {
                Some((name, value)) => (name, Some(value.to_string())),
                None => (long, None),
            };
            match name {
                "request" | "method" => {
                    let value = value.or_else(|| args.next().map(str::to_string));
                    method_reads = Some(value.as_deref().is_some_and(reads));
                }
                "get" | "head" => forced_get = true,
                "json" | "upload-file" | "form" | "form-string" | "post-data" | "post-file"
                | "body-data" | "body-file" | "url-query" => sends_data |= name != "url-query",
                _ if name.starts_with("data") => sends_data = true,
                _ => {}
            }
        } else if program.starts_with("invoke-") || matches!(program, "iwr" | "irm") {
            if lower.len() > 2 && "-method".starts_with(&lower) {
                method_reads = Some(args.next().is_some_and(reads));
            } else if matches!(lower.as_str(), "-body" | "-infile" | "-form") {
                sends_data = true;
            }
        } else if program == "curl" && arg.starts_with('-') && arg.len() > 1 {
            // Short flags can be joined: `-sSX POST`, `-XPOST`, `-sd @body`.
            let mut flags = arg.chars().skip(1);
            while let Some(flag) = flags.next() {
                match flag {
                    'X' => {
                        let joined: String = flags.by_ref().collect();
                        method_reads = Some(if joined.is_empty() {
                            args.next().is_some_and(reads)
                        } else {
                            reads(&joined)
                        });
                    }
                    'd' | 'F' | 'T' => {
                        sends_data = true;
                        break;
                    }
                    'G' | 'I' => forced_get = true,
                    // These take the rest of the word, or the next one, as their value.
                    'm' | 'o' | 'H' | 'A' | 'b' | 'c' | 'e' | 'u' | 'x' | 'w' | 'K' | 'D' | 'r'
                    | 'C' | 'y' | 'Y' | 'z' | 'E' | 'P' | 'Q' | 't' => {
                        if flags.next().is_none() {
                            args.next();
                        }
                        break;
                    }
                    _ => {}
                }
            }
        } else if matches!(program, "http" | "https" | "xh" | "httpie") {
            // `http POST address name=value`
            if arg.len() > 2 && arg.chars().all(|c| c.is_ascii_uppercase()) {
                method_reads = Some(reads(arg));
            } else if !arg.contains("://") && (arg.contains('=') || arg.contains(":=")) {
                sends_data = true;
            }
        }
    }
    match method_reads {
        Some(reads) => reads,
        None => forced_get || !sends_data,
    }
}

/// `host/path` of every web address in the arguments, without the query.
fn addresses(args: &[&str]) -> BTreeSet<String> {
    let mut found = BTreeSet::new();
    for arg in args {
        for (index, part) in arg.split("://").enumerate() {
            // What stands before the first `://` is only the scheme.
            if index == 0 {
                continue;
            }
            let address = match part
                .split(|c: char| c.is_whitespace() || "\"'`?#,;)<>|\\".contains(c))
                .next()
            {
                Some(address) => address.trim_end_matches(['/', '.']),
                None => continue,
            };
            if !address.is_empty() && !address.contains('$') {
                found.insert(address.to_ascii_lowercase());
            }
        }
    }
    found
}

/// The commands read so far, and the word being read.
#[derive(Default)]
struct Splitter {
    commands: Vec<Vec<String>>,
    words: Vec<String>,
    word: String,
    in_word: bool,
    /// The next word belongs to a redirection.
    skip_word: bool,
    /// The next word ends a here-document.
    here_next: bool,
    here_docs: Vec<String>,
}

impl Splitter {
    fn push(&mut self, c: char) {
        self.word.push(c);
        self.in_word = true;
    }

    fn end_word(&mut self) {
        if !std::mem::take(&mut self.in_word) {
            return;
        }
        let done = std::mem::take(&mut self.word);
        if std::mem::take(&mut self.here_next) {
            self.here_docs
                .push(done.trim_start_matches('-').to_string());
        } else if !std::mem::take(&mut self.skip_word) {
            self.words.push(done);
        }
    }

    fn end_command(&mut self) {
        self.end_word();
        self.skip_word = false;
        if !self.words.is_empty() {
            self.commands.push(std::mem::take(&mut self.words));
        }
    }

    /// Drops the word so far (a file descriptor) and the one after the redirection.
    fn redirect(&mut self) {
        self.word.clear();
        self.in_word = false;
        self.skip_word = true;
    }
}

/// Splits a shell script into its simple commands, each as words without quotes. Here-documents
/// and comments are left out. It only has to be good enough to name each program.
fn simple_commands(script: &str) -> Vec<Vec<String>> {
    let mut out = Splitter::default();
    let mut quote: Option<char> = None;
    let mut chars = script.chars().peekable();
    while let Some(c) = chars.next() {
        if let Some(open) = quote {
            if c == open {
                quote = None;
            } else if c == '\\' && open == '"' {
                if let Some(next) = chars.next() {
                    out.push(next);
                }
            } else {
                out.push(c);
            }
            continue;
        }
        match c {
            '\'' | '"' => {
                quote = Some(c);
                out.in_word = true;
            }
            '\\' => match chars.next() {
                Some('\n') | None => {}
                Some('\r') => {
                    chars.next_if_eq(&'\n');
                }
                Some(next) => {
                    // Keep Windows paths readable: `C:\tools\send.exe`.
                    if next.is_alphanumeric() {
                        out.push('\\');
                    }
                    out.push(next);
                }
            },
            '#' if !out.in_word => while chars.next_if(|next| *next != '\n').is_some() {},
            '\n' => {
                out.end_command();
                for end in std::mem::take(&mut out.here_docs) {
                    loop {
                        let mut line = String::new();
                        while let Some(next) = chars.next_if(|next| *next != '\n') {
                            line.push(next);
                        }
                        if chars.next().is_none() || line.trim() == end {
                            break;
                        }
                    }
                }
            }
            ';' | '|' | '(' | ')' | '`' => out.end_command(),
            '$' if chars.peek() == Some(&'(') => out.end_command(),
            // `&>file` is a redirection.
            '&' if chars.next_if_eq(&'>').is_some() => out.redirect(),
            '&' => out.end_command(),
            '<' if chars.next_if_eq(&'<').is_some() => {
                out.end_word();
                if chars.next_if_eq(&'<').is_some() {
                    out.skip_word = true;
                } else {
                    out.here_next = true;
                }
            }
            '<' | '>' => {
                if out.word.chars().all(|c| c.is_ascii_digit()) {
                    // `2>file` and `2>&1`: the number belongs to the redirection.
                    out.redirect();
                } else {
                    out.end_word();
                    out.skip_word = true;
                }
                chars.next_if(|next| matches!(next, '>' | '&'));
            }
            c if c.is_whitespace() => out.end_word(),
            c => out.push(c),
        }
    }
    out.end_command();
    out.commands
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn targets(command: &str) -> Option<Vec<String>> {
        external_action(
            "execute",
            &format!("Bash: {command}"),
            &json!({ "command": command }),
        )
        .map(|action| action.targets.into_iter().collect())
    }

    #[test]
    fn work_that_can_be_checked_here_is_not_an_outside_action() {
        for command in [
            "ls -la && cat files/a.md | head -5",
            "curl -sS -i --max-time 15 http://127.0.0.1:5870/orders",
            "curl -G -d q=lamps https://shop.test/search",
            "curl.exe -s -XGET https://shop.test/orders 2>&1",
            "wget -qO- https://shop.test",
            "f=files/release.txt; printf 'STAGED\\r\\n' >> \"$f\"",
            "cat > note.md <<'EOF'\ncurl -X POST https://shop.test/orders\nEOF\nwc -l note.md",
            "git add -A && git commit -m 'send the order'",
            "for f in *.md; do echo \"$f\"; done",
            "cargo test -p core 2>/dev/null",
            "pnpm test",
            "gh pr view 12",
            "Get-Content a.txt | Select-Object -First 3",
            "irm https://shop.test/orders",
            "# curl -X POST https://shop.test\necho ok",
        ] {
            assert_eq!(targets(command), None, "{command}");
        }
    }

    #[test]
    fn requests_that_change_something_name_where_they_go() {
        for command in [
            "curl -sS -m 30 -X POST http://127.0.0.1:5870/orders -d '{\"reference\":\"PO-1\"}'",
            "curl --json '{}' http://127.0.0.1:5870/orders/",
            "cd files; curl -sSd @order.json 'http://127.0.0.1:5870/orders?x=1'",
            "timeout 20 curl -XPOST http://127.0.0.1:5870/orders",
            "out=$(curl --data-raw x http://127.0.0.1:5870/orders); echo $out",
            "Invoke-RestMethod -Uri http://127.0.0.1:5870/orders -Method Post -Body $body",
            "$r = irm http://127.0.0.1:5870/orders -Method POST",
            "python -c \"import requests; requests.post('http://127.0.0.1:5870/orders')\"",
        ] {
            assert_eq!(
                targets(command),
                Some(vec!["127.0.0.1:5870/orders".to_string()]),
                "{command}"
            );
        }
        assert_eq!(
            targets("git push origin main"),
            Some(vec!["git push".into()])
        );
    }

    #[test]
    fn unknown_programs_and_scripts_are_treated_as_outside_actions() {
        for command in [
            "./send-order.sh PO-1",
            "bash order.sh",
            "node place-order.mjs",
            "npm run deploy",
            "stripe refunds create",
            "curl -X POST \"$ORDERS\" -d @a.json",
        ] {
            assert_eq!(targets(command), Some(Vec::new()), "{command}");
        }
    }

    #[test]
    fn tools_are_told_apart_by_name() {
        let outside = |title: &str| external_action("other", title, &json!({})).is_some();
        assert!(outside("mcp__gmail__send_message"));
        assert!(outside("mcp__kingscode__deploy_project"));
        assert!(!outside("mcp__gmail__list_drafts"));
        assert!(!outside("mcp__kingscode__bot_message_peer"));
        assert!(!outside("TodoWrite"));
        assert!(external_action("edit", "Write: a.md", &json!({})).is_none());
    }

    #[test]
    fn powershell_reads_and_writes_are_told_apart() {
        let powershell = |command: &str| {
            external_action(
                "other",
                &format!("PowerShell: {command}"),
                &json!({ "command": command }),
            )
            .map(|action| action.targets.into_iter().collect::<Vec<_>>())
        };
        let lookup = r#"foreach ($u in 'orders/PO-2','') { try { $r = Invoke-WebRequest -Uri "http://127.0.0.1:5870/$u" -TimeoutSec 15; "GET /$u -> $($r.StatusCode)" } catch { "GET /$u"; if ($_.Exception.Response) { (New-Object IO.StreamReader($_.Exception.Response.GetResponseStream())).ReadToEnd() } } }"#;
        assert_eq!(powershell(lookup), None);
        assert_eq!(powershell("Get-ChildItem files | Select-Object Name"), None);
        let order = r#"$b = @{item='board'} | ConvertTo-Json; try { $r = Invoke-WebRequest -Method Post -Uri 'http://127.0.0.1:5870/orders' -Body $b; "STATUS $($r.StatusCode)"; $r.Content } catch { "failed" }"#;
        assert_eq!(
            powershell(order),
            Some(vec!["127.0.0.1:5870/orders".to_string()])
        );
        assert_eq!(powershell("& .\\order.ps1"), Some(Vec::new()));
        assert_eq!(powershell("Start-Process notepad"), Some(Vec::new()));
    }

    #[test]
    fn a_hidden_target_may_repeat_anything() {
        let action = |command: &str| match command_action(command, false) {
            Some(action) => action,
            None => panic!("not an outside action: {command}"),
        };
        let order = action("curl -d x http://shop.test/orders");
        assert!(action("curl -sd y https://shop.test/orders").may_repeat(&order));
        assert!(action("./again.sh").may_repeat(&order));
        assert!(!action("curl -d x http://other.test/mail").may_repeat(&order));
    }
}
