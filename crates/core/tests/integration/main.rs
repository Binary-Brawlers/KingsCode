//! Single integration test binary for `kingscode-core`.
//! Keeping all integration suites in one binary avoids relinking the core crate 9 times.

mod automation_tests;
mod bots_store_tests;
mod db_snapshot_tests;
mod scheduled_messages_tests;
mod sqlite_optimizations_tests;
mod store_tests;
mod subagent_lineage_tests;
mod thread_messages_tests;
mod tool_history_tests;
mod tool_images_tests;
mod usage_limit_tests;
