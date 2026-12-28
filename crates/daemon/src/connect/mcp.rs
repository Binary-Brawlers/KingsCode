//! Opt-in MCP grants. Only the connector secret is delivered through OAuth. The
//! peer bearer stays on this machine and cannot be supplied by a relay frame.
use super::*;
use crate::peer_access::{
    MachineShare, NO_LOCAL_PROJECT, PeerAccess, PeerGrant, PeerWorkspace, plugin_environment_id,
};
use axum::http::{HeaderMap, header};

const LIFETIME_MS: i64 = 90 * 24 * 60 * 60 * 1000;
/// Most other machines one assistant connection may use.
const MAX_SHARED_MACHINES: usize = 16;
const MAX_PROJECTS: usize = 64;

/// The other machines whose projects an assistant connection may be given: those this machine
/// holds an active link to. The owner's own links only, so no other user's machine can be named.
pub(super) async fn shareable_machines(state: &DaemonState) -> Vec<Value> {
    let Ok(links) = state.store.list_peer_links().await else {
        return Vec::new();
    };
    let now = now_ms();
    links
        .iter()
        .filter(|link| link.expires_at_ms > now && link.environment_id != state.environment_id)
        .map(|link| json!({"environmentId": link.environment_id, "label": link.label}))
        .collect()
}

/// The projects on each linked machine, for choosing what an assistant connection may use. A
/// machine that does not answer is listed with `online: false` and no projects.
pub(super) async fn shareable_projects(state: &Arc<DaemonState>) -> Vec<Value> {
    let machines = shareable_machines(state).await;
    let ids: Vec<String> = machines
        .iter()
        .filter_map(|machine| machine.get("environmentId").and_then(Value::as_str))
        .map(str::to_string)
        .collect();
    let answers =
        futures_util::future::join_all(ids.iter().map(|id| machine_projects(state, id))).await;
    machines
        .into_iter()
        .zip(answers)
        .map(|(mut machine, projects)| {
            if let Some(fields) = machine.as_object_mut() {
                fields.insert("online".into(), json!(projects.is_some()));
                let projects = match projects {
                    Some(projects) => projects,
                    None => Vec::new(),
                };
                fields.insert("projects".into(), json!(projects));
            }
            machine
        })
        .collect()
}

/// One linked machine's projects as `{id, name}`; `None` when it did not answer.
async fn machine_projects(state: &Arc<DaemonState>, environment_id: &str) -> Option<Vec<Value>> {
    let call =
        crate::peer_links::call_peer_mcp(state, environment_id, "project_list", json!({}), None);
    let value = match tokio::time::timeout(Duration::from_secs(15), call).await {
        Ok(Ok(value)) => value,
        _ => return None,
    };
    let Some(rows) = value.get("projects").and_then(Value::as_array) else {
        return None;
    };
    Some(
        rows.iter()
            .filter_map(|row| match (row.get("projectId"), row.get("name")) {
                (Some(id), Some(name)) if id.is_string() && name.is_string() => {
                    Some(json!({"id": id, "name": name}))
                }
                _ => None,
            })
            .collect(),
    )
}

/// Checks the other machines' projects asked for at invite time. Each machine must be one this
/// machine is linked to, listed once, with one to 64 distinct, well-formed project IDs. Whether
/// those projects exist is only known once the machine answers, so an unknown ID simply matches
/// nothing later.
async fn valid_shares(state: &DaemonState, shares: &[MachineShare]) -> bool {
    if shares.len() > MAX_SHARED_MACHINES {
        return false;
    }
    let linked = shareable_machines(state).await;
    let mut seen = std::collections::HashSet::new();
    shares.iter().all(|share| {
        let ids = &share.project_ids;
        seen.insert(share.environment_id.as_str())
            && linked.iter().any(|link| {
                link.get("environmentId").and_then(Value::as_str)
                    == Some(share.environment_id.as_str())
            })
            && !ids.is_empty()
            && ids.len() <= MAX_PROJECTS
            && ids.iter().collect::<std::collections::HashSet<_>>().len() == ids.len()
            && ids.iter().all(|id| {
                !id.is_empty() && id.len() <= 128 && id.trim() == id && id != NO_LOCAL_PROJECT
            })
    })
}

fn peer_token(cfg: &Config, secret: &str) -> String {
    mac(&cfg.secret, &format!("kc-mcp-v1:{secret}"))
}

pub(super) async fn invite(
    state: &DaemonState,
    cfg: &mut Config,
    input: &Input,
) -> Result<String, StatusCode> {
    // The access level is the highest permission mode threads started or steered through this
    // connection may use. Adding projects is never possible because the grant names projects.
    let access = match PeerAccess::parse(&input.access) {
        Some(access) => access,
        None => return Err(StatusCode::BAD_REQUEST),
    };
    let label = input.label.trim();
    let Ok(projects) = state.store.list_projects().await else {
        return Err(StatusCode::INTERNAL_SERVER_ERROR);
    };
    let ids = &input.project_ids;
    if (ids.is_empty() && input.machines.is_empty())
        || ids.len() > MAX_PROJECTS
        || label.is_empty()
        || !label_fits(label)
        || ids.iter().collect::<std::collections::HashSet<_>>().len() != ids.len()
        || ids.iter().any(|id| !projects.iter().any(|p| &p.id == id))
        || !valid_shares(state, &input.machines).await
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    // A grant's project list may not be empty, so one that shares only other machines' projects
    // names a project that cannot exist.
    let local_ids = if ids.is_empty() {
        vec![NO_LOCAL_PROJECT.to_string()]
    } else {
        ids.clone()
    };
    let grant = PeerGrant {
        access,
        project_ids: Some(local_ids),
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
    if !input.machines.is_empty() {
        cfg.mcp_machines.insert(id.clone(), input.machines.clone());
    }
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
        let project_ids: Vec<&String> = match &grant.project_ids {
            Some(ids) => ids.iter().filter(|id| *id != NO_LOCAL_PROJECT).collect(),
            None => Vec::new(),
        };
        let machines = match cfg.mcp_machines.get(id) {
            Some(machines) => machines.clone(),
            None => Vec::new(),
        };
        clients.push(json!({
            "id": id,
            "label": row.label,
            "access": grant.access,
            "projectIds": project_ids,
            "machines": machines,
            "expiresAt": row.expires_at_ms,
        }));
        true
    });
    let clients_left = cfg.mcp_clients.clone();
    cfg.mcp_machines.retain(|id, _| clients_left.contains(id));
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
    let machines: &[MachineShare] = match cfg.mcp_machines.get(&principal.client_id) {
        Some(machines) => machines,
        None => &[],
    };
    crate::mcp::connector_call(state, &principal, machines, message).await
}
