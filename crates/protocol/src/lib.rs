//! Canonical RPC envelopes, domain types, events, and TypeScript codegen
//! shared between the KingsCode Rust daemon, desktop shell, and web client.

pub mod automation;
pub mod boards;
pub mod bots;
pub mod domain;
pub mod envelope;
pub mod events;
pub mod export;
pub mod rpc;
pub mod scheduled_messages;
pub mod usage;

/// Wire protocol version negotiated during WebSocket authentication.
pub const PROTOCOL_VERSION: u32 = 1;

pub use automation::*;
pub use boards::*;
pub use bots::*;
pub use domain::*;
pub use envelope::*;
pub use events::*;
pub use rpc::*;
pub use scheduled_messages::*;
pub use usage::*;
