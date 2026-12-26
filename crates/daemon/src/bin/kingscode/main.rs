//! Headless `kingscode` CLI binary for running and managing a standalone
//! KingsCode daemon (`serve`, `pair`, `clients`, `service`, `info`, `doctor`).

mod args;
mod clients;
mod doctor;
mod info;
mod pair;
mod runtime_files;
mod serve;
mod service;

use std::path::Path;

use args::{CliAction, DatabaseStep, parse_args, usage_text};
use kingscode_daemon::server_update::database;

/// This release's version. Debug builds take it from a `VERSION` file in their release folder,
/// so tests can stage several releases of one binary.
pub(crate) fn version() -> String {
    #[cfg(debug_assertions)]
    if let Ok(exe) = std::env::current_exe()
        && let Some(release) = exe.ancestors().nth(2)
        && let Ok(version) = std::fs::read_to_string(release.join("VERSION"))
    {
        return version.trim().to_string();
    }
    env!("CARGO_PKG_VERSION").to_string()
}

async fn update_database(step: DatabaseStep, data_dir: &Path) -> i32 {
    let result = match step {
        DatabaseStep::Check => database::check(data_dir),
        DatabaseStep::Backup => database::backup(data_dir).await,
        DatabaseStep::State => database::state(data_dir)
            .await
            .map(|state| println!("{}", state.as_str())),
        DatabaseStep::Restore => database::restore(data_dir).await,
    };
    match result {
        Ok(()) => 0,
        Err(message) => {
            eprintln!("Error: {message}");
            1
        }
    }
}

#[tokio::main]
async fn main() {
    let exit_code = match parse_args(std::env::args().skip(1)) {
        Ok(CliAction::Help(topic)) => {
            println!("{}", usage_text(topic));
            0
        }
        Ok(CliAction::Version) => {
            println!("kingscode {}", version());
            0
        }
        Ok(CliAction::Serve(serve_args)) => serve::run(serve_args).await,
        Ok(CliAction::Pair(pair_args)) => pair::run(pair_args).await,
        Ok(CliAction::Clients(clients_cmd)) => clients::run(clients_cmd).await,
        Ok(CliAction::Service(service_cmd)) => service::run(service_cmd).await,
        Ok(CliAction::Connect(args, action, value)) => {
            connect(&args.data_dir, &action, value).await
        }
        Ok(CliAction::Info(info_args)) => info::run(info_args).await,
        Ok(CliAction::Doctor(doctor_args)) => doctor::run(doctor_args).await,
        Ok(CliAction::UpdateDatabase(step, args)) => update_database(step, &args.data_dir).await,
        Err(err) => {
            eprintln!("Error: {}\n\n{}", err.message, usage_text(err.topic));
            2
        }
    };

    if exit_code != 0 {
        std::process::exit(exit_code);
    }
}

// Read secrets on stdin to avoid leaking enrollment credentials via process listings.
async fn connect(data_dir: &Path, action: &str, value: Option<String>) -> i32 {
    let mut request = match action {
        "enable" | "mcp-invite" => {
            match serde_json::from_reader::<_, serde_json::Value>(std::io::stdin()) {
                Ok(v) if v.is_object() => v,
                _ => {
                    eprintln!(
                        "Pass JSON on stdin with origin and label for enable, or label, access and projectIds for mcp-invite"
                    );
                    return 2;
                }
            }
        }
        "invite" => serde_json::json!({"label":value}),
        _ => serde_json::json!({"deviceId":value.as_deref().map_or("",|v|v)}),
    };
    let Some(object) = request.as_object_mut() else {
        return 2;
    };
    object.insert("action".into(), serde_json::json!(action));
    let result = match runtime_files::DaemonHttpClient::connect(data_dir) {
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
