//! Lets agents work across the computers of one Connect account without a link set up by hand.
//!
//! Every computer holds the account secret, so each can prove to the others that it belongs. One
//! computer reaches another through the relay as a device they all share. The computer that is
//! reached keeps a peer session for each other computer and adds its token itself, so the token
//! never travels. The usual peer rules then apply, including that a thread started from another
//! computer gets no more access than the agent that started it.
use super::tunnel::{Cipher, FRAGMENT_BYTES, IO_TIMEOUT, MAX_MESSAGE_BYTES, WINDOW};
use super::*;
use crate::peer_access::{PeerAccess, PeerGrant, PeerWorkspace};
use axum::{
    body::Bytes,
    http::{Response, header},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use futures_util::{SinkExt, StreamExt};
use hyper::body::{Body, Frame};
use kingscode_core::PeerLinkRecord;
use serde::de::DeserializeOwned;
use std::{
    collections::HashSet,
    io,
    pin::Pin,
    task::{Context, Poll},
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpStream,
    sync::{mpsc, oneshot},
    time::timeout,
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};

/// The sessions this computer gave the others, by their environment id.
const SESSIONS: &str = "connect.computer-sessions.v1";
/// Computers the owner unlinked here, which must not come back by themselves.
const UNLINKED: &str = "connect.unlinked-computers.v1";
const LIFETIME_MS: i64 = 365 * 24 * 60 * 60 * 1000;
/// Versions without this feature ignore the greeting instead of refusing it.
const GREETING_TIMEOUT: Duration = Duration::from_secs(5);
/// The relay's close code for a device it does not know.
const UNKNOWN_DEVICE: u16 = 4401;
/// Same names as the apps use for a relayed computer. They exist in no DNS.
const ADDRESS_SUFFIX: &str = ".kc.invalid";

#[derive(Serialize, Deserialize)]
struct Session {
    client_id: String,
    expires_at_ms: i64,
    /// Revoked by the owner of this computer. Outlives the session itself, so that neither its
    /// expiry nor leaving and rejoining the account lets the other computer back in.
    revoked: bool,
}
type Sessions = HashMap<String, Session>;

#[derive(Deserialize)]
struct Listing {
    machines: Vec<pairing::Machine>,
}

impl Config {
    /// Only computers can derive this, because a device never learns the account secret.
    fn computers_token(&self) -> String {
        mac(&self.secret, "kc-computers-v1")
    }
    /// The device all computers use to reach each other.
    pub(super) fn computers_device(&self) -> String {
        sha256_hex(&self.computers_token())
    }
    fn address(&self, environment_id: &str) -> String {
        let hash = sha256_hex(&format!("{}:{environment_id}", sha256_hex(&self.admin())));
        let name: String = hash.chars().take(48).collect();
        format!("https://{name}{ADDRESS_SUFFIX}")
    }
    pub(super) async fn machines(&self) -> Option<Vec<pairing::Machine>> {
        self.request("GET", "machines", None)
            .await
            .and_then(|bytes| serde_json::from_slice::<Listing>(&bytes).ok())
            .map(|listing| listing.machines)
    }
}

/// Whether a link address stands for a computer that is reached through Connect.
pub(crate) fn is_address(url: &url::Url) -> bool {
    url.host_str()
        .is_some_and(|host| host.ends_with(ADDRESS_SUFFIX))
}

/// Whether Connect made this link, rather than the owner.
pub(crate) fn is_link(link: &PeerLinkRecord) -> bool {
    serde_json::from_str::<Vec<String>>(&link.urls_json).is_ok_and(|urls| {
        urls.iter()
            .any(|raw| url::Url::parse(raw).is_ok_and(|url| is_address(&url)))
    })
}

/// Binds a channel to both computers, so the relay cannot pass one computer off as another.
pub(super) fn context(from: &str, to: &str, to_key: &str, nonce: &str) -> String {
    format!("kc-computer-v1:{from}:{to}:{to_key}:{nonce}")
}

fn full_grant() -> PeerGrant {
    PeerGrant {
        access: PeerAccess::FullAccess,
        project_ids: None,
        workspace: PeerWorkspace::LocalAndWorktree,
        // Letting apps in stays with the device approvals.
        allow_client_pairing: false,
    }
}

/// `None` when the setting could not be read, which must not pass for an empty one.
async fn stored<T: DeserializeOwned + Default>(state: &DaemonState, key: &str) -> Option<T> {
    match state.store.get_setting_value(key).await {
        Ok(Some(value)) => serde_json::from_value(value).ok(),
        Ok(None) => Some(T::default()),
        Err(_) => None,
    }
}

async fn store<T: Serialize>(state: &DaemonState, key: &str, value: &T) -> bool {
    state
        .store
        .set_setting_value(key, Some(&json!(value)))
        .await
        .is_ok()
}

/// The auth clients behind the sessions of the account's other computers.
pub(crate) async fn session_clients(state: &DaemonState) -> HashSet<String> {
    let Some(sessions) = stored::<Sessions>(state, SESSIONS).await else {
        return HashSet::new();
    };
    sessions
        .into_values()
        .map(|session| session.client_id)
        .collect()
}

/// The session on this computer for another one on the account. `None` if the owner revoked it
/// here or the computer is no longer on the account.
pub(super) async fn session(
    state: &DaemonState,
    cfg: &Config,
    environment_id: &str,
) -> Option<String> {
    let _guard = state.connect.sessions.lock().await;
    let Some(sessions) = stored::<Sessions>(state, SESSIONS).await else {
        return None;
    };
    match sessions.get(environment_id) {
        Some(session) if session.revoked => return None,
        Some(session) if session.expires_at_ms > now_ms() => {
            // Not replaced when it is gone, because then the owner has just revoked it.
            return match state
                .store
                .find_active_peer_client_by_id(&session.client_id, now_ms())
                .await
            {
                Ok(Some(_)) => Some(session.client_id.clone()),
                _ => None,
            };
        }
        _ => {}
    }
    if environment_id == state.environment_id {
        return None;
    }
    let Some(machines) = cfg.machines().await else {
        return None;
    };
    let Some(machine) = machines
        .iter()
        .find(|machine| machine.environment_id == environment_id)
    else {
        return None;
    };
    admit(state, cfg, sessions, environment_id, &machine.label).await
}

/// Creates the session. The caller holds the sessions lock.
async fn admit(
    state: &DaemonState,
    cfg: &Config,
    mut sessions: Sessions,
    environment_id: &str,
    label: &str,
) -> Option<String> {
    let grant = full_grant();
    let Ok(scopes_json) = auth::serialize_stored_scopes(&grant.access.scopes()) else {
        return None;
    };
    let id = uuid::Uuid::new_v4().to_string();
    let now = now_ms();
    let expires_at_ms = now + LIFETIME_MS;
    let client = NewAuthClient {
        id: id.clone(),
        label: format!("{LABEL_PREFIX}{label}"),
        client_surface: "peer".into(),
        token_hash: sha256_hex(&cfg.bearer(&id)),
        scopes_json,
        peer_environment_id: Some(environment_id.to_owned()),
        mcp_access_json: Some(json!(grant).to_string()),
        created_at_ms: now,
        expires_at_ms: Some(expires_at_ms),
    };
    let Ok(record) = state.store.insert_auth_client(client).await else {
        return None;
    };
    let session = Session {
        client_id: id.clone(),
        expires_at_ms,
        revoked: false,
    };
    sessions.insert(environment_id.to_owned(), session);
    if !store(state, SESSIONS, &sessions).await {
        let _ = revoke_session(state, &id).await;
        return None;
    }
    state
        .auth
        .publish_access_change(auth::AuthAccessChangeKind::ClientUpserted {
            record,
            connected: false,
        });
    Some(id)
}

/// Follows the account's list of computers: links new ones, and ends access both ways for those
/// that left. Changes nothing while the list cannot be read.
pub(super) async fn sync(state: &DaemonState, cfg: &Config) {
    let machines = match cfg.machines().await {
        Some(machines) => machines,
        None if cfg.replaced().await => Vec::new(),
        None => return,
    };
    review_sessions(state, &machines).await;
    reconcile_links(state, cfg, &machines).await;
}

/// Forgets every other computer, and what the owner decided about them, when this one leaves the
/// account. False if that could not be saved, so that leaving can be tried again.
pub(super) async fn clear(state: &DaemonState, cfg: &Config) -> bool {
    reconcile_links(state, cfg, &[]).await;
    let _guard = state.connect.sessions.lock().await;
    let Some(sessions) = stored::<Sessions>(state, SESSIONS).await else {
        return false;
    };
    for key in [UNLINKED, SESSIONS] {
        if state.store.set_setting_value(key, None).await.is_err() {
            return false;
        }
    }
    for session in sessions.values() {
        let _ = revoke_session(state, &session.client_id).await;
    }
    true
}

/// Ends the session of a computer that asked for that itself, which does not keep it out.
pub(super) async fn leave(state: &DaemonState, environment_id: &str) -> bool {
    let _guard = state.connect.sessions.lock().await;
    let Some(mut sessions) = stored::<Sessions>(state, SESSIONS).await else {
        return false;
    };
    let Some(session) = sessions.remove(environment_id) else {
        return true;
    };
    store(state, SESSIONS, &sessions).await && revoke_session(state, &session.client_id).await
}

/// Notes which sessions the owner revoked, and ends those of computers not in `machines`.
async fn review_sessions(state: &DaemonState, machines: &[pairing::Machine]) {
    let _guard = state.connect.sessions.lock().await;
    let Some(mut sessions) = stored::<Sessions>(state, SESSIONS).await else {
        return;
    };
    let now = now_ms();
    let mut changed = false;
    let mut gone = Vec::new();
    for (environment_id, session) in &mut sessions {
        if session.revoked {
            continue;
        }
        if session.expires_at_ms > now {
            let active = state
                .store
                .find_active_peer_client_by_id(&session.client_id, now)
                .await;
            match active {
                Ok(Some(_)) => {}
                Ok(None) => {
                    session.revoked = true;
                    changed = true;
                    continue;
                }
                Err(_) => return,
            }
        }
        if !machines.iter().any(|m| &m.environment_id == environment_id) {
            gone.push((environment_id.clone(), session.client_id.clone()));
        }
    }
    for (environment_id, _) in &gone {
        sessions.remove(environment_id);
    }
    if !changed && gone.is_empty() {
        return;
    }
    // Saved first, or a session ended below could later pass for one the owner revoked.
    if store(state, SESSIONS, &sessions).await {
        for (_, client_id) in gone {
            let _ = revoke_session(state, &client_id).await;
        }
    }
}

/// Makes the links Connect is responsible for match `machines`. A link the owner made stays as it
/// is until it expires, because they may have chosen less access for it.
async fn reconcile_links(state: &DaemonState, cfg: &Config, machines: &[pairing::Machine]) {
    let _guard = state.peer_links.change_lock.lock().await;
    let (Ok(links), Some(unlinked)) = (
        state.store.list_peer_links().await,
        stored::<HashSet<String>>(state, UNLINKED).await,
    ) else {
        return;
    };
    let now = now_ms();
    let mut changed = false;
    for machine in machines {
        let id = &machine.environment_id;
        if id == &state.environment_id || unlinked.contains(id) {
            continue;
        }
        let urls_json = json!([cfg.address(id)]).to_string();
        let existing = links.iter().find(|link| &link.environment_id == id);
        let ours = existing.filter(|link| is_link(link));
        let is_current = match (ours, existing) {
            (Some(link), _) => {
                link.urls_json == urls_json
                    && link.label == machine.label
                    && link.peer_public_key.as_ref() == Some(&machine.public_key)
                    && link.expires_at_ms - now > LIFETIME_MS / 2
            }
            (None, Some(link)) => link.expires_at_ms > now,
            (None, None) => false,
        };
        if is_current {
            continue;
        }
        let link = PeerLinkRecord {
            environment_id: id.clone(),
            label: machine.label.clone(),
            urls_json,
            access_json: json!(full_grant()).to_string(),
            // The other computer adds the token of the session it keeps for this one.
            bearer_token: String::new(),
            peer_public_key: Some(machine.public_key.clone()),
            // Unchanged when a link is only renewed, so that open streams carry on.
            issuer_session_id: format!("connect:{}", machine.public_key),
            linked_at_ms: ours.map_or(now, |link| link.linked_at_ms),
            expires_at_ms: now + LIFETIME_MS,
            last_reached_at_ms: ours.and_then(|link| link.last_reached_at_ms),
            last_error: None,
        };
        changed |= state.store.upsert_peer_link(&link).await.is_ok();
    }
    for link in links.iter().filter(|link| is_link(link)) {
        if !machines
            .iter()
            .any(|m| m.environment_id == link.environment_id)
        {
            changed |= matches!(
                state
                    .store
                    .remove_peer_link(&link.environment_id, &link.issuer_session_id)
                    .await,
                Ok(true)
            );
        }
    }
    if changed {
        state.peer_links.changed.send_replace(());
    }
}

/// Remembers that the owner unlinked a computer, so that `sync` does not link it again. The
/// caller holds the peer links' change lock. False when that could not be saved.
pub(crate) async fn keep_unlinked(state: &DaemonState, environment_id: &str) -> bool {
    match load(state).await {
        Ok(Some(_)) => {}
        Ok(None) => return true,
        Err(_) => return false,
    }
    let Some(mut unlinked) = stored::<HashSet<String>>(state, UNLINKED).await else {
        return false;
    };
    unlinked.insert(environment_id.to_owned());
    store(state, UNLINKED, &unlinked).await
}

/// Why another computer gave no answer.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Failure {
    Unreachable,
    /// It is online but does not know this protocol.
    Outdated,
}

type Head = oneshot::Sender<Result<reqwest::Response, Failure>>;

/// Sends a request for an address from [`is_address`] through the relay. The request's timeout
/// covers the whole exchange, as it does for a direct one.
pub(crate) async fn send(
    state: &DaemonState,
    request: reqwest::Request,
) -> Result<reqwest::Response, Failure> {
    let (Ok(Some(cfg)), Ok(links)) = (load(state).await, state.store.list_peer_links().await)
    else {
        return Err(Failure::Unreachable);
    };
    let address = request.url().origin().ascii_serialization();
    let target = links
        .into_iter()
        .find(|link| cfg.address(&link.environment_id) == address)
        .and_then(|link| link.peer_public_key.map(|key| (link.environment_id, key)));
    let Some((to, to_key)) = target else {
        return Err(Failure::Unreachable);
    };
    let from = state.environment_id.clone();
    let limit = request.timeout().copied();
    let packet = packet(&request);
    let (head, answer) = oneshot::channel();
    tokio::spawn(async move {
        let work = async {
            match connect(&cfg, &to).await {
                Ok(socket) => exchange(socket, &cfg, [&from, &to, &to_key], &packet, head).await,
                Err(failure) => {
                    let _ = head.send(Err(failure));
                }
            }
        };
        match limit {
            Some(limit) => {
                let _ = timeout(limit, work).await;
            }
            None => work.await,
        }
    });
    match answer.await {
        Ok(result) => result,
        Err(_) => Err(Failure::Unreachable),
    }
}

fn packet(request: &reqwest::Request) -> Value {
    let url = request.url();
    let path = match url.query() {
        Some(query) => format!("{}?{query}", url.path()),
        None => url.path().to_owned(),
    };
    let headers: serde_json::Map<_, _> = request
        .headers()
        .iter()
        .filter(|(name, _)| **name != header::AUTHORIZATION)
        .filter_map(|(name, value)| {
            let value = value.to_str().ok();
            value.map(|value| (name.as_str().to_owned(), json!(value)))
        })
        .collect();
    let body = request
        .body()
        .and_then(reqwest::Body::as_bytes)
        .map(|bytes| B64.encode(bytes));
    json!({"kind":"http","method":request.method().as_str(),"path":path,"headers":headers,"body":body})
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Opens a stream to another computer, adding the shared device to the account on first use.
async fn connect(cfg: &Config, environment_id: &str) -> Result<Socket, Failure> {
    match join(cfg, environment_id).await {
        Ok(socket) => return Ok(socket),
        Err(Some(UNKNOWN_DEVICE)) => {}
        Err(_) => return Err(Failure::Unreachable),
    }
    let entry = json!({"deviceId":cfg.computers_device(),"label":"KingsCode computers"});
    if cfg.request("POST", "devices", Some(entry)).await.is_none() {
        return Err(Failure::Unreachable);
    }
    join(cfg, environment_id)
        .await
        .map_err(|_| Failure::Unreachable)
}

/// Fails with the relay's close code, if it gave one.
async fn join(cfg: &Config, environment_id: &str) -> Result<Socket, Option<u16>> {
    let base = cfg.base().replacen("https:", "wss:", 1);
    let opening = connect_async(format!("{base}/join/{environment_id}"));
    let Ok(Ok((mut socket, _))) = timeout(IO_TIMEOUT, opening).await else {
        return Err(None);
    };
    let token = json!({"token":cfg.computers_token()}).to_string();
    if socket.send(Message::Text(token.into())).await.is_err() {
        return Err(None);
    }
    let answer = async {
        loop {
            match socket.next().await {
                Some(Ok(Message::Text(text))) if text.as_str() == "ready" => return Ok(()),
                Some(Ok(Message::Close(reason))) => {
                    return Err(reason.map(|frame| u16::from(frame.code)));
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                _ => return Err(None),
            }
        }
    };
    match timeout(IO_TIMEOUT, answer).await {
        Ok(Ok(())) => Ok(socket),
        Ok(Err(code)) => Err(code),
        Err(_) => Err(None),
    }
}

/// Runs one HTTP exchange over a stream that the relay has accepted, until the answer is complete
/// or nobody waits for it anymore. `route` is this computer, the other one and its public key.
pub(super) async fn exchange<S>(
    mut socket: WebSocketStream<S>,
    cfg: &Config,
    route: [&str; 3],
    packet: &Value,
    head: Head,
) where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let [from, to, to_key] = route;
    let Ok(nonce) = generate_random_hex_256() else {
        return;
    };
    let greeting = Message::Text(format!("computer:{nonce}:{from}").into());
    if socket.send(greeting).await.is_err() {
        return;
    }
    let host_nonce = match timeout(GREETING_TIMEOUT, pairing::next_text(&mut socket)).await {
        Ok(Some(answer)) if valid_id(&answer) => answer,
        Ok(_) => return,
        Err(_) => {
            let _ = head.send(Err(Failure::Outdated));
            return;
        }
    };
    let key = cfg.key(&cfg.computers_device());
    let context = format!("{}:{host_nonce}", context(from, to, to_key, &nonce));
    let (Some(mut seal), Some(mut open)) = (
        Cipher::new(&key, &format!("{context}:in")),
        Cipher::new(&key, &format!("{context}:out")),
    ) else {
        return;
    };
    let request = packet.to_string();
    let mut chunks = request.as_bytes().chunks(FRAGMENT_BYTES).peekable();
    let mut unacknowledged = 0;
    let mut partial = Vec::new();
    let mut head = Some(head);
    let (body, received) = mpsc::channel(WINDOW);
    let mut received = Some(received);
    loop {
        while unacknowledged < WINDOW
            && let Some(chunk) = chunks.next()
        {
            let Some(data) = seal.seal(chunks.peek().is_none(), chunk) else {
                return;
            };
            if socket.send(Message::Text(data.into())).await.is_err() {
                return;
            }
            unacknowledged += 1;
        }
        let text = tokio::select! {
            () = abandoned(&mut head, &body) => return,
            text = pairing::next_text(&mut socket) => match text {
                Some(text) => text,
                None => return,
            },
        };
        if text == "ack" {
            unacknowledged = unacknowledged.saturating_sub(1);
            continue;
        }
        let Some(plain) = open.open(&text) else {
            return;
        };
        let Some((last, chunk)) = plain.split_first() else {
            return;
        };
        if partial.len() + chunk.len() > MAX_MESSAGE_BYTES {
            return;
        }
        partial.extend_from_slice(chunk);
        if *last == 1 {
            let Ok(message) = serde_json::from_slice::<Value>(&std::mem::take(&mut partial)) else {
                return;
            };
            if let Some(head) = head.take() {
                let Some(response) = received.take().and_then(|body| response(&message, body))
                else {
                    return;
                };
                let _ = head.send(Ok(response));
            } else if message.get("end").is_some() {
                let _ = body.send(None).await;
                let _ = socket.close(None).await;
                return;
            } else {
                let Some(Ok(bytes)) = message
                    .get("body")
                    .and_then(Value::as_str)
                    .map(|encoded| B64.decode(encoded))
                else {
                    return;
                };
                if body.send(Some(Bytes::from(bytes))).await.is_err() {
                    return;
                }
            }
        }
        // Sent only now, so that a slow reader slows the other computer down. It closes the stream
        // right after its answer, so this may fail while the rest of the answer is still unread.
        let _ = socket.send(Message::Text("ack".into())).await;
    }
}

/// Resolves once nobody waits for the answer or reads its body.
async fn abandoned(head: &mut Option<Head>, body: &mpsc::Sender<Option<Bytes>>) {
    match head {
        Some(head) => head.closed().await,
        None => body.closed().await,
    }
}

fn response(message: &Value, received: mpsc::Receiver<Option<Bytes>>) -> Option<reqwest::Response> {
    let status = message.get("status").and_then(Value::as_u64);
    let Some(status) = status.and_then(|status| u16::try_from(status).ok()) else {
        return None;
    };
    let mut builder = Response::builder().status(status);
    if let Some(headers) = message.get("headers").and_then(Value::as_object) {
        for (name, value) in headers {
            if let Some(value) = value.as_str() {
                builder = builder.header(name.as_str(), value);
            }
        }
    }
    let body = reqwest::Body::wrap(Received {
        chunks: received,
        ended: false,
    });
    builder.body(body).ok().map(reqwest::Response::from)
}

/// A response body. `None` marks its end, so a lost connection does not pass for one.
struct Received {
    chunks: mpsc::Receiver<Option<Bytes>>,
    ended: bool,
}
impl Body for Received {
    type Data = Bytes;
    type Error = io::Error;
    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, io::Error>>> {
        if self.ended {
            return Poll::Ready(None);
        }
        match self.chunks.poll_recv(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Some(Some(bytes))) => Poll::Ready(Some(Ok(Frame::data(bytes)))),
            Poll::Ready(end) => {
                self.ended = true;
                Poll::Ready(match end {
                    Some(_) => None,
                    None => Some(Err(io::ErrorKind::UnexpectedEof.into())),
                })
            }
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::{DaemonConfig, DaemonHandle};

    fn ok<T, E: std::fmt::Debug>(result: Result<T, E>) -> T {
        match result {
            Ok(value) => value,
            Err(err) => panic!("unexpected error: {err:?}"),
        }
    }

    pub(in crate::connect) fn config() -> Config {
        Config {
            origin: "https://relay.example".into(),
            secret: "c".repeat(64),
            label: "Studio".into(),
            routes: vec![],
            mcp_clients: vec![],
            mcp_machines: HashMap::new(),
            cloud: true,
            denied: vec![],
            grants: HashMap::new(),
        }
    }

    /// Admits another computer as if the relay had just listed it.
    pub(in crate::connect) async fn admit_listed(
        state: &DaemonState,
        cfg: &Config,
        environment_id: &str,
    ) -> Option<String> {
        admit(state, cfg, Sessions::new(), environment_id, "Laptop").await
    }

    /// The same for tests outside Connect. Whether it was admitted.
    pub(crate) async fn admit_computer(state: &DaemonState, environment_id: &str) -> bool {
        admit_listed(state, &config(), environment_id)
            .await
            .is_some()
    }

    fn machine(environment_id: &str, label: &str) -> pairing::Machine {
        ok(serde_json::from_value(json!({
            "environmentId":environment_id,"label":label,"publicKey":"key","online":true
        })))
    }

    async fn saved_sessions(state: &DaemonState) -> Sessions {
        match stored(state, SESSIONS).await {
            Some(sessions) => sessions,
            None => panic!("unreadable sessions"),
        }
    }

    async fn linked(state: &DaemonState) -> Vec<(String, String)> {
        let mut rows: Vec<_> = ok(state.store.list_peer_links().await)
            .into_iter()
            .map(|link| (link.environment_id, link.label))
            .collect();
        rows.sort();
        rows
    }

    #[tokio::test]
    async fn links_follow_the_account_but_respect_the_owner() {
        let dir = ok(tempfile::tempdir());
        let handle = ok(DaemonHandle::start(
            ok(tokio::net::TcpListener::bind("127.0.0.1:0").await),
            DaemonConfig::new(dir.path().to_path_buf(), "test"),
        )
        .await);
        let state = handle.state();
        let cfg = config();
        // Stored without starting it, so nothing contacts a relay.
        ok(state
            .store
            .set_setting_value(STORAGE, Some(&json!(cfg)))
            .await);
        let row = |id: &str, label: &str| (id.to_owned(), label.to_owned());
        let manual = PeerLinkRecord {
            environment_id: "manual".into(),
            label: "Chosen by hand".into(),
            urls_json: json!(["https://manual.example"]).to_string(),
            access_json:
                json!({"access":"read-only","projectIds":null,"workspace":"worktree-only"})
                    .to_string(),
            bearer_token: "token".into(),
            issuer_session_id: "session".into(),
            linked_at_ms: now_ms(),
            expires_at_ms: now_ms() + 60_000,
            last_reached_at_ms: None,
            last_error: None,
            peer_public_key: Some("key".into()),
        };
        ok(state.store.upsert_peer_link(&manual).await);

        let mut machines = vec![
            machine(&state.environment_id, "This one"),
            machine("vps", "VPS"),
            machine("laptop", "Laptop"),
            machine("manual", "Manual"),
        ];
        reconcile_links(state, &cfg, &machines).await;
        let all = [
            row("laptop", "Laptop"),
            row("manual", "Chosen by hand"),
            row("vps", "VPS"),
        ];
        assert_eq!(linked(state).await, all);

        assert!(keep_unlinked(state, "vps").await);
        ok(state.store.remove_peer_link("vps", "connect:key").await);
        machines.retain(|m| m.environment_id != "laptop");
        reconcile_links(state, &cfg, &machines).await;
        assert_eq!(linked(state).await, [row("manual", "Chosen by hand")]);

        let Some(id) = admit_listed(state, &cfg, "vps").await else {
            panic!("not admitted");
        };
        assert_eq!(session(state, &cfg, "vps").await, Some(id.clone()));
        // One the owner revoked stays out, even after it left the account and came back.
        assert!(revoke_session(state, &id).await);
        review_sessions(state, &[]).await;
        review_sessions(state, &machines).await;
        assert_eq!(session(state, &cfg, "vps").await, None);
        let kept = saved_sessions(state).await;
        assert!(kept.get("vps").is_some_and(|session| session.revoked));

        assert!(clear(state, &cfg).await);
        assert!(saved_sessions(state).await.is_empty());

        // One that merely left does not.
        let Some(id) = admit_listed(state, &cfg, "vps").await else {
            panic!("not admitted");
        };
        review_sessions(state, &[]).await;
        assert!(saved_sessions(state).await.is_empty());
        let active = state.store.find_active_peer_client_by_id(&id, now_ms());
        assert!(ok(active.await).is_none());
        reconcile_links(state, &cfg, &machines).await;
        assert_eq!(
            linked(state).await,
            [row("manual", "Chosen by hand"), row("vps", "VPS")]
        );
        handle.shutdown().await;
    }
}
