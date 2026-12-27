//! A loopback listener that serves only what a linked daemon needs.
//!
//! The desktop app forwards this port over SSH so two machines without a direct address can use
//! the ordinary peer-link protocol. Its port is derived from the environment ID: it survives
//! restarts, so stored links stay valid, and it can be the same number on both ends of a forward.
//! That matters because a daemon signs identity proofs only for an address it listens on. A
//! forward of this port exposes no owner API, web UI, preview or webhook route.

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;

use axum::Router;
use axum::extract::{Extension, State};
use axum::http::StatusCode;
use axum::middleware as axum_middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde::Deserialize;
use serde_json::json;
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

use crate::connect::computers;
use crate::peer_access::plugin_environment_id;
use crate::{DaemonState, auth_http, gzip, http, mcp, middleware, peer_thread_http};

/// Peer listeners use only these ports, below the usual ephemeral ranges.
pub const PEER_PORTS: std::ops::Range<u16> = 20_000..28_000;

/// The one authority this listener answers identity challenges for.
#[derive(Clone)]
pub(crate) struct PeerAuthority(pub(crate) String);

/// The running peer listener, if anything asked for one.
#[derive(Default)]
pub(crate) struct PeerListener(Mutex<Option<(SocketAddr, JoinHandle<()>)>>);

impl PeerListener {
    pub(crate) async fn shutdown(&self) {
        if let Some((_, task)) = self.0.lock().await.take() {
            task.abort();
            let _ = task.await;
        }
    }
}

/// The stable peer port of an environment.
pub fn peer_port(environment_id: &str) -> u16 {
    let span = PEER_PORTS.end.saturating_sub(PEER_PORTS.start);
    let hash = crate::auth::sha256_hex(environment_id)
        .bytes()
        .take(8)
        .fold(0u32, |hash, byte| {
            hash.wrapping_mul(31).wrapping_add(u32::from(byte))
        });
    let offset = match u16::try_from(hash % u32::from(span)) {
        Ok(offset) => offset,
        Err(_) => 0,
    };
    PEER_PORTS.start.saturating_add(offset)
}

fn router(state: Arc<DaemonState>, addr: SocketAddr) -> Router {
    Router::new()
        .route(
            "/.well-known/kingscode/environment",
            get(http::environment_descriptor_handler),
        )
        .route(
            "/.well-known/t3/environment",
            get(http::environment_descriptor_handler),
        )
        .route("/oauth/token", post(auth_http::oauth_token_handler))
        .route("/api/auth/logout", post(auth_http::logout_handler))
        .route("/mcp", mcp::route())
        .route("/api/links/thread/stream", get(peer_thread_http::stream))
        .route("/api/links/thread/history", get(peer_thread_http::history))
        .route("/api/links/thread/item", get(peer_thread_http::item))
        .layer(Extension(PeerAuthority(addr.to_string())))
        .layer(axum_middleware::from_fn(gzip::gzip_response_middleware))
        .layer(axum_middleware::from_fn_with_state(
            Arc::clone(&state),
            middleware::host_and_origin_guard,
        ))
        .with_state(state)
}

/// Serve the desktop end of a reverse SSH forward on a private Unix socket. Sign only for
/// the authority the SSH server listens on, exactly as for the TCP listener.
#[cfg(unix)]
pub async fn serve_desktop(state: Arc<DaemonState>, listener: tokio::net::UnixListener) {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, peer_port(&state.environment_id)));
    if let Err(err) = axum::serve(listener, router(state, addr)).await {
        tracing::warn!(error = %err, "desktop peer listener exited with error");
    }
}

/// Starts the peer listener if needed and returns its address.
///
/// # Errors
/// Returns a message for the user when another program holds the port.
pub async fn ensure(state: &Arc<DaemonState>) -> Result<SocketAddr, String> {
    let mut running = state.peer_listener.0.lock().await;
    if let Some((addr, task)) = running.as_ref()
        && !task.is_finished()
    {
        return Ok(*addr);
    }
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, peer_port(&state.environment_id)));
    let listener = match TcpListener::bind(addr).await {
        Ok(listener) => listener,
        Err(err) => {
            return Err(format!(
                "Could not listen for linked machines on {addr}: {err}"
            ));
        }
    };
    let app = router(Arc::clone(state), addr);
    let task = tokio::spawn(async move {
        let service = app.into_make_service_with_connect_info::<SocketAddr>();
        if let Err(err) = axum::serve(listener, service).await {
            tracing::warn!(error = %err, "peer listener exited with error");
        }
    });
    *running = Some((addr, task));
    Ok(addr)
}

/// Whether an active grant here lets `environment_id` (any machine when `None`) use a link.
/// Plugins and the other computers of a Connect account hold a peer grant too, but reach this
/// daemon through the relay, not this listener.
async fn has_grant(state: &DaemonState, environment_id: Option<&str>) -> bool {
    let Ok(clients) = state.store.list_active_auth_clients(crate::now_ms()).await else {
        return false;
    };
    let account = computers::session_clients(state).await;
    clients.iter().any(|client| {
        client.client_surface == "peer"
            && !account.contains(&client.id)
            && client.peer_environment_id.as_deref().is_some_and(|id| {
                environment_id.map_or_else(
                    || id != plugin_environment_id(&client.id),
                    |wanted| id == wanted,
                )
            })
    })
}

/// Brings the listener back after a restart while any machine still holds a link here.
pub(crate) async fn resume(state: &Arc<DaemonState>) {
    if has_grant(state, None).await
        && let Err(err) = ensure(state).await
    {
        tracing::warn!(error = %err, "peer listener unavailable");
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EndpointInput {
    linked_environment_id: Option<String>,
}

/// `POST /api/peer-link/endpoint`: this daemon's peer listener, for the user's app to forward
/// (requires `access:write`). With `linkedEnvironmentId`, answers only while that environment
/// holds an active grant here, so the app restores just the routes the user approved.
pub(crate) async fn endpoint_handler(
    State(state): State<Arc<DaemonState>>,
    axum::Json(input): axum::Json<EndpointInput>,
) -> Response {
    if let Some(id) = input.linked_environment_id.as_deref()
        && !has_grant(&state, Some(id)).await
    {
        return axum::Json(json!({"httpBaseUrl": null})).into_response();
    }
    match ensure(&state).await {
        Ok(addr) => axum::Json(json!({"httpBaseUrl": format!("http://{addr}")})).into_response(),
        Err(message) => (
            StatusCode::CONFLICT,
            axum::Json(json!({"message": message})),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{DaemonConfig, DaemonHandle};
    use kingscode_core::NewAuthClient;

    fn ok<T, E: std::fmt::Debug>(result: Result<T, E>) -> T {
        match result {
            Ok(value) => value,
            Err(err) => panic!("unexpected error: {err:?}"),
        }
    }

    #[tokio::test]
    async fn only_a_linked_machine_brings_the_listener_back() {
        let dir = ok(tempfile::tempdir());
        let handle = ok(DaemonHandle::start(
            ok(TcpListener::bind("127.0.0.1:0").await),
            DaemonConfig::new(dir.path().to_path_buf(), "test"),
        )
        .await);
        let state = handle.state();
        assert!(computers::tests::admit_computer(state, "laptop").await);
        resume(state).await;
        assert!(state.peer_listener.0.lock().await.is_none());
        assert!(!has_grant(state, Some("laptop")).await);

        // A machine picks its own ID, so one that looks like a plugin's must still count.
        for (id, environment_id, listens) in [
            ("plugin", plugin_environment_id("plugin"), false),
            ("machine", "mcp-studio".to_string(), true),
            ("linked by hand too", "laptop".to_string(), true),
        ] {
            ok(state
                .store
                .insert_auth_client(NewAuthClient {
                    id: id.into(),
                    label: id.into(),
                    client_surface: "peer".into(),
                    token_hash: crate::auth::sha256_hex(id),
                    scopes_json: json!(["orchestration:read"]).to_string(),
                    peer_environment_id: Some(environment_id),
                    mcp_access_json: None,
                    created_at_ms: crate::now_ms(),
                    expires_at_ms: None,
                })
                .await);
            resume(state).await;
            let running = state.peer_listener.0.lock().await.is_some();
            assert_eq!(running, listens, "{id}");
        }
        assert!(has_grant(state, Some("laptop")).await);
        handle.shutdown().await;
    }
}
