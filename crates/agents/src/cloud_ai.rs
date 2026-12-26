//! What the KingsCode Cloud provider needs from the daemon, which owns the Cloud sign-in: the
//! model list, a short-lived AI token, the headers that identify this app, and the credit balance.
//!
//! The token and the headers only ever go into requests to [`CloudAi::base_url`]. They must not
//! reach logs, a command's environment, the model or a client.
//!
//! A desktop app can't fully hide a credential from the computer it runs on. The headers, the
//! device ID and the token's short lifetime make a copied token less useful; they are deterrents,
//! not proof that a request came from this app.

use std::future::Future;
use std::pin::Pin;

use reqwest::header::HeaderMap;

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

/// Why there is no token.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CloudAiKeyError {
    SignedOut,
    /// Worded for the user.
    Failed(String),
    /// Cloud could not be reached or is busy, so asking again may work. Asking is never charged.
    /// Worded for the user.
    Unavailable(String),
}

/// KingsCode Cloud's AI service under the user's sign-in. Implemented by the daemon.
pub trait CloudAi: Send + Sync {
    /// Root of the OpenAI-compatible API, without a trailing slash.
    fn base_url(&self) -> String;

    /// The models the account can use, from a short-lived cache unless `refresh`. The error is
    /// worded for the user.
    fn catalog(&self, refresh: bool) -> CloudAiFuture<'_, Result<CloudAiCatalog, String>>;

    /// The headers every request to [`Self::base_url`] must carry. The error is worded for the
    /// user.
    fn client_headers(&self) -> Result<HeaderMap, String>;

    /// The current token, asking Cloud for one only when there is none, it is close to expiring,
    /// or it is still `rejected`. Fails when `rejected` came from an earlier sign-in, so a request
    /// never moves to another account. Asking replaces the previous token at once, so concurrent
    /// callers share one request.
    fn key(&self, rejected: Option<String>) -> CloudAiFuture<'_, Result<String, CloudAiKeyError>>;

    /// The token to use in place of `held`, which a running turn got earlier and Cloud has not
    /// rejected: the same one until it is close to expiring. Fails, like [`Self::key`], when
    /// `held` came from an earlier sign-in.
    fn refresh_key(&self, held: String) -> CloudAiFuture<'_, Result<String, CloudAiKeyError>>;

    /// The current credit figures. The error is worded for the user.
    fn funds(&self) -> CloudAiFuture<'_, Result<CloudAiFunds, String>>;
}
