//! Owner-managed Connect enrollment. Only a derived account credential goes to the
//! directory. Each device gets a distinct transport key and each approval a fresh session.
mod mcp;
pub mod preview;
mod tunnel;
use crate::{
    DaemonState,
    auth::{self, AuthContext, generate_random_hex_256, sha256_hex},
    auth_scope::AuthScope,
    now_ms,
};
use axum::{Extension, Json, extract::State, http::StatusCode};
use kingscode_core::NewAuthClient;
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{sync::Mutex, task::JoinHandle};
pub(super) use tunnel::lan;

const STORAGE: &str = "connect.v1";
/// Marks an approved device's session among the other signed-in clients.
const LABEL_PREFIX: &str = "Connect · ";
#[derive(Default)]
pub(super) struct Runtime(Mutex<Option<JoinHandle<()>>>);
impl Runtime {
    pub async fn stop(&self) {
        if let Some(job) = self.0.lock().await.take() {
            job.abort()
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Config {
    origin: String,
    secret: String,
    label: String,
    routes: Vec<String>,
    // device id -> client id. A deleted auth_clients row never re-approves a device.
    grants: HashMap<String, String>,
    #[serde(default)]
    mcp_clients: Vec<String>,
}

fn mac(key: &str, message: &str) -> String {
    hmac::sign(
        &hmac::Key::new(hmac::HMAC_SHA256, key.as_bytes()),
        message.as_bytes(),
    )
    .as_ref()
    .iter()
    .map(|b| format!("{b:02x}"))
    .collect()
}
fn valid_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
fn origin(raw: &str) -> bool {
    url::Url::parse(raw)
        .is_ok_and(|u| u.scheme() == "https" && u.origin().ascii_serialization() == raw)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Device {
    device_id: String,
    label: String,
}
#[derive(Deserialize)]
struct Directory {
    devices: Vec<Device>,
}

impl Config {
    fn admin(&self) -> String {
        mac(&self.secret, "kc-admin-v1")
    }
    fn base(&self) -> String {
        format!("{}/v1/{}", self.origin, sha256_hex(&self.admin()))
    }
    fn key(&self, id: &str) -> String {
        mac(&self.secret, &format!("kc-device-v1:{id}"))
    }
    fn bearer(&self, id: &str) -> String {
        mac(&self.secret, &format!("kc-bearer-v1:{id}"))
    }
    async fn request(&self, method: &str, path: &str, body: Option<Value>) -> Option<Vec<u8>> {
        let Ok(client) = reqwest::Client::builder()
            .timeout(Duration::from_secs(8))
            .redirect(reqwest::redirect::Policy::none())
            .build()
        else {
            return None;
        };
        let Ok(method) = method.parse() else {
            return None;
        };
        let mut req = client
            .request(method, format!("{}/{path}", self.base()))
            .bearer_auth(self.admin());
        if let Some(value) = body {
            req = req
                .header("content-type", "application/json")
                .body(value.to_string())
        }
        let Ok(mut response) = req.send().await else {
            return None;
        };
        if !response.status().is_success() {
            return None;
        }
        let mut bytes = Vec::new();
        while let Ok(chunk) = response.chunk().await {
            let Some(data) = chunk else {
                return Some(bytes);
            };
            if bytes.len() + data.len() > 128 * 1024 {
                return None;
            }
            bytes.extend_from_slice(&data);
        }
        None
    }
    async fn devices(&self) -> Option<Vec<Device>> {
        let bytes = self.request("GET", "devices", None).await;
        bytes
            .and_then(|v| serde_json::from_slice::<Directory>(&v).ok())
            .map(|d| d.devices)
    }
    /// The devices approved here, from local records. The directory knows the rest of the account.
    async fn approved_devices(&self, state: &DaemonState) -> Result<Vec<Device>, StatusCode> {
        let Ok(rows) = state.store.list_active_auth_clients(now_ms()).await else {
            return Err(StatusCode::INTERNAL_SERVER_ERROR);
        };
        Ok(rows
            .iter()
            .filter_map(|row| {
                let label = row.label.strip_prefix(LABEL_PREFIX);
                self.grants
                    .iter()
                    .find(|(_, id)| *id == &row.id)
                    .map(|(device, _)| Device {
                        device_id: device.clone(),
                        label: label.map_or_else(|| row.label.clone(), str::to_owned),
                    })
            })
            .collect())
    }
    async fn revoke(&mut self, state: &DaemonState, device: &str) -> bool {
        if let Some(id) = self.grants.get(device) {
            if !revoke_session(state, id).await {
                return false;
            }
            self.grants.remove(device);
        }
        true
    }
}

async fn revoke_session(state: &DaemonState, id: &str) -> bool {
    let Ok(revoked) = state.store.revoke_auth_client(id, now_ms()).await else {
        return false;
    };
    if revoked {
        state.auth.kick_client(id);
        state
            .auth
            .publish_access_change(auth::AuthAccessChangeKind::ClientRemoved {
                session_id: id.to_owned(),
            });
    }
    true
}

async fn load(state: &DaemonState) -> Result<Option<Config>, StatusCode> {
    match state.store.get_setting_value(STORAGE).await {
        Ok(Some(v)) => serde_json::from_value(v)
            .map(Some)
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR),
        Ok(None) => Ok(None),
        Err(_) => Err(StatusCode::INTERNAL_SERVER_ERROR),
    }
}

fn advertised_routes(state: &DaemonState, cfg: &Config) -> Vec<String> {
    let mut routes = cfg.routes.clone();
    for endpoint in
        crate::exposure::build_advertised_endpoints(&state.exposure.policy(), &state.machine_kind)
    {
        let url = endpoint.http_base_url.trim_end_matches('/');
        if endpoint.status == "available"
            && (origin(url) || endpoint.reachability == "lan")
            && !routes.iter().any(|r| r == url)
        {
            routes.push(url.to_owned());
        }
    }
    routes
}

fn launch(state: &Arc<DaemonState>, cfg: Config) -> JoinHandle<()> {
    let state = state.clone();
    tokio::spawn(async move {
        let supervise = async {
            let mut delay = 1;
            loop {
                let start = std::time::Instant::now();
                if !tunnel::run(&state, &cfg).await {
                    break;
                }
                if start.elapsed().as_secs() > 60 {
                    delay = 1
                }
                tokio::time::sleep(Duration::from_secs(delay)).await;
                delay = (delay * 2).min(30);
            }
        };
        let reconcile = async {
            loop {
                if !cfg.grants.is_empty()
                    && let Some(devices) = cfg.devices().await
                {
                    for (device, id) in &cfg.grants {
                        if !devices.iter().any(|d| &d.device_id == device) {
                            let _ = revoke_session(&state, id).await;
                        }
                    }
                }
                tokio::time::sleep(Duration::from_secs(30)).await;
            }
        };
        tokio::join!(supervise, reconcile);
    })
}

pub(super) async fn resume(state: &Arc<DaemonState>) {
    if let Ok(Some(cfg)) = load(state).await {
        *state.connect.0.lock().await = Some(launch(state, cfg))
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(super) struct Input {
    action: String,
    origin: String,
    label: String,
    secret: Option<String>,
    routes: Vec<String>,
    device_id: String,
    access: String,
    project_ids: Vec<String>,
}

pub(super) async fn manage(
    State(state): State<Arc<DaemonState>>,
    Extension(ctx): Extension<AuthContext>,
    Json(input): Json<Input>,
) -> Result<Json<Value>, StatusCode> {
    if !ctx.is_owner() {
        return Err(StatusCode::FORBIDDEN);
    }
    let mut job = state.connect.0.lock().await;
    let Ok(existing) = load(&state).await else {
        return Err(StatusCode::INTERNAL_SERVER_ERROR);
    };
    let action = input.action.as_str();
    let bad = StatusCode::BAD_REQUEST;
    let unavailable = StatusCode::BAD_GATEWAY;
    let internal = StatusCode::INTERNAL_SERVER_ERROR;
    let mut out = serde_json::Map::new();
    out.insert("enabled".into(), Value::Bool(true));
    let label = input.label.trim();
    let mut cfg = match (action, existing) {
        ("enable", None)
            if origin(&input.origin)
                && !label.is_empty()
                && label.len() <= 100
                && input.routes.len() <= 12
                && input.routes.iter().all(|s| origin(s)) =>
        {
            let secret = match input.secret.clone() {
                Some(s) if valid_id(&s) => s,
                None => match generate_random_hex_256() {
                    Ok(s) => s,
                    Err(_) => return Err(internal),
                },
                _ => return Err(bad),
            };
            out.insert("secret".into(), json!(secret));
            Config {
                origin: input.origin.clone(),
                secret,
                label: label.into(),
                routes: input.routes.clone(),
                grants: HashMap::new(),
                mcp_clients: Vec::new(),
            }
        }
        ("enable", _) => return Err(bad),
        ("status", None) => return Ok(Json(json!({"enabled":false}))),
        (_, Some(cfg)) => cfg,
        _ => return Err(bad),
    };
    let device = input.device_id.clone();
    if action == "disable" {
        for id in &cfg.mcp_clients {
            if !revoke_session(&state, id).await {
                return Err(internal);
            }
        }
        for id in cfg.grants.keys().cloned().collect::<Vec<_>>() {
            if !cfg.revoke(&state, &id).await {
                return Err(internal);
            }
        }
        if state.store.set_setting_value(STORAGE, None).await.is_err() {
            return Err(internal);
        }
        if let Some(task) = job.take() {
            task.abort()
        }
        let _ = cfg
            .request(
                "DELETE",
                &format!("machines/{}", state.environment_id),
                None,
            )
            .await;
        return Ok(Json(json!({"enabled":false})));
    }
    if matches!(action, "approve" | "remove" | "revoke") && !valid_id(&device) {
        return Err(bad);
    }
    if action == "remove"
        && cfg
            .request("DELETE", &format!("devices/{device}"), None)
            .await
            .is_none()
    {
        return Err(unavailable);
    }
    // Local revocation must take effect even if the directory cannot be reached.
    if matches!(action, "revoke" | "remove") && !cfg.revoke(&state, &device).await {
        return Err(internal);
    }
    if action == "mcp-revoke" {
        if !cfg.mcp_clients.contains(&device) {
            return Err(bad);
        }
        if !revoke_session(&state, &device).await {
            return Err(internal);
        }
        cfg.mcp_clients.retain(|id| id != &device);
    }
    let directory = cfg.devices().await;
    out.insert("reachable".into(), json!(directory.is_some()));
    // Direct connections outlive an outage, so the owner must still see and revoke them.
    let devices = match directory {
        Some(list) => list,
        None if matches!(action, "status" | "revoke" | "remove" | "mcp-revoke") => {
            match cfg.approved_devices(&state).await {
                Ok(list) => list,
                Err(err) => return Err(err),
            }
        }
        None => return Err(unavailable),
    };
    match action {
        "mcp-invite" => {
            let code = match mcp::invite(&state, &mut cfg, &input).await {
                Ok(code) => code,
                Err(err) => return Err(err),
            };
            out.insert("mcpCode".into(), json!(code));
        }
        "mcp-revoke" => {}
        "invite" if !label.is_empty() && label.len() <= 100 => {
            let Ok(token) = generate_random_hex_256() else {
                return Err(internal);
            };
            let id = sha256_hex(&token);
            if cfg
                .request(
                    "POST",
                    "devices",
                    Some(json!({"deviceId":id,"label":label})),
                )
                .await
                .is_none()
            {
                return Err(unavailable);
            }
            out.insert("link".into(),json!({"origin":cfg.origin,"account":sha256_hex(&cfg.admin()),"token":token,"key":cfg.key(&id)}));
        }
        "approve" => {
            let Some(target) = devices.iter().find(|d| d.device_id == device) else {
                return Err(bad);
            };
            if !cfg.revoke(&state, &device).await {
                return Err(internal);
            }
            let id = uuid::Uuid::new_v4().to_string();
            let Ok(scopes_json) = auth::serialize_stored_scopes(&AuthScope::PAIRING_DEFAULT) else {
                return Err(internal);
            };
            let client = NewAuthClient {
                id: id.clone(),
                label: format!("{LABEL_PREFIX}{}", target.label),
                client_surface: "connect".into(),
                token_hash: sha256_hex(&cfg.bearer(&id)),
                scopes_json,
                peer_environment_id: None,
                mcp_access_json: None,
                created_at_ms: now_ms(),
                expires_at_ms: None,
            };
            let Ok(record) = state.store.insert_auth_client(client).await else {
                return Err(internal);
            };
            state
                .auth
                .publish_access_change(auth::AuthAccessChangeKind::ClientUpserted {
                    record,
                    connected: false,
                });
            cfg.grants.insert(device, id);
        }
        "revoke" | "remove" | "status" | "enable" => {}
        _ => return Err(bad),
    }
    let clients = match mcp::list(&state, &mut cfg).await {
        Ok(rows) => rows,
        Err(err) => return Err(err),
    };
    out.insert("mcpClients".into(), json!(clients));
    if !matches!(action, "status" | "invite") {
        if state
            .store
            .set_setting_value(STORAGE, Some(&json!(cfg)))
            .await
            .is_err()
        {
            return Err(internal);
        }
        if let Some(task) = job.take() {
            task.abort()
        }
        *job = Some(launch(&state, cfg.clone()));
    }
    let mut rows = vec![];
    for d in devices {
        // A failed lookup must not hide Revoke for a device that may still have access.
        let approved = if let Some(id) = cfg.grants.get(&d.device_id) {
            !matches!(
                state
                    .store
                    .find_active_auth_client_by_id(id, now_ms())
                    .await,
                Ok(None)
            )
        } else {
            false
        };
        rows.push(json!({"deviceId":d.device_id,"label":d.label,"approved":approved}));
    }
    out.insert("devices".into(), json!(rows));
    out.insert("origin".into(), json!(cfg.origin));
    out.insert("label".into(), json!(cfg.label));
    out.insert("routes".into(), json!(cfg.routes));
    Ok(Json(Value::Object(out)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{DaemonConfig, DaemonHandle};

    fn ok<T, E: std::fmt::Debug>(result: Result<T, E>) -> T {
        match result {
            Ok(value) => value,
            Err(err) => panic!("unexpected error: {err:?}"),
        }
    }
    async fn send(
        state: &Arc<DaemonState>,
        action: &str,
        device_id: &str,
    ) -> Result<Value, StatusCode> {
        let input = Input {
            action: action.into(),
            label: "New device".into(),
            device_id: device_id.into(),
            ..Input::default()
        };
        manage(
            State(state.clone()),
            Extension(AuthContext::owner()),
            Json(input),
        )
        .await
        .map(|Json(value)| value)
    }

    #[tokio::test]
    async fn approved_devices_stay_listed_and_revocable_while_the_directory_is_down() {
        let dir = ok(tempfile::tempdir());
        let handle = ok(DaemonHandle::start(
            ok(tokio::net::TcpListener::bind("127.0.0.1:0").await),
            DaemonConfig::new(dir.path().to_path_buf(), "test"),
        )
        .await);
        let state = handle.state();
        // Drops every connection, so requests to the directory fail at once.
        let directory = ok(tokio::net::TcpListener::bind("127.0.0.1:0").await);
        let origin = format!("https://{}", ok(directory.local_addr()));
        let refusing = tokio::spawn(async move { while directory.accept().await.is_ok() {} });

        let (phone, laptop) = ("a".repeat(64), "b".repeat(64));
        let cfg = Config {
            origin,
            secret: "c".repeat(64),
            label: "Studio".into(),
            routes: vec![],
            grants: HashMap::from([
                (phone.clone(), "phone-session".into()),
                (laptop.clone(), "laptop-session".into()),
            ]),
            mcp_clients: vec![],
        };
        for (id, label, created_at_ms) in [
            ("phone-session", "Phone", 2),
            ("laptop-session", "Laptop", 1),
        ] {
            ok(state
                .store
                .insert_auth_client(NewAuthClient {
                    id: id.into(),
                    label: format!("{LABEL_PREFIX}{label}"),
                    client_surface: "connect".into(),
                    token_hash: sha256_hex(&cfg.bearer(id)),
                    scopes_json: ok(auth::serialize_stored_scopes(&AuthScope::PAIRING_DEFAULT)),
                    peer_environment_id: None,
                    mcp_access_json: None,
                    created_at_ms,
                    expires_at_ms: None,
                })
                .await);
        }
        ok(state
            .store
            .set_setting_value(STORAGE, Some(&json!(cfg)))
            .await);

        let laptop_row = json!({"deviceId":laptop,"label":"Laptop","approved":true});
        let status = ok(send(state, "status", "").await);
        assert_eq!(status.get("reachable"), Some(&json!(false)));
        assert_eq!(
            status.get("devices"),
            Some(&json!([{"deviceId":phone,"label":"Phone","approved":true}, laptop_row]))
        );

        // Revoking one device leaves the other listed and signed in.
        let revoked = ok(send(state, "revoke", &phone).await);
        assert_eq!(revoked.get("devices"), Some(&json!([laptop_row])));
        for (id, active) in [("phone-session", false), ("laptop-session", true)] {
            let session = ok(state
                .store
                .find_active_auth_client_by_id(id, now_ms())
                .await);
            assert_eq!(session.is_some(), active, "{id}");
        }

        // Anything that needs the account still reports the outage.
        for action in ["invite", "approve", "remove"] {
            assert_eq!(
                send(state, action, &laptop).await,
                Err(StatusCode::BAD_GATEWAY),
                "{action}"
            );
        }
        refusing.abort();
        handle.shutdown().await;
    }
}
