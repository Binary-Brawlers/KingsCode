//! Implementation of `kingscode connect` subcommands, including interactive Cloud sign-in and
//! pairing confirmation for headless servers.

use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::path::Path;
use std::time::Duration;

use serde_json::{Value, json};

use crate::args::{ConnectCommand, ConnectSignInArgs};
use crate::runtime_files::DaemonHttpClient;

fn prompt_line(prompt: &str) -> Result<String, String> {
    eprint!("{prompt}");
    let _ = io::stderr().flush();
    let mut line = String::new();
    match io::stdin().lock().read_line(&mut line) {
        Ok(0) => Err("Input closed before a response was entered.".to_string()),
        Ok(_) => Ok(line.trim().to_string()),
        Err(err) => Err(format!("Could not read input: {err}")),
    }
}

async fn finish_two_factor(client: &DaemonHttpClient, attempt_id: &str) -> Result<(), String> {
    loop {
        let code = match prompt_line("Authenticator code: ") {
            Ok(code) if !code.is_empty() => code,
            Ok(_) => continue,
            Err(err) => return Err(err),
        };
        let reply = match client
            .post_json(
                "/api/connect",
                Some(&json!({
                    "action": "cloud-verify",
                    "attemptId": attempt_id,
                    "code": code,
                })),
            )
            .await
        {
            Ok(value) => value,
            Err(err) => return Err(err.message().to_string()),
        };
        let result = reply.get("result");
        match result.and_then(|r| r.get("status")).and_then(Value::as_str) {
            Some("signed_in") => return Ok(()),
            Some("failed") => {
                let message = result
                    .and_then(|r| r.get("message"))
                    .and_then(Value::as_str)
                    .map_or("Code rejected. Try again.", |s| s);
                if reply.get("expired").and_then(Value::as_bool) == Some(true) {
                    return Err(message.to_string());
                }
                eprintln!("{message}");
            }
            _ => return Err("Unexpected response from KingsCode Cloud.".to_string()),
        }
    }
}

async fn sign_in_cloud(client: &DaemonHttpClient, email: Option<&str>) -> Result<(), String> {
    if let Some(email) = email {
        let started = match client
            .post_json(
                "/api/connect",
                Some(&json!({ "action": "cloud-email-start", "email": email })),
            )
            .await
        {
            Ok(value) => value,
            Err(err) => return Err(err.message().to_string()),
        };
        if let Some(message) = started.get("error").and_then(Value::as_str) {
            return Err(message.to_string());
        }
        let Some(attempt_id) = started
            .get("started")
            .and_then(|s| s.get("attemptId"))
            .and_then(Value::as_str)
        else {
            return Err("KingsCode Cloud did not return a sign-in attempt.".to_string());
        };
        eprintln!("A sign-in code was sent to {email}.");
        loop {
            let code = match prompt_line("Sign-in code: ") {
                Ok(code) if !code.is_empty() => code,
                Ok(_) => continue,
                Err(err) => return Err(err),
            };
            let reply = match client
                .post_json(
                    "/api/connect",
                    Some(&json!({
                        "action": "cloud-email-verify",
                        "attemptId": attempt_id,
                        "code": code,
                    })),
                )
                .await
            {
                Ok(value) => value,
                Err(err) => return Err(err.message().to_string()),
            };
            let result = reply.get("result");
            match result.and_then(|r| r.get("status")).and_then(Value::as_str) {
                Some("signed_in") => return Ok(()),
                Some("two_factor_required") => {
                    let Some(two_fa_id) = result
                        .and_then(|r| r.get("attemptId"))
                        .and_then(Value::as_str)
                    else {
                        return Err("Missing two-factor attempt ID.".to_string());
                    };
                    return finish_two_factor(client, two_fa_id).await;
                }
                Some("failed") => {
                    let message = result
                        .and_then(|r| r.get("message"))
                        .and_then(Value::as_str)
                        .map_or("Code rejected. Try again.", |s| s);
                    if reply.get("expired").and_then(Value::as_bool) == Some(true) {
                        return Err(message.to_string());
                    }
                    eprintln!("{message}");
                }
                _ => return Err("Unexpected response from KingsCode Cloud.".to_string()),
            }
        }
    }

    let started = match client
        .post_json("/api/connect", Some(&json!({ "action": "cloud-sign-in" })))
        .await
    {
        Ok(value) => value,
        Err(err) => return Err(err.message().to_string()),
    };
    if let Some(message) = started.get("error").and_then(Value::as_str) {
        return Err(message.to_string());
    }
    let Some(info) = started.get("started") else {
        return Err("KingsCode Cloud did not start GitHub sign-in.".to_string());
    };
    let Some(attempt_id) = info.get("attemptId").and_then(Value::as_str) else {
        return Err("Missing sign-in attempt ID.".to_string());
    };
    let Some(user_code) = info.get("userCode").and_then(Value::as_str) else {
        return Err("Missing GitHub user code.".to_string());
    };
    let Some(uri) = info.get("verificationUri").and_then(Value::as_str) else {
        return Err("Missing GitHub verification URL.".to_string());
    };
    let mut interval = info
        .get("intervalSeconds")
        .and_then(Value::as_u64)
        .map_or(5, |v| v.max(1));

    eprintln!("Open {uri} on any device and enter code: {user_code}");
    eprintln!("Waiting for GitHub sign-in...");
    loop {
        tokio::time::sleep(Duration::from_secs(interval)).await;
        let reply = match client
            .post_json(
                "/api/connect",
                Some(&json!({ "action": "cloud-poll", "attemptId": attempt_id })),
            )
            .await
        {
            Ok(value) => value,
            Err(err) => return Err(err.message().to_string()),
        };
        let result = reply.get("result");
        match result.and_then(|r| r.get("status")).and_then(Value::as_str) {
            Some("signed_in") => return Ok(()),
            Some("pending") => {
                if let Some(next) = result
                    .and_then(|r| r.get("intervalSeconds"))
                    .and_then(Value::as_u64)
                {
                    interval = next.max(1);
                }
            }
            Some("two_factor_required") => {
                let Some(two_fa_id) = result
                    .and_then(|r| r.get("attemptId"))
                    .and_then(Value::as_str)
                else {
                    return Err("Missing two-factor attempt ID.".to_string());
                };
                return finish_two_factor(client, two_fa_id).await;
            }
            Some("failed") => {
                let message = result
                    .and_then(|r| r.get("message"))
                    .and_then(Value::as_str)
                    .map_or("GitHub sign-in failed.", |s| s);
                return Err(message.to_string());
            }
            _ => return Err("Unexpected response from KingsCode Cloud.".to_string()),
        }
    }
}

async fn run_sign_in(args: ConnectSignInArgs) -> i32 {
    let client = match DaemonHttpClient::connect(&args.data_dir) {
        Ok(client) => client,
        Err(err) => {
            eprintln!("{}", err.message());
            return 1;
        }
    };
    let status = match client
        .post_json("/api/connect", Some(&json!({ "action": "status" })))
        .await
    {
        Ok(value) => value,
        Err(err) => {
            eprintln!("{}", err.message());
            return 1;
        }
    };
    if status.get("enabled").and_then(Value::as_bool) == Some(true) {
        println!("{status}");
        return 0;
    }
    let already_signed_in = status.get("signedIn").and_then(Value::as_bool) == Some(true);
    if !already_signed_in && let Err(message) = sign_in_cloud(&client, args.email.as_deref()).await
    {
        eprintln!("Error: {message}");
        return 1;
    }

    let mut request = json!({
        "action": "cloud-enable",
        "replace": args.replace,
    });
    if let Some(label) = args.label
        && let Some(object) = request.as_object_mut()
    {
        object.insert("label".into(), json!(label));
    }
    let enabled = match client.post_json("/api/connect", Some(&request)).await {
        Ok(value) => value,
        Err(err) => {
            eprintln!("{}", err.message());
            return 1;
        }
    };
    if let Some(message) = enabled.get("error").and_then(Value::as_str) {
        eprintln!("Error: {message}");
        return 1;
    }
    if enabled.get("enabled").and_then(Value::as_bool) == Some(true) {
        println!("{enabled}");
        return 0;
    }

    eprintln!("Other computers are already on this account. Approve this computer on one of them:");
    let mut shown_codes: HashMap<String, String> = HashMap::new();
    let mut current = enabled;
    loop {
        let Some(joining) = current.get("joining").and_then(Value::as_array) else {
            eprintln!("Error: Join session ended before a computer approved this server.");
            return 1;
        };
        let mut any_live = false;
        for row in joining {
            let Some(env_id) = row.get("environmentId").and_then(Value::as_str) else {
                continue;
            };
            let label = row
                .get("label")
                .and_then(Value::as_str)
                .map_or(env_id, |s| s);
            let progress = row
                .get("progress")
                .and_then(Value::as_str)
                .map_or("failed", |s| s);
            let code = row.get("code").and_then(Value::as_str);

            if let Some(code) = code
                && shown_codes.get(env_id).map(String::as_str) != Some(code)
            {
                shown_codes.insert(env_id.to_string(), code.to_string());
                eprintln!("  {label}: code {code}");
            }
            if progress == "accepted"
                && let Some(code) = code
            {
                let answer = prompt_line(&format!(
                    "{label} approved with code {code}. Did {label} show this exact code? [y/N]: "
                ));
                let confirmed = matches!(answer.as_deref(), Ok("y" | "Y" | "yes" | "YES"));
                if !confirmed {
                    let _ = client
                        .post_json("/api/connect", Some(&json!({ "action": "cloud-cancel" })))
                        .await;
                    eprintln!("Cancelled.");
                    return 1;
                }
                match client
                    .post_json(
                        "/api/connect",
                        Some(&json!({
                            "action": "cloud-confirm",
                            "deviceId": env_id,
                            "code": code,
                        })),
                    )
                    .await
                {
                    Ok(done) => {
                        println!("{done}");
                        return 0;
                    }
                    Err(err) => {
                        eprintln!("{}", err.message());
                        return 1;
                    }
                }
            }
            if matches!(progress, "connecting" | "waiting") {
                any_live = true;
            }
        }
        if !any_live {
            let _ = client
                .post_json("/api/connect", Some(&json!({ "action": "cloud-cancel" })))
                .await;
            eprintln!(
                "Error: No online computer approved this server. Bring one online, or re-run with --replace to start a fresh account."
            );
            return 1;
        }
        tokio::time::sleep(Duration::from_millis(1500)).await;
        current = match client
            .post_json("/api/connect", Some(&json!({ "action": "status" })))
            .await
        {
            Ok(value) => value,
            Err(err) => {
                eprintln!("{}", err.message());
                return 1;
            }
        };
    }
}

async fn run_raw(
    data_dir: &Path,
    action: &str,
    value: Option<String>,
    code: Option<String>,
) -> i32 {
    let mut request = match action {
        "enable" | "mcp-invite" => match serde_json::from_reader::<_, Value>(io::stdin()) {
            Ok(v) if v.is_object() => v,
            _ => {
                eprintln!(
                    "Pass JSON on stdin with origin and label for enable, or label, access and projectIds for mcp-invite"
                );
                return 2;
            }
        },
        "invite" => json!({ "label": value }),
        "accept" => json!({
            "deviceId": value.as_deref().map_or("", |v| v),
            "code": code.as_deref().map_or("", |v| v),
        }),
        _ => json!({ "deviceId": value.as_deref().map_or("", |v| v) }),
    };
    let Some(object) = request.as_object_mut() else {
        return 2;
    };
    object.insert("action".into(), json!(action));
    let result = match DaemonHttpClient::connect(data_dir) {
        Ok(client) => client.post_json("/api/connect", Some(&request)).await,
        Err(err) => Err(err),
    };
    match result {
        Ok(value) => {
            println!("{value}");
            0
        }
        Err(err) => {
            eprintln!("{}", err.message());
            1
        }
    }
}

/// Runs `kingscode connect`, returning the process exit code.
pub async fn run(command: ConnectCommand) -> i32 {
    match command {
        ConnectCommand::SignIn(args) => run_sign_in(args).await,
        ConnectCommand::Action {
            data_dir,
            action,
            value,
            code,
        } => run_raw(&data_dir, &action, value, code).await,
    }
}
