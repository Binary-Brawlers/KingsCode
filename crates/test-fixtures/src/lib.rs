//! Shared test helper locating/building fixture binaries for integration tests.

use std::path::PathBuf;
use std::process::Command;
use std::sync::OnceLock;

/// A valid 1x1 PNG, base64-encoded: the image the fake agents return from `trigger_tool_images`.
pub const TINY_PNG_BASE64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

static ACP_BUILD_ONCE: OnceLock<Result<PathBuf, String>> = OnceLock::new();
static CLAUDE_BUILD_ONCE: OnceLock<Result<PathBuf, String>> = OnceLock::new();

fn build_fixture_bin(
    once: &OnceLock<Result<PathBuf, String>>,
    bin_name: &str,
) -> Result<PathBuf, String> {
    let result = once.get_or_init(|| {
        // Nextest runs each test in a separate process. CI builds these once in
        // an isolated target directory so parallel tests never relink a live fixture.
        let bin_path = match std::env::var_os("KINGSCODE_TEST_FIXTURE_DIR") {
            Some(dir) => {
                PathBuf::from(dir).join(format!("{bin_name}{}", std::env::consts::EXE_SUFFIX))
            }
            None => match build_local_fixture(bin_name) {
                Ok(path) => path,
                Err(err) => return Err(err),
            },
        };
        if !bin_path.is_file() {
            return Err(format!(
                "expected built fixture binary at {}",
                bin_path.display()
            ));
        }
        Ok(bin_path)
    });

    result.clone()
}

fn build_local_fixture(bin_name: &str) -> Result<PathBuf, String> {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let Some(workspace_root) = manifest_dir.parent().and_then(|p| p.parent()) else {
        return Err("failed to resolve workspace root".to_string());
    };
    let output = match Command::new("cargo")
        .args([
            "build",
            "--message-format=json-render-diagnostics",
            "-p",
            "kingscode-test-fixtures",
            "--bin",
            bin_name,
        ])
        .current_dir(workspace_root)
        .output()
    {
        Ok(output) => output,
        Err(err) => return Err(format!("failed to invoke cargo build for fixture: {err}")),
    };
    if !output.status.success() {
        return Err(format!(
            "cargo build {bin_name} failed with {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    // Cargo may add a target triple or use a custom target directory.
    for line in output.stdout.split(|byte| *byte == b'\n') {
        let Ok(message) = serde_json::from_slice::<serde_json::Value>(line) else {
            continue;
        };
        if message.get("reason").and_then(serde_json::Value::as_str) == Some("compiler-artifact")
            && message
                .pointer("/target/name")
                .and_then(serde_json::Value::as_str)
                == Some(bin_name)
            && let Some(path) = message
                .get("executable")
                .and_then(serde_json::Value::as_str)
        {
            return Ok(PathBuf::from(path));
        }
    }
    Err(format!(
        "cargo build did not report an executable for {bin_name}"
    ))
}

/// Locates `fake-acp-agent`, building it on demand outside CI.
pub fn fake_acp_agent_bin_path() -> Result<PathBuf, String> {
    build_fixture_bin(&ACP_BUILD_ONCE, "fake-acp-agent")
}

/// Locates `fake-claude-cli`, building it on demand outside CI.
pub fn fake_claude_cli_bin_path() -> Result<PathBuf, String> {
    build_fixture_bin(&CLAUDE_BUILD_ONCE, "fake-claude-cli")
}

/// Calls `tool` on a KingsCode MCP server over plain HTTP, as an agent would, and returns
/// `"<http status> <response body>"` (or a short failure note). `authorization` is the full
/// header value (`Bearer ...`); `arguments` is a JSON object as text.
pub fn call_mcp_tool(url: &str, authorization: &str, tool: &str, arguments: &str) -> String {
    use std::io::{Read, Write};

    let Some((host, path)) = url
        .strip_prefix("http://")
        .and_then(|rest| rest.split_once('/'))
    else {
        return "unsupported mcp url".to_string();
    };
    let arguments: serde_json::Value = match serde_json::from_str(arguments) {
        Ok(value) => value,
        Err(_) => serde_json::Value::Null,
    };
    let body = serde_json::json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": { "name": tool, "arguments": arguments }
    })
    .to_string();
    let request = format!(
        "POST /{path} HTTP/1.1\r\nHost: {host}\r\nContent-Type: application/json\r\nAuthorization: {authorization}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let Ok(mut stream) = std::net::TcpStream::connect(host) else {
        return "could not connect".to_string();
    };
    if stream.write_all(request.as_bytes()).is_err() {
        return "could not send".to_string();
    }
    let mut response = String::new();
    if stream.read_to_string(&mut response).is_err() {
        return "could not read".to_string();
    }
    let status = response
        .split_whitespace()
        .nth(1)
        .map_or("?", |status| status);
    let body = response.split_once("\r\n\r\n").map_or("", |(_, body)| body);
    format!("{status} {body}")
}
