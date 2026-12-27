//! Opt-in MCP grants. Only the connector secret is delivered through OAuth. The
//! peer bearer stays on this machine and cannot be supplied by a relay frame.
use super::*;
use crate::peer_access::{PeerAccess, PeerGrant, PeerWorkspace, plugin_environment_id};
use axum::http::{HeaderMap, header};

const LIFETIME_MS: i64 = 90 * 24 * 60 * 60 * 1000;

fn peer_token(cfg: &Config, secret: &str) -> String {
    mac(&cfg.secret, &format!("kc-mcp-v1:{secret}"))
}

pub(super) async fn invite(
    state: &DaemonState,
    cfg: &mut Config,
    input: &Input,
) -> Result<String, StatusCode> {
    let access = match input.access.as_str() {
        "read-only" => PeerAccess::ReadOnly,
        "approval-required" => PeerAccess::ApprovalRequired,
        _ => return Err(StatusCode::BAD_REQUEST),
    };
    let label = input.label.trim();
    let Ok(projects) = state.store.list_projects().await else {
        return Err(StatusCode::INTERNAL_SERVER_ERROR);
    };
    let ids = &input.project_ids;
    if ids.is_empty()
        || ids.len() > 64
        || label.is_empty()
        || !label_fits(label)
        || ids.iter().collect::<std::collections::HashSet<_>>().len() != ids.len()
        || ids.iter().any(|id| !projects.iter().any(|p| &p.id == id))
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let grant = PeerGrant {
        access,
        project_ids: Some(ids.clone()),
        workspace: PeerWorkspace::WorktreeOnly,
        allow_client_pairing: false,
    };
    let (Ok(secret), Ok(scopes_json), Ok(grant_json)) = (
        generate_random_hex_256(),
        auth::serialize_stored_scopes(&access.scopes()),
        serde_json::to_string(&grant),
    ) else {
        return Err(StatusCode::INTERNAL_SERVER_ERROR);
    };
    let id = uuid::Uuid::new_v4().to_string();
    let now = now_ms();
    let row = NewAuthClient {
        id: id.clone(),
        label: format!("MCP · {label}"),
        client_surface: "peer".into(),
        token_hash: sha256_hex(&peer_token(cfg, &secret)),
        scopes_json,
        peer_environment_id: Some(plugin_environment_id(&id)),
        mcp_access_json: Some(grant_json),
        created_at_ms: now,
        expires_at_ms: Some(now + LIFETIME_MS),
    };
    let body = json!({"environmentId":state.environment_id,"digest":sha256_hex(&secret)});
    if cfg.request("POST", "mcp", Some(body)).await.is_none() {
        return Err(StatusCode::BAD_GATEWAY);
    }
    let Ok(record) = state.store.insert_auth_client(row).await else {
        return Err(StatusCode::INTERNAL_SERVER_ERROR);
    };
    cfg.mcp_clients.push(id);
    state
        .auth
        .publish_access_change(auth::AuthAccessChangeKind::ClientUpserted {
            record,
            connected: false,
        });
    Ok(format!("{}.{}", sha256_hex(&cfg.admin()), secret))
}

pub(super) async fn list(state: &DaemonState, cfg: &mut Config) -> Result<Vec<Value>, StatusCode> {
    if cfg.mcp_clients.is_empty() {
        return Ok(Vec::new());
    }
    let Ok(rows) = state.store.list_active_auth_clients(now_ms()).await else {
        return Err(StatusCode::INTERNAL_SERVER_ERROR);
    };
    let mut clients = Vec::new();
    cfg.mcp_clients.retain(|id| {
        let Some(row) = rows.iter().find(|row| &row.id == id) else {
            return false;
        };
        let Some(grant) = row
            .mcp_access_json
            .as_deref()
            .and_then(PeerGrant::from_stored)
        else {
            return false;
        };
        clients.push(json!({
            "id": id,
            "label": row.label,
            "access": grant.access,
            "projectIds": grant.project_ids,
            "expiresAt": row.expires_at_ms,
        }));
        true
    });
    Ok(clients)
}

pub(super) async fn call(
    state: &Arc<DaemonState>,
    cfg: &Config,
    secret: &str,
    data: &str,
) -> Value {
    let denied = json!({"status":403});
    if !valid_id(secret) || data.len() > 256 * 1024 || cfg.mcp_clients.is_empty() {
        return denied;
    }
    let Ok(value) = format!("Bearer {}", peer_token(cfg, secret)).parse() else {
        return denied;
    };
    let mut headers = HeaderMap::new();
    headers.insert(header::AUTHORIZATION, value);
    let Ok(principal) = crate::peer_access::authenticate_peer(state, &headers).await else {
        return denied;
    };
    if !cfg.mcp_clients.contains(&principal.client_id) {
        return denied;
    }
    let Ok(message) = serde_json::from_str::<Value>(data) else {
        return json!({"status":400});
    };
    crate::mcp::connector_call(state, &principal, message).await
}
