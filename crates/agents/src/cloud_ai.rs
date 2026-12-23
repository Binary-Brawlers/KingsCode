//! What the KingsCode Cloud provider needs from the daemon, which owns the Cloud sign-in: the
//! model list, this device's AI key and the credit balance.
//!
//! The key only ever goes into the `Authorization` header of a request to
//! [`CloudAi::base_url`]. It must not reach logs, a command's environment, the model or a client.

use std::future::Future;
use std::pin::Pin;

/// Boxed future returned by [`CloudAi`] methods.
pub type CloudAiFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// A model KingsCode Cloud offers. Prices are what the user pays, in millionths of a dollar per
/// million tokens.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloudAiModel {
    pub id: String,
    pub name: String,
    pub context_length: u64,
    pub max_output_tokens: Option<u64>,
    pub supports_tools: bool,
    pub supports_images: bool,
    /// Empty when the model has no effort setting.
    pub reasoning_efforts: Vec<String>,
    pub default_reasoning_effort: Option<String>,
    pub input_per_million_micros: i64,
    pub output_per_million_micros: i64,
    pub cache_read_per_million_micros: Option<i64>,
    pub cache_write_per_million_micros: Option<i64>,
    pub recommended: bool,
}

/// What the signed-in account can run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CloudAiCatalog {
    SignedOut,
    /// Signed in, but Cloud does not offer AI to this account.
    NotOffered,
    /// Every model Cloud lists, in its order, including ones without tool support.
    Models(Vec<CloudAiModel>),
}

/// The credit figures that explain a refused request, in millionths of a dollar.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CloudAiFunds {
    pub balance_micros: i64,
    /// Includes what is held for requests still running.
    pub spent_today_micros: i64,
    /// Zero pauses AI.
    pub daily_limit_micros: i64,
}

/// Why there is no key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CloudAiKeyError {
    SignedOut,
    /// Worded for the user.
    Failed(String),
}

/// KingsCode Cloud's AI service under the user's sign-in. Implemented by the daemon.
pub trait CloudAi: Send + Sync {
    /// Root of the OpenAI-compatible API, without a trailing slash.
    fn base_url(&self) -> String;

    /// The models the account can use, from a short-lived cache unless `refresh`. The error is
    /// worded for the user.
    fn catalog(&self, refresh: bool) -> CloudAiFuture<'_, Result<CloudAiCatalog, String>>;

    /// This device's saved key, asking Cloud for one only when none is saved or the saved one is
    /// still `rejected`. Fails when `rejected` came from an earlier sign-in, so a request never
    /// moves to another account. Asking replaces the previous key at once, so concurrent callers share
    /// one request.
    fn key(&self, rejected: Option<String>) -> CloudAiFuture<'_, Result<String, CloudAiKeyError>>;

    /// The current credit figures. The error is worded for the user.
    fn funds(&self) -> CloudAiFuture<'_, Result<CloudAiFunds, String>>;
}
