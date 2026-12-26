//! Single integration test binary for `kingscode-daemon`.
//! Keeping all integration suites in one binary avoids relinking the daemon crate 16 times.

mod bots;
mod cli_endpoints;
mod cloud;
mod cloud_deploy;
mod crash_recovery;
mod exposure;
mod mcp_server;
mod notifications;
mod peer_links;
mod phase3_rpcs;
mod preview_browser;
mod preview_tunnel;
mod remote_auth;
mod scheduled_messages;
mod security_and_ws;
mod server_update;
mod usage_limit_resume;
mod web_ui;
mod webhooks;
