//! Read installer-generated service definitions, retaining byte offsets so repair never
//! serializes the user's arguments, environment, comments or unrelated settings.
use std::ops::Range;
use std::path::{Path, PathBuf};

use super::{escape_systemd_arg, escape_xml};

pub(super) fn stable_executable(exe: &Path) -> PathBuf {
    let original = exe.to_path_buf();
    if !exe.is_absolute() || !exe.ends_with("bin/kingscode") {
        return original;
    }
    let Some(versions) = exe.ancestors().nth(3) else {
        return original;
    };
    let Some(install) = versions.parent() else {
        return original;
    };
    let current = install.join("current");
    if !versions.ends_with("versions") || !current.is_symlink() {
        return original;
    }
    // An upgrade may have switched current to a different sibling already.
    if let (Ok(target), Ok(root)) = (current.canonicalize(), versions.canonicalize())
        && target.is_dir()
        && target.parent() == Some(root.as_path())
    {
        return current.join("bin/kingscode");
    }
    original
}

pub(super) struct Definition {
    pub executable: PathBuf,
    pub args: Vec<String>,
    pub env_data_dir: Option<String>,
    executable_span: Range<usize>,
    timeout_insert: Option<usize>,
    plist: bool,
}

impl Definition {
    pub fn parse(text: &str) -> Option<Self> {
        #[cfg(target_os = "linux")]
        {
            systemd(text)
        }
        #[cfg(target_os = "macos")]
        {
            launchd(text)
        }
    }

    pub fn repaired(&self, text: &str) -> String {
        let mut result = text.to_owned();
        let stable = stable_executable(&self.executable);
        if self.executable != stable {
            let path = stable.to_string_lossy();
            let encoded = if self.plist {
                escape_xml(&path)
            } else {
                escape_systemd_arg(&path)
            };
            result.replace_range(self.executable_span.clone(), &encoded);
        }
        if let Some(at) = self.timeout_insert {
            // Both insertions precede the executable, so its replacement cannot shift them.
            let timeout = if self.plist {
                "<key>ExitTimeOut</key>\n  <integer>30</integer>\n  "
            } else {
                "TimeoutStopSec=30\n"
            };
            result.insert_str(at, timeout);
        }
        result
    }
}

/// Decode the quoting and escapes emitted by escape_systemd_arg. Keep the raw token
/// boundaries even when the decoded path contains spaces or quotes.
#[cfg(any(target_os = "linux", test))]
fn words(line: &str) -> Option<Vec<(String, Range<usize>)>> {
    let mut result = Vec::new();
    let mut chars = line.char_indices().peekable();
    while let Some(&(start, ch)) = chars.peek() {
        if ch.is_whitespace() {
            chars.next();
            continue;
        }
        let mut word = String::new();
        let mut quote = None;
        let mut end = line.len();
        while let Some((i, ch)) = chars.next() {
            match ch {
                c if c.is_whitespace() && quote.is_none() => {
                    end = i;
                    break;
                }
                c if Some(c) == quote => quote = None,
                '"' | '\'' if quote.is_none() => quote = Some(ch),
                '\\' => {
                    let Some((_, escaped)) = chars.next() else {
                        return None;
                    };
                    word.push(match escaped {
                        'n' => '\n',
                        'r' => '\r',
                        't' => '\t',
                        's' => ' ',
                        '\\' | '"' | '\'' | ' ' => escaped,
                        _ => return None,
                    });
                }
                '%' | '$' if chars.next_if(|(_, next)| *next == ch).is_some() => word.push(ch),
                _ => word.push(ch),
            }
        }
        if quote.is_some() {
            return None;
        }
        result.push((word, start..end));
    }
    Some(result)
}

#[cfg(any(target_os = "linux", test))]
fn systemd(text: &str) -> Option<Definition> {
    let mut service = false;
    let mut command = None;
    let mut has_timeout = false;
    let mut env_data_dir = None;
    let mut offset = 0;
    let mut continued = String::new();
    let mut start = 0;
    for raw in text.split_inclusive('\n') {
        if continued.is_empty() {
            start = offset;
        }
        offset += raw.len();
        let line = raw.trim_end();
        if line.trim_start().starts_with(['#', ';']) {
            if !continued.is_empty() {
                continued.push_str(&" ".repeat(raw.len()));
            }
            continue;
        }
        if let Some(prefix) = line.strip_suffix('\\') {
            continued.push_str(prefix);
            continued.push_str(&" ".repeat(raw.len() - prefix.len()));
            continue;
        }
        continued.push_str(line);
        let joined = std::mem::take(&mut continued);
        let line = joined.trim_start();
        if line.starts_with('[') {
            service = line == "[Service]";
            continue;
        }
        if !service {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        match key.trim_end() {
            "TimeoutStopSec" | "TimeoutSec" => has_timeout = true,
            "Environment" => {
                if let Some(assignments) = words(value) {
                    for (assignment, _) in assignments {
                        if let Some(dir) = assignment.strip_prefix("KINGSCODE_DATA_DIR=") {
                            env_data_dir = Some(dir.to_string());
                        }
                    }
                }
            }
            "ExecStart" if value.trim().is_empty() => command = None,
            "ExecStart" => {
                let base = start + joined.len() - value.len();
                let Some(words) = words(value) else {
                    return None;
                };
                let mut tokens = words.into_iter();
                let Some((exe, span)) = tokens.next() else {
                    return None;
                };
                if command.is_some() {
                    return None;
                }
                command = Some(Definition {
                    executable: PathBuf::from(exe),
                    executable_span: base + span.start..base + span.end,
                    args: tokens.map(|(word, _)| word).collect(),
                    env_data_dir: None,
                    timeout_insert: Some(start),
                    plist: false,
                });
            }
            _ => {}
        }
    }
    let Some(mut definition) = command else {
        return None;
    };
    if has_timeout {
        definition.timeout_insert = None;
    }
    definition.env_data_dir = env_data_dir;
    Some(definition)
}

#[cfg(any(target_os = "macos", test))]
fn xml_string(value: &str) -> String {
    value
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

#[cfg(any(target_os = "macos", test))]
fn launchd(text: &str) -> Option<Definition> {
    // Ignore commented-out keys without shifting the byte offsets used for edits.
    let mut xml = text.to_owned();
    while let Some(start) = xml.find("<!--") {
        let Some(len) = xml.get(start..).and_then(|s| s.find("-->")) else {
            return None;
        };
        let end = start + len + 3;
        xml.replace_range(start..end, &" ".repeat(end - start));
    }
    let Some(key) = xml.find("<key>ProgramArguments</key>") else {
        return None;
    };
    let Some(array) = xml
        .get(key..)
        .and_then(|s| s.strip_prefix("<key>ProgramArguments</key>"))
        .and_then(|s| s.trim_start().strip_prefix("<array>"))
    else {
        return None;
    };
    let base = xml.len() - array.len();
    let Some((mut rest, _)) = array.split_once("</array>") else {
        return None;
    };
    let mut offset = base;
    let mut strings = Vec::new();
    while !rest.trim().is_empty() {
        let Some(value) = rest.trim_start().strip_prefix("<string>") else {
            return None;
        };
        let start = offset + rest.len() - value.len();
        let Some((raw, tail)) = value.split_once("</string>") else {
            return None;
        };
        strings.push((xml_string(raw), start..start + raw.len()));
        offset += rest.len() - tail.len();
        rest = tail;
    }
    let mut tokens = strings.into_iter();
    let Some((exe, span)) = tokens.next() else {
        return None;
    };
    // With an explicit Program, the first argument is only argv[0].
    let (exe, span, insert) = if let Some((before, after)) = xml.split_once("<key>Program</key>") {
        let Some(value) = after.trim_start().strip_prefix("<string>") else {
            return None;
        };
        let Some((raw, _)) = value.split_once("</string>") else {
            return None;
        };
        let start = xml.len() - value.len();
        (xml_string(raw), start..start + raw.len(), before.len())
    } else {
        (exe, span, key)
    };
    let env_data_dir = xml
        .split_once("<key>KINGSCODE_DATA_DIR</key>")
        .and_then(|(_, tail)| tail.trim_start().strip_prefix("<string>"))
        .and_then(|s| s.split_once("</string>"))
        .map(|(raw, _)| xml_string(raw));
    Some(Definition {
        executable: PathBuf::from(exe),
        executable_span: span,
        args: tokens.map(|(word, _)| word).collect(),
        env_data_dir,
        timeout_insert: (!xml.contains("<key>ExitTimeOut</key>")).then_some(insert),
        plist: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::symlink;

    #[test]
    fn repair_preserves_custom_arguments_and_targets_only_sibling_releases() {
        let Ok(dir) = tempfile::tempdir() else {
            panic!("tempdir")
        };
        let root = dir.path().join("A & B's \"custom\" $dir 50%");
        let old = root.join("versions/old/bin/kingscode");
        let stable = root.join("current/bin/kingscode");
        for v in ["old", "new"] {
            let bin = root.join("versions").join(v).join("bin");
            assert!(fs::create_dir_all(&bin).is_ok());
            assert!(fs::write(bin.join("kingscode"), "").is_ok());
        }
        assert_eq!(stable_executable(&old), old);
        let current = root.join("current");
        assert!(symlink(dir.path(), &current).is_ok());
        assert_eq!(stable_executable(&old), old);
        assert!(fs::remove_file(&current).is_ok());
        assert!(symlink("versions/new", &current).is_ok());
        assert_eq!(stable_executable(&old), stable);
        assert_eq!(stable_executable(&stable), stable);
        let dev = root.join("target/debug/kingscode");
        assert_eq!(stable_executable(&dev), dev);

        let args = vec![
            "serve".to_string(),
            "--data-dir".to_string(),
            "/a & b".to_string(),
            "--label".to_string(),
            "Joe's \"Mac\" $1 50%".to_string(),
        ];
        let unit = super::super::render_systemd_unit(&old, &args, Some("/custom path"))
            .replace("ExecStart=", "# user comment\n  ExecStart =  ")
            .replace("TimeoutStopSec=30\n", "");
        let Some(parsed) = systemd(&unit) else {
            panic!("invalid unit")
        };
        assert_eq!(parsed.args, args);
        let fixed = parsed.repaired(&unit);
        assert_eq!(
            fixed,
            unit.replace("  ExecStart", "TimeoutStopSec=30\n  ExecStart")
                .replace(
                    &escape_systemd_arg(&old.to_string_lossy()),
                    &escape_systemd_arg(&stable.to_string_lossy())
                )
        );
        let custom = fixed.replace("TimeoutStopSec=30", "TimeoutStopSec = 45s");
        assert_eq!(systemd(&custom).map(|d| d.repaired(&custom)), Some(custom));

        let plist = super::super::render_launchd_plist(&old, &args, &root, Some("/custom path"))
            .replace(
                "  <key>ExitTimeOut</key>\n  <integer>30</integer>\n",
                "<!-- user edit -->\n",
            );
        let Some(parsed) = launchd(&plist) else {
            panic!("invalid plist")
        };
        assert_eq!(parsed.args, args);
        let fixed = parsed.repaired(&plist);
        assert_eq!(
            fixed,
            plist
                .replace(
                    "<key>ProgramArguments",
                    "<key>ExitTimeOut</key>\n  <integer>30</integer>\n  <key>ProgramArguments"
                )
                .replace(
                    &escape_xml(&old.to_string_lossy()),
                    &escape_xml(&stable.to_string_lossy())
                )
        );
        assert_eq!(launchd(&fixed).map(|d| d.repaired(&fixed)), Some(fixed));
    }
}
