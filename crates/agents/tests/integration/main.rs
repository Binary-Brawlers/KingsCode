//! Single integration test binary for `kingscode-agents`.
//! Keeping all integration suites in one binary avoids relinking the agents crate 6 times.

mod acp_integration;
mod claude_integration;
#[cfg(unix)]
mod codex_integration;
mod kingscode_cloud_integration;
mod mcp_integration;
mod subq_integration;
mod usage_limit_integration;
