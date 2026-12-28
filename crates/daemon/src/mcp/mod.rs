//! KingsCode's own MCP server, offered to every agent session so agents can use app tools
//! (ask the user for a secret, message the user, work with other threads).
//!
//! It is MCP Streamable HTTP on the daemon's existing loopback listener at `POST /mcp`, answering
//! with plain `application/json` (no SSE). A dedicated listener would add a second port to
//! protect for no gain: the daemon already enforces the exact loopback `Host` there, and MCP
//! requests are told apart from the UI by carrying no `Origin` header. Browsers always send
//! `Origin` on cross-origin POSTs, so any request with one is refused.
//!
//! Auth uses local agent-session tokens ([`sessions`]) or scoped peer bearers. Local agents
//! get it from a `0600` file (Claude, and ACP agents through the stdio bridge) or the
//! `session/new` body (ACP agents with HTTP MCP), and it dies with the agent process.

mod protocol;
pub mod sessions;
pub mod tools;

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, FromRequest, Request, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{MethodRouter, post};
use kingscode_agents::acp::SecretReplyError;
use kingscode_agents::mcp_stdio_bridge::StdioBridgeCommand;
use kingscode_agents::{McpGrant, McpGrantFuture, McpSessionProvider};
use kingscode_core::CoreStore;
use kingscode_protocol::{
    EphemeralDelta, RpcError, ThreadStatus, UserInputAction, UserInputRespondParams,
    UserInputRespondResult,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::broadcast::error::RecvError;
use tracing::{debug, warn};

use self::sessions::{McpSessionInfo, McpSessions};
use self::tools::{AnswerError, BackgroundTaskRegistry, SecretAnswer, SecretRequests, ToolContext};
use crate::DaemonState;
use crate::computer_use::Decision;
use crate::peer_access::{
    PeerAuthError, PeerConnection, authenticate_peer, register_peer_connection,
};

/// Largest request body: a message, a prompt, or one batch of them.
const MAX_REQUEST_BYTES: usize = 256 * 1024;

/// Everything the MCP server keeps in memory.
pub struct McpHub {
    pub sessions: Arc<McpSessions>,
    pub secrets: SecretRequests,
    /// Background tasks agents reported through `report_background_task`, per thread. Cleared
    /// with the reporting session, never on turn end.
    pub background_tasks: Arc<BackgroundTaskRegistry>,
    provider: Arc<McpProvider>,
}

impl McpHub {
    /// Builds the hub for a daemon listening on `port`. Leftover config files and secret files
    /// from a previous run are deleted: their tokens died with that run anyway. `stdio_bridge`
    /// is how ACP agents without HTTP MCP reach the server.
    pub fn new(
        port: u16,
        data_dir: &std::path::Path,
        store: CoreStore,
        stdio_bridge: Option<StdioBridgeCommand>,
    ) -> Self {
        let config_dir = data_dir.join("mcp");
        if let Err(err) = std::fs::remove_dir_all(&config_dir)
            && err.kind() != std::io::ErrorKind::NotFound
        {
            warn!(error = %err, "failed to clear leftover MCP config files");
        }
        let sessions = Arc::new(McpSessions::default());
        let background_tasks = Arc::new(BackgroundTaskRegistry::default());
        let provider = Arc::new(McpProvider {
            sessions: Arc::clone(&sessions),
            background_tasks: Arc::clone(&background_tasks),
            store,
            url: format!("http://127.0.0.1:{port}/mcp"),
            config_dir,
            stdio_bridge,
        });
        Self {
            sessions,
            secrets: SecretRequests::new(data_dir.join("mcp-secrets")),
            background_tasks,
            provider,
        }
    }

    /// What the agent manager asks for a token when it starts an agent process.
    pub fn provider(&self) -> Arc<dyn McpSessionProvider> {
        Arc::clone(&self.provider) as Arc<dyn McpSessionProvider>
    }
}

/// Issues tokens for agent sessions, tied to their thread's project and agent.
struct McpProvider {
    sessions: Arc<McpSessions>,
    background_tasks: Arc<BackgroundTaskRegistry>,
    store: CoreStore,
    url: String,
    config_dir: PathBuf,
    stdio_bridge: Option<StdioBridgeCommand>,
}

impl McpSessionProvider for McpProvider {
    fn grant(&self, thread_id: String, provider_agent_id: String) -> McpGrantFuture {
        let sessions = Arc::clone(&self.sessions);
        let store = self.store.clone();
        let url = self.url.clone();
        Box::pin(async move {
            // An externally launched agent must never inherit the daemon's local agent tools.
            if !matches!(store.get_peer_thread_origin(&thread_id).await, Ok(None)) {
                return None;
            }
            let thread = match store.get_thread(&thread_id).await {
                Ok(thread) => thread,
                Err(err) => {
                    warn!(error = %err, "no MCP access for an unknown thread");
                    return None;
                }
            };
            let info = McpSessionInfo {
                thread_id,
                project_id: thread.project_id,
                agent_id: provider_agent_id,
            };
            match sessions.issue(info) {
                Ok(token) => Some(McpGrant { url, token }),
                Err(err) => {
                    warn!(error = %err, "failed to issue an MCP token");
                    None
                }
            }
        })
    }

    fn revoke(&self, token: &str) {
        let Some(info) = self.sessions.revoke(token) else {
            return;
        };
        // The session's agent process ended, so the work it reported ended with it. Clearing
        // lets the thread's bar go idle; a session that reported nothing changes nothing.
        if self.background_tasks.clear_thread(&info.thread_id) {
            self.store.publish_ephemeral_delta(
                &info.thread_id,
                EphemeralDelta::BackgroundTasksChanged {
                    thread_id: info.thread_id.clone(),
                    tasks: Vec::new(),
                },
            );
        }
    }

    fn config_dir(&self) -> PathBuf {
        self.config_dir.clone()
    }

    fn stdio_bridge(&self) -> Option<StdioBridgeCommand> {
        self.stdio_bridge.clone()
    }
}

/// The `/mcp` route: `POST` only (there is no server-initiated stream to open with `GET`).
pub fn route() -> MethodRouter<Arc<DaemonState>> {
    post(mcp_post)
        .get(method_not_allowed)
        .delete(method_not_allowed)
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
}

async fn method_not_allowed() -> Response {
    (StatusCode::METHOD_NOT_ALLOWED, [(header::ALLOW, "POST")]).into_response()
}

fn json_response(status: StatusCode, body: &Value) -> Response {
    (status, axum::Json(body)).into_response()
}

async fn mcp_post(State(state): State<Arc<DaemonState>>, request: Request) -> Response {
    let headers = request.headers();
    // Defense in depth; the origin guard already refuses these before they get here.
    if headers.contains_key(header::ORIGIN) {
        return (StatusCode::FORBIDDEN, "Browser origins may not use MCP").into_response();
    }
    if state
        .shutting_down
        .load(std::sync::atomic::Ordering::SeqCst)
    {
        return (StatusCode::SERVICE_UNAVAILABLE, "Daemon is shutting down").into_response();
    }
    if request
        .extensions()
        .get::<crate::peer_listener::PeerAuthority>()
        .is_none()
        && let Some(session) = headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| state.mcp.sessions.lookup_bearer(value))
    {
        let ctx = ToolContext {
            state,
            session: session.info,
            ended: session.ended,
        };
        return handle_mcp_request(&protocol::Caller::Local(&ctx), request).await;
    }
    let principal = match authenticate_peer(&state, headers).await {
        Ok(principal) => principal,
        Err(err) => return peer_auth_response(err),
    };
    let connection = match register_peer_connection(&state, &principal).await {
        Ok(connection) => connection,
        Err(err) => return peer_auth_response(err),
    };
    let caller = protocol::Caller::Peer {
        state: &state,
        principal: &principal,
        mode_limit: tools::peers::parse_mode_header(headers),
    };
    while_peer_active(connection, handle_mcp_request(&caller, request)).await
}

/// Connect exposes only the connector tools, capped at the permission the grant names, and
/// reaches other machines only for the `machines` shared with this connection.
pub(crate) async fn connector_call(
    state: &Arc<DaemonState>,
    principal: &crate::peer_access::PeerPrincipal,
    machines: &[crate::peer_access::MachineShare],
    message: Value,
) -> Value {
    let Ok(mut connection) = register_peer_connection(state, principal).await else {
        return json!({"status":403});
    };
    let caller = protocol::Caller::Connector {
        state,
        principal,
        machines,
    };
    tokio::select! {
        biased;
        ()=connection.cancelled()=>json!({"status":403}),
        reply=protocol::handle_message(&caller,message)=>match reply {
            Some(body)=>json!({"status":200,"body":body}),
            None=>json!({"status":202}),
        }
    }
}

fn peer_auth_response(error: PeerAuthError) -> Response {
    match error {
        PeerAuthError::Unauthorized => (
            StatusCode::UNAUTHORIZED,
            [(header::WWW_AUTHENTICATE, "Bearer")],
            "Unauthorized",
        )
            .into_response(),
        PeerAuthError::Forbidden | PeerAuthError::ThreadNotFound => {
            (StatusCode::FORBIDDEN, "Forbidden").into_response()
        }
        PeerAuthError::Internal => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Peer authentication failed",
        )
            .into_response(),
    }
}

async fn while_peer_active(
    mut connection: PeerConnection,
    response: impl Future<Output = Response>,
) -> Response {
    tokio::select! {
        biased;
        _ = connection.cancelled() => peer_auth_response(PeerAuthError::Unauthorized),
        response = response => response,
    }
}

async fn handle_mcp_request(caller: &protocol::Caller<'_>, request: Request) -> Response {
    let body = match Bytes::from_request(request, &()).await {
        Ok(body) => body,
        Err(err) => return err.into_response(),
    };
    let message: Value = match serde_json::from_slice(&body) {
        Ok(message) => message,
        Err(_) => return json_response(StatusCode::BAD_REQUEST, &protocol::parse_error()),
    };
    match message {
        // Older clients may batch; answer each request in order.
        Value::Array(messages) if !messages.is_empty() => {
            let mut replies = Vec::new();
            for message in messages {
                if let Some(reply) = protocol::handle_message(caller, message).await {
                    replies.push(reply);
                }
            }
            if replies.is_empty() {
                StatusCode::ACCEPTED.into_response()
            } else {
                json_response(StatusCode::OK, &Value::Array(replies))
            }
        }
        message => match protocol::handle_message(caller, message).await {
            Some(reply) => json_response(StatusCode::OK, &reply),
            None => StatusCode::ACCEPTED.into_response(),
        },
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
enum SecretAction {
    Save,
    Decline,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SecretRespondParams {
    thread_id: String,
    request_id: String,
    action: SecretAction,
    /// One value per card input (the field name, or `""` for a single secret).
    #[serde(default)]
    values: Option<HashMap<String, String>>,
}

fn rpc_error(code: &str, message: &str) -> RpcError {
    RpcError {
        code: code.to_string(),
        message: message.to_string(),
    }
}

/// `user_input.respond` for an open computer use approval card; `None` when `request_id` is not
/// one. `can_approve` says whether the caller may approve computer use.
pub async fn respond_computer_use(
    state: &Arc<DaemonState>,
    can_approve: bool,
    params: &UserInputRespondParams,
) -> Option<Result<Value, RpcError>> {
    let UserInputRespondParams {
        thread_id,
        request_id,
        action,
        content,
    } = params;
    if !state.computer_use.is_pending(thread_id, request_id) {
        return None;
    }
    if !can_approve {
        return Some(Err(rpc_error(
            "forbidden",
            "This device may not approve computer use. Answer on the computer itself, or pair this device again with the computer use permission.",
        )));
    }
    let decision = match action {
        UserInputAction::Accept => tools::read_decision(content.as_ref()),
        UserInputAction::Decline => Decision::Deny,
    };
    let is_allowed = matches!(decision, Decision::Allow(_));
    let stored = store_approval_answer(state, params, is_allowed).await;
    if let Ok(result) = &stored
        && !result.already_resolved
    {
        state.computer_use.answer(request_id, decision);
    }
    Some(stored.map(|result| json!(result)))
}

/// `user_input.respond` for an open KingsCode Cloud card; `None` when `request_id` is not one.
pub async fn respond_cloud(
    state: &Arc<DaemonState>,
    params: &UserInputRespondParams,
) -> Option<Result<Value, RpcError>> {
    let Some(read_answer) = state
        .cloud
        .pending_card(&params.thread_id, &params.request_id)
    else {
        return None;
    };
    let answer = match (params.action, &params.content) {
        (UserInputAction::Accept, Some(content)) => read_answer(content),
        _ => None,
    };
    let stored = store_approval_answer(state, params, answer.is_some()).await;
    if let Ok(result) = &stored
        && !result.already_resolved
    {
        state.cloud.answer(&params.request_id, answer);
    }
    Some(stored.map(|result| json!(result)))
}

/// Stores the answer to an approval card. It says what was decided, whatever the client sent
/// along.
async fn store_approval_answer(
    state: &Arc<DaemonState>,
    params: &UserInputRespondParams,
    is_allowed: bool,
) -> Result<UserInputRespondResult, RpcError> {
    let (action, content) = if is_allowed {
        (UserInputAction::Accept, params.content.clone())
    } else {
        (UserInputAction::Decline, None)
    };
    match state
        .store
        .resolve_pending_user_input(&params.thread_id, &params.request_id, action, content)
        .await
    {
        Ok(resolution) => Ok(UserInputRespondResult {
            user_input: resolution.user_input,
            already_resolved: resolution.already_resolved,
        }),
        Err(err) => Err(rpc_error("internal_error", &err.to_string())),
    }
}

/// `secret_request.respond`: the user's answer to a secret card. The values go straight to the
/// waiting tool call's memory and are never logged or stored in the event log.
pub async fn respond_secret_rpc(
    state: &Arc<DaemonState>,
    params: Value,
) -> Result<Value, RpcError> {
    let parsed: SecretRespondParams = match serde_json::from_value(params) {
        Ok(parsed) => parsed,
        // The message names the offending field type, never a value.
        Err(_) => {
            return Err(rpc_error(
                "invalid_params",
                "Invalid secret_request.respond parameters",
            ));
        }
    };
    let values = match parsed.action {
        SecretAction::Save => match parsed.values {
            Some(values) => Some(values),
            None => return Err(rpc_error("invalid_params", "Saving needs `values`")),
        },
        SecretAction::Decline => None,
    };
    // A card from KingsCode's own `request_secret` tool, else one an agent session asked for
    // itself (Codex's secret questions), whose values go straight to that session.
    if !state
        .mcp
        .secrets
        .is_pending(&parsed.thread_id, &parsed.request_id)
    {
        return match state
            .agent_manager
            .respond_secret(&parsed.thread_id, &parsed.request_id, values)
            .await
        {
            Ok(()) => Ok(json!({ "accepted": true })),
            Err(SecretReplyError::NotFound) => Err(rpc_error(
                "not_found",
                "This secret request no longer exists or was already answered.",
            )),
            Err(SecretReplyError::AgentStopped) => Err(rpc_error(
                "agent_stopped",
                "The agent that asked has stopped, so this secret can't be used.",
            )),
            Err(SecretReplyError::Invalid(message)) => Err(rpc_error("invalid_params", &message)),
        };
    }
    let answer = match values {
        Some(values) => SecretAnswer::Save(values),
        None => SecretAnswer::Decline,
    };
    match state
        .mcp
        .secrets
        .answer(&parsed.thread_id, &parsed.request_id, answer)
    {
        Ok(()) => Ok(json!({ "accepted": true })),
        Err(AnswerError::NotFound) => Err(rpc_error(
            "not_found",
            "This secret request no longer exists or was already answered.",
        )),
        Err(AnswerError::AgentStopped) => Err(rpc_error(
            "agent_stopped",
            "The agent that asked has stopped, so this secret can't be used.",
        )),
        Err(AnswerError::Invalid(message)) => Err(rpc_error("invalid_params", &message)),
    }
}

/// Ends a thread's open secret and KingsCode Cloud approval cards when the thread stops running (turn
/// finished, interrupted or failed), ends its use of the computer when its turn ends, and deletes
/// its secret files when the thread is deleted. Runs until the daemon's event bus closes.
pub fn spawn_turn_end_watcher(state: Arc<DaemonState>) {
    spawn_computer_turn_end_watcher(Arc::clone(&state));
    let mut receiver = state.store.subscribe_global_threads();
    tokio::spawn(async move {
        loop {
            match receiver.recv().await {
                Ok(item) => {
                    if let kingscode_protocol::DurableEvent::ThreadDeleted { thread_id } =
                        &item.event
                    {
                        state.mcp.secrets.delete_thread_files(thread_id);
                        // The thread is gone, so its reported work is too. Turn ends never
                        // reach here: background work outlives the turn that started it.
                        state.mcp.background_tasks.clear_thread(thread_id);
                        state.computer_use.forget_thread(thread_id);
                    }
                    if let kingscode_protocol::DurableEvent::ThreadStatusChanged {
                        thread_id,
                        status,
                        ..
                    } = item.event
                        && !matches!(
                            status,
                            ThreadStatus::Running
                                | ThreadStatus::WaitingApproval
                                | ThreadStatus::SetupRunning
                        )
                    {
                        state.mcp.secrets.end_thread(&thread_id);
                        state.cloud.end_thread(&thread_id);
                    }
                }
                Err(RecvError::Lagged(skipped)) => {
                    debug!(skipped, "MCP turn-end watcher lagged");
                }
                Err(RecvError::Closed) => break,
            }
        }
    });
}

/// Ends computer use tied to a turn when that exact turn ends. A thread's status says nothing
/// about which turn stopped, and its Idle can arrive after the next turn was authorized. When
/// events were missed, the store tells which of the tracked turns ended.
fn spawn_computer_turn_end_watcher(state: Arc<DaemonState>) {
    let mut turn_ends = state.store.subscribe_turn_ends();
    tokio::spawn(async move {
        loop {
            match turn_ends.recv().await {
                Ok(record) => match &record.event {
                    kingscode_protocol::DurableEvent::TurnCompleted {
                        thread_id, turn_id, ..
                    }
                    | kingscode_protocol::DurableEvent::TurnInterrupted {
                        thread_id,
                        turn_id,
                        ..
                    }
                    | kingscode_protocol::DurableEvent::TurnFailed {
                        thread_id, turn_id, ..
                    } => state.computer_use.end_turn(thread_id, turn_id),
                    _ => {}
                },
                Err(RecvError::Lagged(skipped)) => {
                    debug!(skipped, "computer use turn-end watcher lagged");
                    for (thread_id, turn_id) in state.computer_use.tracked_turns() {
                        let has_ended = match state.store.get_turn(&turn_id).await {
                            Ok(Some(turn)) => {
                                turn.status != kingscode_protocol::TurnStatus::Running
                            }
                            // The thread was deleted with its turns.
                            Ok(None) => true,
                            Err(_) => false,
                        };
                        if has_ended {
                            state.computer_use.end_turn(&thread_id, &turn_id);
                        }
                    }
                }
                Err(RecvError::Closed) => break,
            }
        }
    });
}

#[cfg(test)]
mod peer_cancellation_tests {
    use super::*;
    use axum::body::{Body, to_bytes};
    use axum::http::{HeaderMap, Request};
    use kingscode_core::NewAuthClient;
    use tokio::sync::oneshot;
    use tokio::time::{Duration, timeout};
    use tower::ServiceExt;

    fn ok<T, E: std::fmt::Debug>(result: Result<T, E>, context: &str) -> T {
        match result {
            Ok(value) => value,
            Err(err) => panic!("{context}: {err:?}"),
        }
    }

    #[tokio::test]
    async fn revoke_aborts_a_registered_pending_mcp_operation() {
        let dir = ok(tempfile::tempdir(), "create temporary data directory");
        let listener = ok(
            tokio::net::TcpListener::bind("127.0.0.1:0").await,
            "bind daemon listener",
        );
        let config = crate::DaemonConfig::new(dir.path().to_path_buf(), "0.1.0-test");
        let daemon = ok(
            crate::DaemonHandle::start(listener, config).await,
            "start daemon",
        );
        let state = daemon.state();
        let bearer = ok(
            crate::auth::generate_random_hex_256(),
            "generate peer token",
        );
        let client_id = uuid::Uuid::new_v4().to_string();
        let now = crate::now_ms();
        ok(
            state
                .store
                .insert_auth_client(NewAuthClient {
                    id: client_id.clone(),
                    label: "Pending MCP peer".to_string(),
                    client_surface: "peer".to_string(),
                    token_hash: crate::auth::sha256_hex(&bearer),
                    scopes_json: json!(["orchestration:read"]).to_string(),
                    peer_environment_id: Some("mcp-call-source".to_string()),
                    mcp_access_json: Some(
                        json!({
                            "access": "read-only", "projectIds": null, "workspace": "worktree-only",
                        })
                        .to_string(),
                    ),
                    created_at_ms: now,
                    expires_at_ms: Some(now.saturating_add(60_000)),
                })
                .await,
            "seed peer credential",
        );
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            ok(
                format!("Bearer {bearer}").parse(),
                "build Authorization header",
            ),
        );
        let principal = ok(
            authenticate_peer(state, &headers).await,
            "authenticate peer",
        );
        let connection = ok(
            register_peer_connection(state, &principal).await,
            "register peer request",
        );
        let (entered, started) = oneshot::channel();
        let (drop_notifier, dropped) = oneshot::channel::<()>();
        let operation = tokio::spawn(while_peer_active(connection, async move {
            let _ = entered.send(());
            let _drop_on_cancel = drop_notifier;
            std::future::pending().await
        }));
        let deadline = Duration::from_secs(2);
        ok(
            ok(timeout(deadline, started).await, "operation start deadline"),
            "operation started",
        );
        assert!(state.auth.is_client_connected(&client_id));
        let owner = daemon.bootstrap().token;
        let request = ok(
            Request::post("/api/auth/clients/revoke")
                .header(header::HOST, &state.expected_host)
                .header(header::AUTHORIZATION, format!("Bearer {owner}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({"sessionId": client_id}).to_string())),
            "build revoke request",
        );
        let response = ok(
            crate::build_router(state.clone()).oneshot(request).await,
            "revoke peer",
        );
        assert_eq!(response.status(), StatusCode::OK);
        let body = ok(
            to_bytes(response.into_body(), 4096).await,
            "read revoke response",
        );
        let reply: Value = ok(serde_json::from_slice(&body), "parse revoke response");
        assert_eq!(reply.get("revoked"), Some(&Value::Bool(true)));
        let reply = ok(
            ok(
                timeout(deadline, operation).await,
                "MCP cancellation deadline",
            ),
            "MCP response",
        );
        assert_eq!(reply.status(), StatusCode::UNAUTHORIZED);
        assert!(ok(timeout(deadline, dropped).await, "operation drop deadline").is_err());
        assert!(!state.auth.is_client_connected(&client_id));
        daemon.shutdown().await;
    }
}
