//! Owner-managed Connect enrollment. Only a derived account credential goes to the
//! directory. Each device gets a distinct transport key and each approval a fresh session.
pub(crate) mod computers;
mod mcp;
mod pairing;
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
use kingscode_protocol::CloudSignInResult;
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};
use tokio::{sync::Mutex, task::JoinHandle};
pub(super) use tunnel::lan;

const STORAGE: &str = "connect.v1";
/// The secret of an account this computer asked for without yet hearing back.
const CLAIM: &str = "connect.claim.v1";
/// Marks an approved device's session among the other signed-in clients.
const LABEL_PREFIX: &str = "Connect · ";
/// The relay for people who sign in with KingsCode Cloud.
pub const DEFAULT_ORIGIN: &str = "https://connect.kingscode.dev";

pub(super) struct Runtime {
    job: Mutex<Option<JoinHandle<()>>>,
    origin: String,
    requests: pairing::Requests,
    joining: parking_lot::Mutex<Option<pairing::Joining>>,
    /// Held while the sessions of the account's other computers change.
    sessions: Mutex<()>,
}
impl Runtime {
    pub fn new(origin: String) -> Self {
        Self {
            job: Mutex::default(),
            origin,
            requests: pairing::Requests::default(),
            joining: parking_lot::Mutex::default(),
            sessions: Mutex::default(),
        }
    }
    pub async fn stop(&self) {
        self.joining.lock().take();
        if let Some(job) = self.job.lock().await.take() {
            job.abort()
        }
    }
}

#[derive(Serialize, Deserialize)]
struct Claim {
    origin: String,
    /// Fingerprint of the Cloud session that asked, so another user never gets this account.
    session: String,
    secret: String,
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
    /// Assistant connection (client id) -> projects on the account's other machines it may use
    /// through this one. A connection with no entry reaches only this machine.
    #[serde(default)]
    mcp_machines: HashMap<String, Vec<crate::peer_access::MachineShare>>,
    /// Joined by signing in with KingsCode Cloud. A device then only gets its key once a computer
    /// on the account accepted it, so holding the key is enough for all the others.
    #[serde(default)]
    cloud: bool,
    /// Devices revoked on this computer alone. Their key must not let them back in.
    #[serde(default)]
    denied: Vec<String>,
}

fn http_client() -> Option<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()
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
/// Counted as the relay and the settings page do, so a name accepted here is accepted there.
fn label_fits(label: &str) -> bool {
    label.encode_utf16().count() <= 100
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
    /// Deterministic client token for a computer's own desktop app so it never registers as a
    /// duplicate user-visible device alongside the computer itself.
    pub(super) fn desktop_token(&self, environment_id: &str) -> String {
        mac(&self.secret, &format!("kc-desktop-v1:{environment_id}"))
    }
    pub(super) fn desktop_device(&self, environment_id: &str) -> String {
        sha256_hex(&self.desktop_token(environment_id))
    }
    /// Internal desktop-app device IDs belonging to computers on this account, hidden from the
    /// user-facing devices list so computers never show up twice.
    async fn hidden_desktop_devices(
        &self,
        state: &DaemonState,
        machines: Option<&[pairing::Machine]>,
    ) -> HashSet<String> {
        let mut hidden = HashSet::new();
        hidden.insert(self.desktop_device(&state.environment_id));
        if let Some(list) = machines {
            for machine in list {
                hidden.insert(self.desktop_device(&machine.environment_id));
            }
        }
        if let Ok(links) = state.store.list_peer_links().await {
            for link in links {
                hidden.insert(self.desktop_device(&link.environment_id));
            }
        }
        hidden
    }
    async fn send(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> Option<reqwest::Response> {
        let Some(client) = http_client() else {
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
        req.send().await.ok()
    }
    async fn request(&self, method: &str, path: &str, body: Option<Value>) -> Option<Vec<u8>> {
        let Some(mut response) = self.send(method, path, body).await else {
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
            .map(|mut d| {
                // Not a device the owner could approve or remove.
                let computers = self.computers_device();
                d.devices.retain(|device| device.device_id != computers);
                d.devices
            })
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
    /// Whether the owner started another account in place of this one. The relay says so
    /// explicitly, so an outage or a misconfigured relay never ends anyone's access.
    async fn replaced(&self) -> bool {
        let response = self.send("GET", "devices", None).await;
        self.cloud && response.is_some_and(|r| r.status() == StatusCode::GONE)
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
    /// Gives a device a fresh session on this computer.
    async fn grant(
        &mut self,
        state: &DaemonState,
        device: &str,
        label: &str,
    ) -> Result<(), StatusCode> {
        let internal = StatusCode::INTERNAL_SERVER_ERROR;
        if !self.revoke(state, device).await {
            return Err(internal);
        }
        let id = uuid::Uuid::new_v4().to_string();
        let Ok(scopes_json) = auth::serialize_stored_scopes(&AuthScope::PAIRING_DEFAULT) else {
            return Err(internal);
        };
        let client = NewAuthClient {
            id: id.clone(),
            label: format!("{LABEL_PREFIX}{label}"),
            client_surface: "connect".into(),
            token_hash: sha256_hex(&self.bearer(&id)),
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
        self.denied.retain(|denied| denied != device);
        self.grants.insert(device.to_owned(), id);
        Ok(())
    }
}

/// Grants a device that another computer on the account accepted (or another account computer's
/// own desktop app). It runs apart from the stream that proved the device's key, because saving
/// the grant restarts that stream's connection.
fn accept_known_device(state: &Arc<DaemonState>, device: &str) {
    let (state, device) = (state.clone(), device.to_owned());
    tokio::spawn(async move {
        let mut job = state.connect.job.lock().await;
        let Ok(Some(mut cfg)) = load(&state).await else {
            return;
        };
        if device == cfg.desktop_device(&state.environment_id)
            || cfg.grants.contains_key(&device)
            || cfg.denied.contains(&device)
        {
            return;
        }
        // A device removed from the account still has its key, but is no longer listed.
        let Some(devices) = cfg.devices().await else {
            return;
        };
        let Some(known) = devices.iter().find(|d| d.device_id == device) else {
            return;
        };
        if !cfg.cloud {
            let is_other_computer_desktop = cfg.machines().await.is_some_and(|machines| {
                machines.iter().any(|machine| {
                    machine.environment_id != state.environment_id
                        && cfg.desktop_device(&machine.environment_id) == device
                })
            });
            if !is_other_computer_desktop {
                return;
            }
        }
        if cfg.grant(&state, &device, &known.label).await.is_ok() {
            let _ = save(&state, &cfg, &mut job).await;
        }
    });
}

/// Stores the account and reconnects with it.
async fn save(
    state: &Arc<DaemonState>,
    cfg: &Config,
    job: &mut Option<JoinHandle<()>>,
) -> Result<(), StatusCode> {
    if state
        .store
        .set_setting_value(STORAGE, Some(&json!(cfg)))
        .await
        .is_err()
    {
        return Err(StatusCode::INTERNAL_SERVER_ERROR);
    }
    let _ = state.store.set_setting_value(CLAIM, None).await;
    if let Some(task) = job.take() {
        task.abort()
    }
    *job = Some(launch(state, cfg.clone()));
    Ok(())
}

enum Joined {
    /// The first computer creates the account.
    Created(Config),
    /// Others are on it already, and one of them has to accept this computer.
    Asked(pairing::Joining),
}

#[derive(Deserialize)]
struct JoinAnswer {
    account: String,
    claimed: bool,
    machines: Vec<pairing::Machine>,
}

/// Registers this desktop app as a waiting device on the signed-in Cloud user's Connect account,
/// without turning this computer into a shared host.
async fn join_device_with_cloud(state: &DaemonState, label: &str) -> Result<Value, String> {
    const UNREACHABLE: &str = "Could not reach KingsCode Connect. Try again.";
    let (Ok(token), Some(client)) = (generate_random_hex_256(), http_client()) else {
        return Err("KingsCode could not create keys for KingsCode Connect.".into());
    };
    let ticket = match state.cloud.connect_ticket().await {
        Ok((ticket, _)) => ticket,
        Err(message) => return Err(message),
    };
    let origin = state.connect.origin.clone();
    let body = json!({
        "deviceId": sha256_hex(&token),
        "label": label,
    });
    let sent = client
        .post(format!("{origin}/v1/cloud/join"))
        .bearer_auth(ticket)
        .header("content-type", "application/json")
        .body(body.to_string())
        .send()
        .await;
    let response = match sent {
        Ok(response) => response,
        Err(_) => return Err(UNREACHABLE.into()),
    };
    let status = response.status();
    let Ok(bytes) = response.bytes().await else {
        return Err(UNREACHABLE.into());
    };
    if status == StatusCode::NOT_FOUND {
        let code = serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|v| v.get("error").and_then(Value::as_str).map(str::to_owned));
        if code.as_deref() == Some("no_account") {
            return Err(
                "No computer is on this account yet. On your computer, open KingsCode → Settings → Environments and turn on KingsCode Connect."
                    .into(),
            );
        }
        return Err("This KingsCode Connect service does not support signing in.".into());
    }
    if !status.is_success() {
        return Err(UNREACHABLE.into());
    }
    match serde_json::from_slice::<JoinAnswer>(&bytes) {
        Ok(answer) if valid_id(&answer.account) => Ok(json!({
            "origin": origin,
            "account": answer.account,
            "token": token,
            "label": label,
            "machines": answer.machines,
        })),
        _ => Err(UNREACHABLE.into()),
    }
}

/// The secret to create an account with. It is kept until the outcome is known, because the relay
/// may create the account and its answer still get lost. A retry then continues that account.
async fn claim_secret(state: &DaemonState, session: String) -> Option<String> {
    let origin = state.connect.origin.clone();
    let Ok(stored) = state.store.get_setting_value(CLAIM).await else {
        return None;
    };
    if let Some(claim) = stored.and_then(|v| serde_json::from_value::<Claim>(v).ok())
        && claim.origin == origin
        && claim.session == session
        && valid_id(&claim.secret)
    {
        return Some(claim.secret);
    }
    let Ok(secret) = generate_random_hex_256() else {
        return None;
    };
    let claim = Claim {
        origin,
        session,
        secret,
    };
    match state
        .store
        .set_setting_value(CLAIM, Some(&json!(claim)))
        .await
    {
        Ok(_) => Some(claim.secret),
        Err(_) => None,
    }
}

/// Joins the account of the KingsCode Cloud user signed in here. Errors are shown as they are.
async fn join_with_cloud(
    state: &DaemonState,
    label: &str,
    replace: bool,
) -> Result<Joined, String> {
    const UNREACHABLE: &str = "Could not reach KingsCode Connect. Try again.";
    const NO_KEYS: &str = "KingsCode could not create keys for KingsCode Connect.";
    let (Ok(token), Some(client)) = (generate_random_hex_256(), http_client()) else {
        return Err(NO_KEYS.into());
    };
    let (ticket, session) = match state.cloud.connect_ticket().await {
        Ok(issued) => issued,
        Err(message) => return Err(message),
    };
    let Some(secret) = claim_secret(state, session).await else {
        return Err(NO_KEYS.into());
    };
    let cfg = Config {
        origin: state.connect.origin.clone(),
        secret,
        label: label.into(),
        routes: Vec::new(),
        grants: HashMap::new(),
        mcp_clients: Vec::new(),
        mcp_machines: HashMap::new(),
        cloud: true,
        denied: Vec::new(),
    };
    let body = json!({
        "deviceId":sha256_hex(&token),
        "label":label,
        "admin":cfg.admin(),
        "machine":tunnel::machine_header(state, label),
        "replace":replace,
    });
    let sent = client
        .post(format!("{}/v1/cloud/join", cfg.origin))
        .bearer_auth(ticket)
        .header("content-type", "application/json")
        .body(body.to_string())
        .send()
        .await;
    let response = match sent {
        Ok(response) if response.status().is_success() => response,
        Ok(response) if response.status() == StatusCode::NOT_FOUND => {
            return Err("This KingsCode Connect service does not support signing in.".into());
        }
        _ => return Err(UNREACHABLE.into()),
    };
    let Ok(answer) = response.bytes().await else {
        return Err(UNREACHABLE.into());
    };
    match serde_json::from_slice::<JoinAnswer>(&answer) {
        Ok(answer) if answer.claimed => Ok(Joined::Created(cfg)),
        Ok(answer) if valid_id(&answer.account) => {
            // The user's account is another one, so this secret was never used.
            let _ = state.store.set_setting_value(CLAIM, None).await;
            Ok(Joined::Asked(pairing::Joining::start(
                pairing::Newcomer {
                    origin: cfg.origin,
                    account: answer.account,
                    token,
                    label: label.into(),
                },
                answer.machines,
            )))
        }
        _ => Err(UNREACHABLE.into()),
    }
}

/// What to show while this computer is not on an account.
fn off_status(state: &DaemonState, error: Option<String>) -> Value {
    let joining = state.connect.joining.lock();
    json!({
        "enabled":false,
        "signedIn":state.cloud.status().signed_in,
        "joining":joining.as_ref().map(pairing::Joining::list),
        "error":error,
    })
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
                if !cfg.grants.is_empty() {
                    let devices = match cfg.devices().await {
                        None if cfg.replaced().await => Some(vec![]),
                        devices => devices,
                    };
                    for (device, id) in &cfg.grants {
                        if devices
                            .as_ref()
                            .is_some_and(|list| !list.iter().any(|d| &d.device_id == device))
                        {
                            let _ = revoke_session(&state, id).await;
                        }
                    }
                }
                computers::sync(&state, &cfg).await;
                tokio::time::sleep(Duration::from_secs(30)).await;
            }
        };
        tokio::join!(supervise, reconcile);
    })
}

pub(super) async fn resume(state: &Arc<DaemonState>) {
    if let Ok(Some(cfg)) = load(state).await {
        *state.connect.job.lock().await = Some(launch(state, cfg))
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(super) struct Input {
    action: String,
    origin: String,
    label: String,
    email: String,
    secret: Option<String>,
    routes: Vec<String>,
    device_id: String,
    access: String,
    project_ids: Vec<String>,
    /// Projects on other machines to share with an assistant, for `mcp-invite`.
    machines: Vec<crate::peer_access::MachineShare>,
    /// The code the owner compared, or a sign-in code.
    code: String,
    attempt_id: String,
    replace: bool,
}

/// Signing in to KingsCode Cloud from a terminal, for computers without the desktop app.
async fn sign_in(state: &DaemonState, input: &Input) -> Value {
    let result = match input.action.as_str() {
        "cloud-sign-in" => {
            return match state.cloud.sign_in_github().await {
                Ok(started) => json!({"enabled":false,"started":started}),
                Err(message) => json!({"enabled":false,"error":message}),
            };
        }
        "cloud-email-start" => {
            return match state.cloud.sign_in_email(&input.email).await {
                Ok(started) => json!({"enabled":false,"started":started}),
                Err(message) => json!({"enabled":false,"error":message}),
            };
        }
        "cloud-email-verify" => {
            state
                .cloud
                .verify_email(&input.attempt_id, &input.code)
                .await
        }
        "cloud-poll" => state.cloud.poll(&input.attempt_id).await,
        _ => {
            state
                .cloud
                .verify_two_factor(&input.attempt_id, &input.code)
                .await
        }
    };
    // No code can finish an expired attempt, so the terminal must stop asking for one.
    let expired = matches!(
        &result,
        CloudSignInResult::Failed { message } if message == crate::cloud::EXPIRED
    );
    json!({"enabled":false,"result":result,"expired":expired})
}

pub(super) async fn manage(
    State(state): State<Arc<DaemonState>>,
    Extension(ctx): Extension<AuthContext>,
    Json(input): Json<Input>,
) -> Result<Json<Value>, StatusCode> {
    if !ctx.is_owner() {
        return Err(StatusCode::FORBIDDEN);
    }
    if matches!(
        input.action.as_str(),
        "cloud-sign-in"
            | "cloud-email-start"
            | "cloud-email-verify"
            | "cloud-poll"
            | "cloud-verify"
    ) {
        return Ok(Json(sign_in(&state, &input).await));
    }
    if input.action == "mcp-projects" {
        return match state.store.list_projects().await {
            Ok(rows) => {
                let projects: Vec<Value> = rows
                    .iter()
                    .map(|p| json!({"id":p.id,"name":p.name}))
                    .collect();
                let machines = mcp::shareable_projects(&state).await;
                Ok(Json(json!({ "projects": projects, "machines": machines })))
            }
            Err(_) => Err(StatusCode::INTERNAL_SERVER_ERROR),
        };
    }
    if input.action == "cloud-join" {
        let label = input.label.trim();
        let label = if label.is_empty() {
            state.environment_label.as_str()
        } else {
            label
        };
        if !label_fits(label) || label.chars().any(char::is_control) {
            return Err(StatusCode::BAD_REQUEST);
        }
        return match join_device_with_cloud(&state, label).await {
            Ok(join) => Ok(Json(json!({"enabled":false,"join":join}))),
            Err(message) => Ok(Json(json!({"enabled":false,"error":message}))),
        };
    }
    let mut job = state.connect.job.lock().await;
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
                && label_fits(label)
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
                mcp_machines: HashMap::new(),
                cloud: false,
                denied: Vec::new(),
            }
        }
        ("enable", _) => return Err(bad),
        ("cloud-enable", None) if label_fits(label) && !label.chars().any(char::is_control) => {
            state.connect.joining.lock().take();
            let label = if label.is_empty() {
                state.environment_label.as_str()
            } else {
                label
            };
            match join_with_cloud(&state, label, input.replace).await {
                Ok(Joined::Created(cfg)) => cfg,
                Ok(Joined::Asked(joining)) => {
                    *state.connect.joining.lock() = Some(joining);
                    return Ok(Json(off_status(&state, None)));
                }
                Err(message) => return Ok(Json(off_status(&state, Some(message)))),
            }
        }
        ("cloud-confirm", None) => {
            let joined = state.connect.joining.lock().as_ref().and_then(|joining| {
                joining
                    .confirm(&input.device_id, &input.code)
                    .map(|secret| Config {
                        origin: joining.origin.clone(),
                        secret,
                        label: joining.label.clone(),
                        routes: Vec::new(),
                        grants: HashMap::new(),
                        mcp_clients: Vec::new(),
                        mcp_machines: HashMap::new(),
                        cloud: true,
                        denied: Vec::new(),
                    })
            });
            match joined {
                Some(cfg) => cfg,
                None => return Err(StatusCode::CONFLICT),
            }
        }
        ("cloud-cancel", None) => {
            state.connect.joining.lock().take();
            return Ok(Json(off_status(&state, None)));
        }
        ("status", None) => return Ok(Json(off_status(&state, None))),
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
        if let Some(task) = job.take() {
            task.abort();
            // Until it has stopped, it could still link the computers forgotten below.
            let _ = task.await;
        }
        if !computers::clear(&state, &cfg).await
            || state.store.set_setting_value(STORAGE, None).await.is_err()
        {
            *job = Some(launch(&state, cfg));
            return Err(internal);
        }
        let _ = cfg
            .request(
                "DELETE",
                &format!("devices/{}", cfg.desktop_device(&state.environment_id)),
                None,
            )
            .await;
        let _ = cfg
            .request(
                "DELETE",
                &format!("machines/{}", state.environment_id),
                None,
            )
            .await;
        return Ok(Json(off_status(&state, None)));
    }
    if matches!(
        action,
        "approve" | "remove" | "revoke" | "accept" | "reject"
    ) && !valid_id(&device)
    {
        return Err(bad);
    }
    // Saving reconnects this computer, so only do it for a real change.
    let mut changed = !matches!(action, "status" | "invite" | "desktop-link" | "reject");
    if action == "reject" {
        state.connect.requests.reject(&device);
    }
    if action == "accept" {
        let requests = &state.connect.requests;
        let Some((kind, label)) = requests.find(&device, &input.code) else {
            return Err(StatusCode::CONFLICT);
        };
        if kind == pairing::Kind::Computer {
            let payload = json!({"secret":cfg.secret});
            if !requests.accept(&device, &input.code, payload).await {
                return Err(unavailable);
            }
            changed = false;
            // Sync account computers shortly after accepting a new one so peer links appear right away.
            let sync_state = state.clone();
            let sync_cfg = cfg.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(4)).await;
                computers::sync(&sync_state, &sync_cfg).await;
            });
        } else {
            // Listed first, or the other computers would not know a device that has its key.
            let entry = json!({"deviceId":device,"label":label});
            if cfg.request("POST", "devices", Some(entry)).await.is_none() {
                return Err(unavailable);
            }
            let payload = json!({"key":cfg.key(&device)});
            if !requests.accept(&device, &input.code, payload).await {
                let _ = cfg
                    .request("DELETE", &format!("devices/{device}"), None)
                    .await;
                return Err(unavailable);
            }
            if let Err(err) = cfg.grant(&state, &device, &label).await {
                return Err(err);
            }
        }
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
    if action == "revoke" && cfg.cloud && !cfg.denied.contains(&device) {
        cfg.denied.push(device.clone());
    }
    if action == "mcp-revoke" {
        if !cfg.mcp_clients.contains(&device) {
            return Err(bad);
        }
        if !revoke_session(&state, &device).await {
            return Err(internal);
        }
        cfg.mcp_clients.retain(|id| id != &device);
        cfg.mcp_machines.remove(&device);
    }
    let directory = cfg.devices().await;
    let reachable = directory.is_some();
    out.insert("reachable".into(), json!(reachable));
    // Direct connections outlive an outage, so the owner must still see and revoke them.
    let devices = match directory {
        Some(list) => list,
        // By now an account may have been claimed or a device given its key, which only saving
        // below keeps.
        None if matches!(
            action,
            "status"
                | "revoke"
                | "remove"
                | "mcp-revoke"
                | "cloud-enable"
                | "cloud-confirm"
                | "accept"
                | "reject"
        ) =>
        {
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
        "desktop-link" => {
            let token = cfg.desktop_token(&state.environment_id);
            let id = sha256_hex(&token);
            if cfg
                .request(
                    "POST",
                    "devices",
                    Some(json!({"deviceId":id,"label":cfg.label})),
                )
                .await
                .is_none()
            {
                return Err(unavailable);
            }
            out.insert("link".into(),json!({"origin":cfg.origin,"account":sha256_hex(&cfg.admin()),"token":token,"key":cfg.key(&id)}));
        }
        "invite" if !label.is_empty() && label_fits(label) => {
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
            if let Err(err) = cfg.grant(&state, &device, &target.label).await {
                return Err(err);
            }
        }
        "revoke" | "remove" | "status" | "enable" | "cloud-enable" | "cloud-confirm" | "accept"
        | "reject" => {}
        _ => return Err(bad),
    }
    let clients = match mcp::list(&state, &mut cfg).await {
        Ok(rows) => rows,
        Err(err) => return Err(err),
    };
    out.insert("mcpClients".into(), json!(clients));
    if changed {
        if let Err(err) = save(&state, &cfg, &mut job).await {
            return Err(err);
        }
        state.connect.joining.lock().take();
    }
    let machines = if reachable {
        cfg.machines().await
    } else {
        None
    };
    let hidden_desktop = cfg
        .hidden_desktop_devices(&state, machines.as_deref())
        .await;
    let mut rows = vec![];
    for d in devices {
        if hidden_desktop.contains(&d.device_id) {
            continue;
        }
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
    if let Some(list) = machines {
        let machine_rows: Vec<Value> = list
            .into_iter()
            .map(|m| {
                json!({
                    "environmentId": m.environment_id,
                    "label": m.label,
                    "online": m.online,
                })
            })
            .collect();
        out.insert("machines".into(), json!(machine_rows));
    }
    out.insert("devices".into(), json!(rows));
    out.insert("origin".into(), json!(cfg.origin));
    out.insert("label".into(), json!(cfg.label));
    out.insert("routes".into(), json!(cfg.routes));
    out.insert("cloud".into(), json!(cfg.cloud));
    out.insert("signedIn".into(), json!(state.cloud.status().signed_in));
    out.insert("requests".into(), state.connect.requests.list());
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
        send_input(state, input).await
    }
    async fn send_input(state: &Arc<DaemonState>, input: Input) -> Result<Value, StatusCode> {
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
            mcp_machines: HashMap::new(),
            cloud: false,
            denied: vec![],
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

    #[tokio::test]
    async fn names_are_limited_by_characters_not_bytes() {
        let dir = ok(tempfile::tempdir());
        let handle = ok(DaemonHandle::start(
            ok(tokio::net::TcpListener::bind("127.0.0.1:0").await),
            DaemonConfig::new(dir.path().to_path_buf(), "test"),
        )
        .await);
        let state = handle.state();
        let project = ok(state
            .store
            .add_project(kingscode_protocol::ProjectAddParams {
                id: None,
                root_path: dir.path().display().to_string(),
                name: Some("Shared".into()),
                setup_script: None,
            })
            .await);
        let listener = ok(tokio::net::TcpListener::bind("127.0.0.1:0").await);
        let relay_origin = format!("http://{}", ok(listener.local_addr()));
        let relay = tokio::spawn(async move {
            let app = axum::Router::new().fallback(|| async { r#"{"devices":[]}"# });
            let _ = axum::serve(listener, app).await;
        });
        let input = |action: &str, length: usize| Input {
            action: action.into(),
            label: "名".repeat(length),
            // Nothing listens here, so an accepted name gets as far as an unreachable service.
            origin: "https://127.0.0.1:1".into(),
            access: "read-only".into(),
            project_ids: vec![project.id.clone()],
            ..Input::default()
        };

        for (length, expected) in [
            (100, StatusCode::BAD_GATEWAY),
            (101, StatusCode::BAD_REQUEST),
        ] {
            let result = send_input(state, input("enable", length)).await;
            assert_eq!(result, Err(expected), "enable with {length}");
        }

        let cfg = Config {
            origin: relay_origin,
            secret: "c".repeat(64),
            label: "Studio".into(),
            routes: vec![],
            grants: HashMap::new(),
            mcp_clients: vec![],
            mcp_machines: HashMap::new(),
            cloud: false,
            denied: vec![],
        };
        ok(state
            .store
            .set_setting_value(STORAGE, Some(&json!(cfg)))
            .await);
        for (action, created) in [("invite", "link"), ("mcp-invite", "mcpCode")] {
            let accepted = ok(send_input(state, input(action, 100)).await);
            assert!(accepted.get(created).is_some(), "{action}");
            assert_eq!(
                send_input(state, input(action, 101)).await,
                Err(StatusCode::BAD_REQUEST),
                "{action}"
            );
        }
        relay.abort();
        handle.shutdown().await;
    }

    #[tokio::test]
    async fn desktop_links_stay_hidden_from_visible_devices() {
        let dir = ok(tempfile::tempdir());
        let handle = ok(DaemonHandle::start(
            ok(tokio::net::TcpListener::bind("127.0.0.1:0").await),
            DaemonConfig::new(dir.path().to_path_buf(), "test"),
        )
        .await);
        let state = handle.state();
        let secret = "d".repeat(64);
        let other_env = "env-other-computer";
        let phone_id = "e".repeat(64);
        let listener = ok(tokio::net::TcpListener::bind("127.0.0.1:0").await);
        let relay_origin = format!("http://{}", ok(listener.local_addr()));
        let cfg = Config {
            origin: relay_origin,
            secret,
            label: "MacBook".into(),
            routes: vec![],
            grants: HashMap::new(),
            mcp_clients: vec![],
            mcp_machines: HashMap::new(),
            cloud: true,
            denied: vec![],
        };
        let self_desktop_id = cfg.desktop_device(&state.environment_id);
        let other_desktop_id = cfg.desktop_device(other_env);
        let devices_body = json!({
            "devices": [
                {"deviceId": self_desktop_id, "label": "MacBook"},
                {"deviceId": other_desktop_id, "label": "Linux PC"},
                {"deviceId": phone_id, "label": "iPhone"}
            ]
        })
        .to_string();
        let machines_body = json!({
            "machines": [
                {"environmentId": state.environment_id, "label": "MacBook", "publicKey": state.peer_identity.public_key(), "online": true},
                {"environmentId": other_env, "label": "Linux PC", "publicKey": state.peer_identity.public_key(), "online": true}
            ]
        })
        .to_string();
        let relay = tokio::spawn(async move {
            let app = axum::Router::new().fallback(move |req: axum::extract::Request| {
                let devices_body = devices_body.clone();
                let machines_body = machines_body.clone();
                async move {
                    if req.uri().path().ends_with("/machines") {
                        machines_body
                    } else {
                        devices_body
                    }
                }
            });
            let _ = axum::serve(listener, app).await;
        });
        ok(state
            .store
            .set_setting_value(STORAGE, Some(&json!(cfg)))
            .await);

        let link_resp = ok(send(state, "desktop-link", "").await);
        let link = link_resp.get("link").and_then(Value::as_object);
        assert_eq!(
            link.and_then(|obj| obj.get("token"))
                .and_then(Value::as_str),
            Some(cfg.desktop_token(&state.environment_id).as_str())
        );

        // Both computers' internal desktop links are filtered out; only the real phone device shows.
        let status = ok(send(state, "status", "").await);
        assert_eq!(
            status.get("devices"),
            Some(&json!([{"deviceId": phone_id, "label": "iPhone", "approved": false}]))
        );
        assert_eq!(
            status
                .get("machines")
                .and_then(Value::as_array)
                .map(Vec::len),
            Some(2)
        );

        relay.abort();
        handle.shutdown().await;
    }
}
