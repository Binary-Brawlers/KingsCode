//! One outbound connection per machine. A client socket carries one HTTP exchange
//! or one WebSocket, with ordered, authenticated fragments in both directions.
use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use futures_util::{SinkExt, StreamExt};
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use std::net::SocketAddr;
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::{OwnedSemaphorePermit, Semaphore, mpsc},
    task::JoinSet,
    time::{MissedTickBehavior, interval, timeout},
};
use tokio_tungstenite::{
    WebSocketStream, connect_async, connect_async_with_config,
    tungstenite::{Message, client::IntoClientRequest, protocol::WebSocketConfig},
};

pub(super) const IO_TIMEOUT: Duration = Duration::from_secs(15);
const HEARTBEAT: Duration = Duration::from_secs(25);
/// Longest silence between two fragments of a request.
const REQUEST_IDLE: Duration = Duration::from_secs(60);
/// Longest silence from the local daemon during an HTTP exchange.
const RESPONSE_IDLE: Duration = Duration::from_secs(120);
const MAX_STREAMS: usize = 64;
// The broker cannot observe WebSocket backpressure. At most four encrypted
// fragments can be in flight in either direction on a windowed stream.
pub(super) const WINDOW: usize = 4;
/// Plaintext bytes per outgoing fragment. The relay caps an encoded frame at 1 MiB.
pub(super) const FRAGMENT_BYTES: usize = 128 * 1024;
/// Fits the daemon's largest attachment (50 MiB) as base64 inside a JSON request.
pub(super) const MAX_MESSAGE_BYTES: usize = 72 * 1024 * 1024;
/// A device without a grant only ever gets a `pending` reply, so its request stays small.
const MAX_PENDING_BYTES: usize = 64 * 1024;
/// Encoded input waiting for one stream. Holds a whole `MAX_MESSAGE_BYTES` message.
const STREAM_QUEUE_BYTES: usize = 100 * 1024 * 1024;
/// Encoded input waiting for all streams together.
const TOTAL_QUEUE_BYTES: usize = 256 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Frame {
    stream: String,
    device_id: String,
    data: Option<String>,
}

/// Private LAN listeners offer plain HTTP. Use the same encrypted channel
/// directly, with only a device ID in the URL. No bearer traverses plain HTTP.
async fn lan_inner(
    mut socket: axum::extract::ws::WebSocket,
    state: Arc<DaemonState>,
    device: String,
    cfg: Config,
) {
    use axum::extract::ws::Message as Local;
    let Ok(Some(Ok(Local::Text(hello)))) = timeout(Duration::from_secs(5), socket.recv()).await
    else {
        return;
    };
    let Some(nonce) = hello.strip_prefix("window:").filter(|v| valid_id(v)) else {
        return;
    };
    let (frames, mut outgoing) = mpsc::channel(8);
    let window = Arc::new(Semaphore::new(WINDOW));
    let out = Output {
        frames,
        id: String::new(),
        window: Some(window.clone()),
    };
    let (queue, input) = Queue::new(4 * 1024 * 1024, &Arc::new(Semaphore::new(4 * 1024 * 1024)));
    let serving = async {
        serve(&out, input, &state, &cfg, &device, nonce).await;
        out.send(None).await;
    };
    let transfer = async {
        loop {
            let reply = tokio::select! {
                msg=socket.recv()=>match msg {
                    Some(Ok(Local::Text(s))) if s.as_str()=="ack"=>{
                        if window.available_permits()<WINDOW {window.add_permits(1)}
                        continue
                    },
                    Some(Ok(Local::Text(s))) if queue.push(s.to_string())=>Local::Text("ack".into()),
                    Some(Ok(Local::Ping(_)|Local::Pong(_)))=>continue,
                    _=>break
                },
                message=outgoing.recv()=>match message{
                    Some(Message::Text(data))=>Local::Text(data.to_string().into()),
                    _=>break
                }
            };
            if !matches!(timeout(RESPONSE_IDLE, socket.send(reply)).await, Ok(Ok(()))) {
                break;
            }
        }
    };
    tokio::pin!(serving, transfer);
    tokio::select! {
        ()=&mut serving=>transfer.await,
        ()=&mut transfer=>{}
    }
}

pub(crate) async fn lan(
    State(state): State<Arc<DaemonState>>,
    axum::extract::Path(device): axum::extract::Path<String>,
    ws: axum::extract::WebSocketUpgrade,
) -> Result<axum::response::Response, StatusCode> {
    static SLOTS: Semaphore = Semaphore::const_new(MAX_STREAMS);
    if !valid_id(&device) || state.exposure.policy().mode != crate::exposure::ExposureMode::Lan {
        return Err(StatusCode::NOT_FOUND);
    }
    let Ok(permit) = SLOTS.try_acquire() else {
        return Err(StatusCode::TOO_MANY_REQUESTS);
    };
    let Ok(Some(cfg)) = load(&state).await else {
        return Err(StatusCode::NOT_FOUND);
    };
    if !cfg.grants.contains_key(&device) {
        return Err(StatusCode::NOT_FOUND);
    }
    Ok(ws
        .max_message_size(256 * 1024)
        .on_upgrade(move |socket| async move {
            let _permit = permit;
            lan_inner(socket, state, device, cfg).await;
        }))
}

/// How this computer introduces itself to the relay.
pub(super) fn machine_header(state: &DaemonState, label: &str) -> String {
    let meta = json!({"environmentId":state.environment_id,"kind":state.machine_kind,"label":label,"publicKey":state.peer_identity.public_key()});
    B64.encode(meta.to_string())
}

/// Serves one relay connection until it ends. Returns whether to reconnect.
pub(super) async fn run(state: &Arc<DaemonState>, cfg: &Config) -> bool {
    let Ok(mut req) =
        format!("{}/host", cfg.base().replacen("https:", "wss:", 1)).into_client_request()
    else {
        return true;
    };
    let (Ok(admin), Ok(machine)) = (
        format!("Bearer {}", cfg.admin()).parse(),
        machine_header(state, &cfg.label).parse(),
    ) else {
        return true;
    };
    req.headers_mut().insert("Authorization", admin);
    req.headers_mut().insert("X-KC-Machine", machine);
    match timeout(IO_TIMEOUT, connect_async(req)).await {
        Ok(Ok((socket, _))) => relay(socket, state, cfg).await,
        _ => true,
    }
}

/// Every awaited branch is cancellation safe, and the loop never waits on a stream, so a
/// stalled stream cannot block the others or deadlock against `rx`.
async fn relay<S>(mut socket: WebSocketStream<S>, state: &Arc<DaemonState>, cfg: &Config) -> bool
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let cfg = Arc::new(cfg.clone());
    let mut streams = HashMap::<String, Queue>::new();
    let total = Arc::new(Semaphore::new(TOTAL_QUEUE_BYTES));
    let (tx, mut rx) = mpsc::channel::<Message>(32);
    // Dropped with this future, which aborts every stream.
    let mut tasks = JoinSet::<String>::new();
    let mut heartbeat = interval(HEARTBEAT);
    heartbeat.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut alive = true;
    loop {
        let outgoing = tokio::select! {
            _ = heartbeat.tick() => {
                if !alive {
                    return true;
                }
                alive = false;
                Message::Ping(Default::default())
            }
            Some(message) = rx.recv() => message,
            Some(finished) = tasks.join_next() => {
                // A panic loses the stream id. Reconnecting closes every client cleanly.
                let Ok(id) = finished else { return true };
                streams.remove(&id);
                continue;
            }
            incoming = socket.next() => {
                let Some(Ok(message)) = incoming else { return true };
                // Any traffic proves the relay is there, including the pong.
                alive = true;
                let raw = match message {
                    Message::Text(raw) => raw,
                    // 4409: a newer connection took over. 4410: the owner removed this machine.
                    Message::Close(reason) => {
                        return !matches!(
                            reason.map(|frame| u16::from(frame.code)),
                            Some(4409 | 4410)
                        );
                    }
                    _ => continue,
                };
                let Ok(Frame { stream, device_id, data }) = serde_json::from_str(&raw) else {
                    continue;
                };
                // The directory notifies every connected host, including those
                // serving this device exclusively over a direct route.
                if stream == "revoke" && data.is_none() {
                    if let Some(id) = cfg.grants.get(&device_id) {
                        let _ = revoke_session(state,id).await;
                    }
                    continue;
                }
                let Some(data) = data else {
                    streams.remove(&stream);
                    continue;
                };
                // Normal device streams are hex. Only the gateway can set this prefix.
                if stream.starts_with("mcp:") {
                    if stream.len() != 36 || tasks.len() >= MAX_STREAMS {
                        continue;
                    }
                    let (state, cfg, tx) = (state.clone(), cfg.clone(), tx.clone());
                    tasks.spawn(async move {
                        let reply = mcp::call(&state, &cfg, &device_id, &data).await.to_string();
                        let mut response = frame(&stream, Some(reply));
                        if response.len() > 1024 * 1024 {
                            response = frame(&stream, Some(json!({"status":413}).to_string()));
                        }
                        let _ = tx.send(response).await;
                        stream
                    });
                    continue;
                }
                if let Some(queue) = streams.get(&stream) {
                    if data=="ack" {
                        if let Some(window)=&queue.window && window.available_permits()<WINDOW {
                            window.add_permits(1);
                        }
                        continue;
                    }
                    if queue.push(data) {
                        if queue.window.is_none(){continue}
                        frame(&stream,Some("ack".into()))
                    } else {
                        streams.remove(&stream);
                        frame(&stream,None)
                    }
                } else {
                    // A device without keys asks for them. Only accounts joined with Cloud do this.
                    let commitment=data.strip_prefix("pair:").filter(|_| cfg.cloud);
                    // Another computer on the account, naming itself after its nonce.
                    let computer=data.strip_prefix("computer:").filter(|_| device_id==cfg.computers_device()).and_then(|v| v.split_once(':'));
                    let nonce=commitment.or_else(|| data.strip_prefix("window:")).or(computer.map(|(nonce,_)| nonce));
                    let Some(nonce)=nonce else {continue};
                    let window=commitment.is_none().then(|| Arc::new(Semaphore::new(WINDOW)));
                    if !valid_id(&device_id)||!valid_id(nonce){continue}
                    let pairing=commitment.is_some();
                    let pending=pairing||(computer.is_none()&&!cfg.grants.contains_key(&device_id));
                    let computer=computer.map(|(_,environment_id)| environment_id.to_owned());
                    if tasks.len()>=MAX_STREAMS || (pending && streams.values().filter(|q|q.pending).count()>=8) {
                        if tx.try_send(frame(&stream,None)).is_err(){return true}
                        continue;
                    }
                    let data=nonce.to_owned();
                    let (mut queue, input) = Queue::new(if pending {128*1024} else {STREAM_QUEUE_BYTES}, &total);
                    queue.pending=pending;
                    queue.window=window.clone();
                    streams.insert(stream.clone(), queue);
                    let out = Output { frames: tx.clone(), id: stream, window };
                    let (cfg, state) = (cfg.clone(), state.clone());
                    tasks.spawn(async move {
                        if pairing {
                            pairing::host(&out, input, &state, &device_id, &data).await;
                        } else if let Some(environment_id) = computer {
                            serve_computer(&out, input, &state, &cfg, &environment_id, &data).await;
                        } else {
                            serve(&out, input, &state, &cfg, &device_id, &data).await;
                        }
                        // Follows the stream's own fragments through the same queue.
                        out.send(None).await;
                        out.id
                    });
                    continue;
                }
            }
        };
        if !matches!(timeout(IO_TIMEOUT, socket.send(outgoing)).await, Ok(Ok(()))) {
            return true;
        }
    }
}

fn frame(id: &str, data: Option<String>) -> Message {
    Message::Text(json!({"stream":id,"data":data}).to_string().into())
}

/// An encoded fragment that holds its share of the queue budgets until it is consumed.
pub(super) struct Fragment {
    pub(super) data: String,
    _budget: [OwnedSemaphorePermit; 2],
}

/// Budget client input independently of the cooperative window. A malicious
/// or legacy peer may ignore acknowledgements.
struct Queue {
    pending: bool,
    window: Option<Arc<Semaphore>>,
    fragments: mpsc::UnboundedSender<Fragment>,
    own: Arc<Semaphore>,
    total: Arc<Semaphore>,
}
impl Queue {
    fn new(bytes: usize, total: &Arc<Semaphore>) -> (Self, mpsc::UnboundedReceiver<Fragment>) {
        let (fragments, input) = mpsc::unbounded_channel();
        let queue = Self {
            pending: false,
            window: None,
            fragments,
            own: Arc::new(Semaphore::new(bytes)),
            total: total.clone(),
        };
        (queue, input)
    }
    /// Returns false when a budget is exhausted. A finished stream ignores its input.
    fn push(&self, data: String) -> bool {
        // The constant charges empty fragments for their bookkeeping.
        let Ok(cost) = u32::try_from(data.len() + 64) else {
            return false;
        };
        let (Ok(own), Ok(total)) = (
            self.own.clone().try_acquire_many_owned(cost),
            self.total.clone().try_acquire_many_owned(cost),
        ) else {
            return false;
        };
        let _ = self.fragments.send(Fragment {
            data,
            _budget: [own, total],
        });
        true
    }
}

/// One direction of a stream. The nonce is the fragment number, so a replayed, dropped or
/// reordered fragment fails authentication.
pub(super) struct Cipher {
    key: LessSafeKey,
    seq: u64,
}
impl Cipher {
    pub(super) fn new(device_key: &str, context: &str) -> Option<Self> {
        let material = hmac::sign(
            &hmac::Key::new(hmac::HMAC_SHA256, device_key.as_bytes()),
            context.as_bytes(),
        );
        UnboundKey::new(&AES_256_GCM, material.as_ref())
            .ok()
            .map(|k| Self {
                key: LessSafeKey::new(k),
                seq: 0,
            })
    }
    fn nonce(&mut self) -> Nonce {
        let mut bytes = [0; 12];
        if let Some(tail) = bytes.get_mut(4..) {
            tail.copy_from_slice(&self.seq.to_be_bytes())
        }
        self.seq += 1;
        Nonce::assume_unique_for_key(bytes)
    }
    pub(super) fn seal(&mut self, last: bool, chunk: &[u8]) -> Option<String> {
        let mut data = Vec::with_capacity(1 + chunk.len() + AES_256_GCM.tag_len());
        data.push(u8::from(last));
        data.extend_from_slice(chunk);
        let nonce = self.nonce();
        self.key
            .seal_in_place_append_tag(nonce, Aad::empty(), &mut data)
            .ok()
            .map(|()| B64.encode(data))
    }
    /// Returns the plaintext, still led by its last-fragment flag.
    pub(super) fn open(&mut self, encoded: &str) -> Option<Vec<u8>> {
        let Ok(mut data) = B64.decode(encoded) else {
            return None;
        };
        let nonce = self.nonce();
        let Ok(length) = self
            .key
            .open_in_place(nonce, Aad::empty(), &mut data)
            .map(|plain| plain.len())
        else {
            return None;
        };
        data.truncate(length);
        Some(data)
    }
}

/// Where a stream's frames go. Waiting here is the backpressure on local responses.
pub(super) struct Output {
    window: Option<Arc<Semaphore>>,
    frames: mpsc::Sender<Message>,
    id: String,
}
impl Output {
    pub(super) async fn send(&self, data: Option<String>) -> bool {
        let message = if self.id.is_empty() {
            match data {
                Some(raw) => Message::Text(raw.into()),
                None => Message::Close(None),
            }
        } else {
            frame(&self.id, data)
        };
        self.frames.send(message).await.is_ok()
    }
}

struct Sender<'a> {
    out: &'a Output,
    cipher: Cipher,
}
impl Sender<'_> {
    /// Cancelling this can leave a message half sent, so only do it to end the stream.
    async fn send(&mut self, value: Value) -> bool {
        let bytes = value.to_string();
        let mut chunks = bytes.as_bytes().chunks(FRAGMENT_BYTES).peekable();
        while let Some(chunk) = chunks.next() {
            let Some(data) = self.cipher.seal(chunks.peek().is_none(), chunk) else {
                return false;
            };
            if let Some(window) = &self.out.window {
                let Ok(Ok(permit)) = timeout(RESPONSE_IDLE, window.acquire()).await else {
                    return false;
                };
                permit.forget();
            }
            if !self.out.send(Some(data)).await {
                return false;
            }
        }
        true
    }
}

struct Receiver {
    input: mpsc::UnboundedReceiver<Fragment>,
    cipher: Cipher,
    partial: Vec<u8>,
}
impl Receiver {
    /// Reads one message, waiting at most `idle` for each fragment. `None` ends the stream.
    /// Cancellation safe: fragments of an unfinished message stay in `partial`.
    async fn read(&mut self, limit: usize, idle: Duration) -> Option<Value> {
        while let Ok(Some(fragment)) = timeout(idle, self.input.recv()).await {
            let plain = self.cipher.open(&fragment.data);
            let (last, chunk) = match plain.as_deref().and_then(<[u8]>::split_first) {
                Some((0, chunk)) => (false, chunk),
                Some((1, chunk)) => (true, chunk),
                _ => return None,
            };
            if self.partial.len() + chunk.len() > limit {
                return None;
            }
            self.partial.extend_from_slice(chunk);
            if last {
                return serde_json::from_slice(&std::mem::take(&mut self.partial)).ok();
            }
        }
        None
    }
    /// Resolves when the client leaves, or sends input that an HTTP exchange does not allow.
    async fn interrupted(&mut self) {
        let _ = self.input.recv().await;
    }
}

/// Answers the other side's nonce and opens the encrypted channel. `context` ends with that nonce.
async fn handshake<'a>(
    out: &'a Output,
    input: mpsc::UnboundedReceiver<Fragment>,
    key: &str,
    context: &str,
) -> Option<(Sender<'a>, Receiver)> {
    let Ok(nonce) = generate_random_hex_256() else {
        return None;
    };
    let (Some(read), Some(write)) = (
        Cipher::new(key, &format!("{context}:{nonce}:in")),
        Cipher::new(key, &format!("{context}:{nonce}:out")),
    ) else {
        return None;
    };
    let tx = Sender { out, cipher: write };
    let rx = Receiver {
        input,
        cipher: read,
        partial: Vec::new(),
    };
    out.send(Some(nonce)).await.then_some((tx, rx))
}

/// Answers an HTTP exchange without asking the local daemon.
async fn answer(tx: &mut Sender<'_>, status: StatusCode, body: &Value) {
    for message in [
        json!({"status":status.as_u16(),"headers":{"content-type":"application/json"}}),
        json!({"body":B64.encode(body.to_string())}),
        json!({"end":true}),
    ] {
        if !tx.send(message).await {
            return;
        }
    }
}

/// Serves one HTTP exchange for another computer on the account, as the peer session it has here.
async fn serve_computer(
    out: &Output,
    input: mpsc::UnboundedReceiver<Fragment>,
    state: &DaemonState,
    cfg: &Config,
    environment_id: &str,
    client_nonce: &str,
) {
    let context = computers::context(
        environment_id,
        &state.environment_id,
        &state.peer_identity.public_key(),
        client_nonce,
    );
    let key = cfg.key(&cfg.computers_device());
    let Some((mut tx, mut rx)) = handshake(out, input, &key, &context).await else {
        return;
    };
    let Some(mut request) = rx.read(MAX_MESSAGE_BYTES, REQUEST_IDLE).await else {
        return;
    };
    let Some(id) = computers::session(state, cfg, environment_id).await else {
        answer(&mut tx, StatusCode::UNAUTHORIZED, &Value::Null).await;
        return;
    };
    // Handled here, because the daemon cannot tell this from the owner revoking the session.
    if request.get("path").and_then(Value::as_str) == Some("/api/auth/logout") {
        let ended = computers::leave(state, environment_id).await;
        answer(&mut tx, StatusCode::OK, &json!({"ok":ended})).await;
        return;
    }
    let is_http = request.get("kind").and_then(Value::as_str) == Some("http");
    let Some(headers) = request.get_mut("headers").and_then(Value::as_object_mut) else {
        return;
    };
    // Replaces whatever was sent, so this channel only ever acts as that session.
    let bearer = format!("Bearer {}", cfg.bearer(&id));
    headers.insert("authorization".into(), json!(bearer));
    if is_http {
        exchange(state.listen_addr, &request, &mut tx, &mut rx).await;
    }
}

async fn serve(
    out: &Output,
    input: mpsc::UnboundedReceiver<Fragment>,
    state: &Arc<DaemonState>,
    cfg: &Config,
    device: &str,
    client_nonce: &str,
) {
    let context = format!(
        "kc-connect-v1:{}:{}:{client_nonce}",
        state.environment_id,
        state.peer_identity.public_key()
    );
    let Some((mut tx, mut rx)) = handshake(out, input, &cfg.key(device), &context).await else {
        return;
    };
    let grant = cfg.grants.get(device);
    let limit = if grant.is_some() {
        MAX_MESSAGE_BYTES
    } else {
        MAX_PENDING_BYTES
    };
    let request = if grant.is_none() {
        match timeout(Duration::from_secs(5), rx.read(limit, REQUEST_IDLE)).await {
            Ok(value) => value,
            Err(_) => return,
        }
    } else {
        rx.read(limit, REQUEST_IDLE).await
    };
    let Some(request) = request else {
        return;
    };
    // Checked after the upload, which may outlast the grant.
    let active = match grant {
        Some(id) => match state
            .store
            .find_active_auth_client_by_id(id, now_ms())
            .await
        {
            Ok(Some(_)) => Some(id),
            _ => None,
        },
        None => None,
    };
    let Some(id) = active else {
        tx.send(json!({"pending":true})).await;
        // Only a computer on the account hands out device keys, and the request was sealed with one.
        // Never self-grant this computer's own desktop client; another computer's desktop client
        // or a Cloud device can be accepted automatically.
        if grant.is_none()
            && device != cfg.desktop_device(&state.environment_id)
            && !cfg.denied.iter().any(|denied| denied == device)
        {
            super::accept_known_device(state, device);
        }
        return;
    };
    if request.get("kind").and_then(Value::as_str) == Some("info") {
        tx.send(json!({"routes":super::advertised_routes(state,cfg),"bearer":cfg.bearer(id)}))
            .await;
        return;
    }
    exchange(state.listen_addr, &request, &mut tx, &mut rx).await;
}

/// Bridges an authorized request to the local daemon, which does its own authentication.
async fn exchange(addr: SocketAddr, request: &Value, tx: &mut Sender<'_>, rx: &mut Receiver) {
    let Some(path) = request.get("path").and_then(Value::as_str) else {
        return;
    };
    if !path.starts_with('/') || path.starts_with("//") || path.contains(['\\', '\r', '\n', '#']) {
        return;
    }
    match request.get("kind").and_then(Value::as_str) {
        // Dropping the exchange also drops the local request.
        Some("http") => tokio::select! {
            () = rx.interrupted() => {}
            () = http(addr, path, request, tx) => {}
        },
        Some("ws") => websocket(addr, path, request, tx, rx).await,
        _ => {}
    }
}

async fn http(addr: SocketAddr, path: &str, request: &Value, tx: &mut Sender<'_>) {
    let Some(method) = request
        .get("method")
        .and_then(Value::as_str)
        .and_then(|s| s.parse::<reqwest::Method>().ok())
    else {
        return;
    };
    if method == reqwest::Method::CONNECT {
        return;
    }
    // An idle limit, because a total one would cut off large downloads over slow links.
    let Ok(client) = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .read_timeout(RESPONSE_IDLE)
        .build()
    else {
        return;
    };
    let mut req = client.request(method, format!("http://{addr}{path}"));
    if let Some(headers) = request.get("headers").and_then(Value::as_object) {
        for (k, v) in headers {
            let preview_header = path.starts_with("/api/preview-proxy/")
                && !matches!(
                    k.as_str(),
                    "host"
                        | "origin"
                        | "connection"
                        | "upgrade"
                        | "transfer-encoding"
                        | "content-length"
                        | "cookie"
                        | "forwarded"
                        | "expect"
                        | "te"
                        | "trailer"
                        | "accept-encoding"
                )
                && !k.starts_with("x-forwarded-")
                && !k.starts_with("proxy-")
                && k == &k.to_ascii_lowercase();
            if (preview_header
                || matches!(
                    k.as_str(),
                    "authorization"
                        | "content-type"
                        | "accept"
                        | "range"
                        | "if-none-match"
                        | "if-modified-since"
                        | "kingscode-mode-limit"
                ))
                && let Some(v) = v.as_str()
            {
                req = req.header(k, v)
            }
        }
    }
    if let Some(body) = request.get("body").and_then(Value::as_str) {
        let Ok(data) = B64.decode(body) else { return };
        req = req.body(data)
    }
    let Ok(mut res) = req.send().await else {
        return;
    };
    let status = res.status().as_u16();
    let headers: HashMap<_, _> = res
        .headers()
        .iter()
        .filter_map(|(k, v)| v.to_str().ok().map(|s| (k.as_str(), s)))
        .collect();
    if !tx.send(json!({"status":status,"headers":headers})).await {
        return;
    }
    // Closing without `end` tells the client that the body was cut short.
    while let Ok(chunk) = res.chunk().await {
        let Some(bytes) = chunk else {
            tx.send(json!({"end":true})).await;
            return;
        };
        if !tx.send(json!({"body":B64.encode(bytes)})).await {
            return;
        }
    }
}

async fn websocket(
    addr: SocketAddr,
    path: &str,
    request: &Value,
    tx: &mut Sender<'_>,
    rx: &mut Receiver,
) {
    // The daemon sends each message as a single frame, and the default frame limit is 16 MiB.
    let limits = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE_BYTES))
        .max_frame_size(Some(MAX_MESSAGE_BYTES));
    let Ok(mut handshake) = format!("ws://{addr}{path}").into_client_request() else {
        return;
    };
    if let Some(token) = request
        .pointer("/headers/authorization")
        .and_then(Value::as_str)
        && let Ok(header) = token.parse()
    {
        handshake.headers_mut().insert("authorization", header);
    }
    if let Some(protocols) = request.get("protocols").and_then(Value::as_str)
        && !protocols.is_empty()
        && let Ok(header) = protocols.parse()
    {
        handshake
            .headers_mut()
            .insert("sec-websocket-protocol", header);
    }
    let connecting = connect_async_with_config(handshake, Some(limits), true);
    let Ok(Ok((local, response))) = timeout(IO_TIMEOUT, connecting).await else {
        return;
    };
    let mut opened = json!({"open":true});
    if let Some(protocol) = response
        .headers()
        .get("sec-websocket-protocol")
        .and_then(|v| v.to_str().ok())
    {
        opened = json!({"open":true,"protocol":protocol});
    }
    if !tx.send(opened).await {
        return;
    }
    // Independent directions, so a full buffer in one cannot stall the other.
    let (mut sink, mut stream) = local.split();
    let upstream = async {
        while let Some(value) = rx.read(MAX_MESSAGE_BYTES, Duration::MAX).await {
            let Some(message) = client_message(&value) else {
                return;
            };
            if sink.send(message).await.is_err() {
                return;
            }
        }
    };
    let downstream = async {
        while let Some(Ok(message)) = stream.next().await {
            let value = match message {
                Message::Text(text) => json!({"text":text.as_str()}),
                Message::Binary(bytes) => json!({"binary":B64.encode(bytes)}),
                Message::Ping(_) | Message::Pong(_) => continue,
                _ => return,
            };
            if !tx.send(value).await {
                return;
            }
        }
    };
    tokio::select! {
        () = upstream => {}
        () = downstream => {}
    }
}

fn client_message(value: &Value) -> Option<Message> {
    if let Some(text) = value.get("text").and_then(Value::as_str) {
        return Some(Message::Text(text.to_owned().into()));
    }
    value
        .get("binary")
        .and_then(Value::as_str)
        .and_then(|encoded| B64.decode(encoded).ok())
        .map(|bytes| Message::Binary(bytes.into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{DaemonConfig, DaemonHandle};
    use axum::{
        Router,
        body::Bytes,
        extract::{DefaultBodyLimit, WebSocketUpgrade, ws},
        http::HeaderMap,
        routing::{any, post},
    };
    use std::fmt::Debug;
    use tokio::{io::DuplexStream, net::TcpListener, task::JoinHandle};
    use tokio_tungstenite::tungstenite::protocol::{CloseFrame, Role};

    const DEVICE_KEY: &str = "1111111111111111111111111111111111111111111111111111111111111111";
    const CONTEXT: &str = "kc-connect-v1:env-test:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA:2222222222222222222222222222222222222222222222222222222222222222:3333333333333333333333333333333333333333333333333333333333333333";

    fn ok<T, E: Debug>(result: Result<T, E>) -> T {
        match result {
            Ok(value) => value,
            Err(err) => panic!("unexpected error: {err:?}"),
        }
    }
    fn some<T>(option: Option<T>) -> T {
        match option {
            Some(value) => value,
            None => panic!("unexpected None"),
        }
    }
    async fn soon<F: Future>(future: F) -> F::Output {
        ok(timeout(Duration::from_secs(20), future).await)
    }
    fn cipher(direction: &str) -> Cipher {
        some(Cipher::new(DEVICE_KEY, &format!("{CONTEXT}:{direction}")))
    }
    fn receiver(input: mpsc::UnboundedReceiver<Fragment>) -> Receiver {
        Receiver {
            input,
            cipher: cipher("in"),
            partial: Vec::new(),
        }
    }
    fn queue() -> (Queue, mpsc::UnboundedReceiver<Fragment>) {
        Queue::new(
            STREAM_QUEUE_BYTES,
            &Arc::new(Semaphore::new(TOTAL_QUEUE_BYTES)),
        )
    }
    fn payload(message: &Message) -> Option<String> {
        let Message::Text(raw) = message else {
            panic!("expected a text frame, got {message:?}");
        };
        let value: Value = ok(serde_json::from_str(raw));
        value.get("data").and_then(Value::as_str).map(str::to_owned)
    }
    fn seal_all(cipher: &mut Cipher, value: &Value) -> Vec<String> {
        let text = value.to_string();
        let mut chunks = text.as_bytes().chunks(64 * 1024).peekable();
        let mut out = vec![];
        while let Some(chunk) = chunks.next() {
            out.push(some(cipher.seal(chunks.peek().is_none(), chunk)));
        }
        out
    }

    /// Delivers `fragments`, then closes the stream.
    async fn feed(fragments: &[&str]) -> Option<Value> {
        let (queue, input) = queue();
        for fragment in fragments {
            assert!(queue.push((*fragment).to_owned()));
        }
        drop(queue);
        soon(receiver(input).read(1024, REQUEST_IDLE)).await
    }

    // Generated with Node's `crypto`, independently of this file. Clients test the same values.
    #[tokio::test]
    async fn matches_interop_vectors() {
        let request = feed(&[
            "7BgTsXVwKFAhmwmVhgBccziRr5eKLvvL7Ga7yQ",
            "BrqM3oe9jzm_iZ4NnNRJJeTkFnVy",
        ])
        .await;
        assert_eq!(request, Some(json!({"kind":"info"})));

        let (frames, mut sent) = mpsc::channel(4);
        let out = Output {
            frames,
            window: None,
            id: "s".into(),
        };
        let mut tx = Sender {
            out: &out,
            cipher: cipher("out"),
        };
        assert!(tx.send(json!({"pending":true})).await);
        assert!(tx.send(json!({"open":true})).await);
        for expected in [
            "Kf9ZiB_hq5J9Ty1gXTpUkSpYkVNKRWmEIeFZQ-KBzhQ0",
            "eOrme4IVypCVNwmWI4a-jDCeGlbFq3VN7USF445C",
        ] {
            assert_eq!(payload(&some(sent.recv().await)).as_deref(), Some(expected));
        }
    }

    #[tokio::test]
    async fn rejects_replayed_reordered_and_tampered_fragments() {
        let mut seal = cipher("in");
        let first = some(seal.seal(false, b"{\"a\":"));
        let second = some(seal.seal(true, b"1}"));
        assert_eq!(feed(&[&first, &second]).await, Some(json!({"a":1})));

        let head = if first.starts_with('A') { "B" } else { "A" };
        let tampered = format!("{head}{}", some(first.get(1..)));
        // Sealed for the other direction, as if the relay reflected the daemon's own output.
        let reflected = some(cipher("out").seal(true, b"{}"));
        let unknown_flag = {
            let mut data = vec![2, b'{', b'}'];
            let mut seal = cipher("in");
            let nonce = seal.nonce();
            ok(seal
                .key
                .seal_in_place_append_tag(nonce, Aad::empty(), &mut data));
            B64.encode(data)
        };
        for (case, fragments) in [
            ("replayed", vec![&first, &first, &second]),
            ("reordered", vec![&second, &first]),
            ("dropped", vec![&second]),
            ("truncated", vec![&first]),
            ("tampered", vec![&tampered, &second]),
            ("reflected", vec![&reflected]),
            ("unknown flag", vec![&unknown_flag]),
        ] {
            let fragments: Vec<&str> = fragments.into_iter().map(String::as_str).collect();
            assert_eq!(feed(&fragments).await, None, "{case}");
        }
    }

    #[tokio::test]
    async fn read_enforces_its_limit_and_survives_cancellation() {
        let mut seal = cipher("in");
        let (queue, input) = queue();
        let mut rx = receiver(input);
        assert!(queue.push(some(seal.seal(false, b"{\"a\":"))));
        // The first fragment is consumed before this read is cancelled.
        assert!(
            timeout(Duration::from_millis(50), rx.read(16, Duration::MAX))
                .await
                .is_err()
        );
        assert!(queue.push(some(seal.seal(true, b"1}"))));
        assert_eq!(soon(rx.read(16, Duration::MAX)).await, Some(json!({"a":1})));
        assert!(queue.push(some(seal.seal(true, b"\"longer than the limit\""))));
        assert_eq!(soon(rx.read(16, Duration::MAX)).await, None);
    }

    #[tokio::test]
    async fn queue_is_bounded_by_unread_bytes() {
        let total = Arc::new(Semaphore::new(1500));
        let (queue, mut input) = Queue::new(1000, &total);
        let (other, _other_input) = Queue::new(1000, &total);
        assert!(queue.push("x".repeat(400)));
        assert!(queue.push("x".repeat(400)));
        assert!(!queue.push("x".repeat(400)), "stream budget");
        assert!(other.push("x".repeat(400)));
        assert!(!other.push("x".repeat(400)), "shared budget");
        drop(input.recv().await);
        assert!(queue.push("x".repeat(400)), "reading frees the budget");
    }

    /// The device's side of one stream, talking to `exchange` without a relay in between.
    struct Client {
        queue: Option<Queue>,
        seal: Cipher,
        open: Cipher,
        frames: mpsc::Receiver<Message>,
        done: JoinHandle<()>,
    }
    impl Client {
        fn start(addr: SocketAddr, request: &Value) -> Self {
            let (queue, input) = queue();
            let (sender, frames) = mpsc::channel(4);
            let done = tokio::spawn(async move {
                let out = Output {
                    frames: sender,
                    window: None,
                    id: "s".into(),
                };
                let mut rx = receiver(input);
                let mut tx = Sender {
                    out: &out,
                    cipher: cipher("out"),
                };
                let request = some(rx.read(MAX_MESSAGE_BYTES, REQUEST_IDLE).await);
                exchange(addr, &request, &mut tx, &mut rx).await;
                out.send(None).await;
            });
            let mut client = Self {
                queue: Some(queue),
                seal: cipher("in"),
                open: cipher("out"),
                frames,
                done,
            };
            client.send(request);
            client
        }
        fn send(&mut self, value: &Value) {
            for fragment in seal_all(&mut self.seal, value) {
                assert!(some(self.queue.as_ref()).push(fragment));
            }
        }
        /// The next message, or `None` once the daemon closes the stream.
        async fn next(&mut self) -> Option<Value> {
            let mut bytes = vec![];
            while let Some(data) = payload(&some(soon(self.frames.recv()).await)) {
                let plain = some(self.open.open(&data));
                let (last, chunk) = some(plain.split_first());
                bytes.extend_from_slice(chunk);
                if *last == 1 {
                    return Some(ok(serde_json::from_slice(&bytes)));
                }
            }
            assert!(bytes.is_empty(), "closed inside a message");
            None
        }
    }

    async fn local_server() -> SocketAddr {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let app = Router::new()
            .route(
                "/echo",
                post(|headers: HeaderMap, body: Bytes| async move {
                    let mut seen = HeaderMap::new();
                    for (from, to) in [("content-type", "x-type"), ("x-extra", "x-leaked")] {
                        if let Some(value) = headers.get(from) {
                            seen.insert(to, value.clone());
                        }
                    }
                    (StatusCode::CREATED, seen, body)
                }),
            )
            .route("/hang", any(std::future::pending::<()>))
            .route(
                "/ws",
                any(|upgrade: WebSocketUpgrade| async move {
                    upgrade.on_upgrade(|mut socket| async move {
                        while let Some(Ok(message)) = socket.recv().await {
                            let stop =
                                matches!(&message, ws::Message::Text(t) if t.as_str() == "stop");
                            if stop || socket.send(message).await.is_err() {
                                return;
                            }
                        }
                    })
                }),
            )
            .layer(DefaultBodyLimit::disable());
        let listener = ok(TcpListener::bind("127.0.0.1:0").await);
        let addr = ok(listener.local_addr());
        tokio::spawn(async move { axum::serve(listener, app).await });
        addr
    }

    #[tokio::test]
    async fn http_round_trip_keeps_large_bodies_and_filters_headers() {
        let addr = local_server().await;
        // Many more fragments than any channel capacity, all queued before the first read.
        let body: Vec<u8> = (0..3_000_000u32).map(|i| (i % 251) as u8).collect();
        let mut client = Client::start(
            addr,
            &json!({"kind":"http","method":"POST","path":"/echo","body":B64.encode(&body),
                "headers":{"content-type":"application/x-test","x-extra":"no"}}),
        );
        let head = some(client.next().await);
        assert_eq!(head.get("status"), Some(&json!(201)));
        let headers = some(head.get("headers"));
        assert_eq!(headers.get("x-type"), Some(&json!("application/x-test")));
        assert_eq!(headers.get("x-leaked"), None);
        let mut received = vec![];
        loop {
            let message = some(client.next().await);
            if message == json!({"end":true}) {
                break;
            }
            let chunk = some(message.get("body").and_then(Value::as_str));
            received.extend(ok(B64.decode(chunk)));
        }
        assert!(received == body, "body changed in transit");
        assert_eq!(client.next().await, None);
    }

    #[tokio::test]
    async fn client_disconnect_cancels_a_pending_http_request() {
        let addr = local_server().await;
        let mut client = Client::start(addr, &json!({"kind":"http","method":"GET","path":"/hang"}));
        client.queue = None;
        assert_eq!(client.next().await, None);
        ok(soon(client.done).await);
    }

    #[tokio::test]
    async fn websocket_round_trip_and_server_close() {
        let addr = local_server().await;
        let mut client = Client::start(addr, &json!({"kind":"ws","path":"/ws"}));
        assert_eq!(client.next().await, Some(json!({"open":true})));
        let text = json!({"text":"héllo"});
        let binary = json!({"binary":B64.encode(vec![7u8; 400_000])});
        client.send(&text);
        client.send(&binary);
        assert_eq!(client.next().await, Some(text));
        assert!(client.next().await == Some(binary), "binary changed");
        client.send(&json!({"text":"stop"}));
        assert_eq!(client.next().await, None);
    }

    type Peer = WebSocketStream<DuplexStream>;

    /// Runs `relay` against an in-memory socket whose other end plays the Worker.
    async fn relay_peer(state: &Arc<DaemonState>, cfg: &Config) -> (Peer, JoinHandle<bool>) {
        let (near, far) = tokio::io::duplex(1024 * 1024);
        let socket = WebSocketStream::from_raw_socket(near, Role::Client, None).await;
        let (state, cfg) = (state.clone(), cfg.clone());
        let done = tokio::spawn(async move { relay(socket, &state, &cfg).await });
        let peer = WebSocketStream::from_raw_socket(far, Role::Server, None).await;
        (peer, done)
    }
    async fn deliver(peer: &mut Peer, stream: &str, device: &str, data: &str) {
        let frame = json!({"stream":stream,"deviceId":device,"data":data});
        ok(soon(peer.send(Message::Text(frame.to_string().into()))).await);
    }
    /// The next frame for `stream`, skipping heartbeats and other streams.
    async fn reply(peer: &mut Peer, stream: &str) -> Option<String> {
        loop {
            let message = ok(some(soon(peer.next()).await));
            if let Message::Text(raw) = &message {
                let value: Value = ok(serde_json::from_str(raw));
                if value.get("stream") == Some(&json!(stream)) {
                    return payload(&message);
                }
            }
        }
    }

    #[tokio::test]
    async fn relay_authorizes_mcp_by_project_and_honors_revocation() {
        let dir = ok(tempfile::tempdir());
        let listener = ok(TcpListener::bind("127.0.0.1:0").await);
        let handle = ok(DaemonHandle::start(
            listener,
            DaemonConfig::new(dir.path().to_path_buf(), "test"),
        )
        .await);
        let state = handle.state();
        let secret = "d".repeat(64);
        let mut cfg = Config {
            origin: "https://connect.example".into(),
            secret: "c".repeat(64),
            label: "Test".into(),
            routes: vec![],
            mcp_clients: vec![],
            mcp_machines: HashMap::new(),
            cloud: false,
            denied: vec![],
            grants: HashMap::new(),
        };
        for name in ["shared", "private"] {
            ok(std::fs::create_dir(dir.path().join(name)));
            ok(state
                .store
                .add_project(kingscode_protocol::ProjectAddParams {
                    id: Some(name.into()),
                    root_path: dir.path().join(name).display().to_string(),
                    name: Some(name.into()),
                    setup_script: None,
                })
                .await);
        }
        for access in ["full-access", "auto", "read-only"] {
            let input = Input {
                label: "Claude".into(),
                access: access.into(),
                project_ids: vec![],
                ..Input::default()
            };
            assert_eq!(
                mcp::invite(state, &mut cfg, &input).await,
                Err(StatusCode::BAD_REQUEST)
            );
        }
        let now = now_ms();
        ok(state.store.insert_auth_client(NewAuthClient{
            id:"plugin".into(),label:"Claude".into(),client_surface:"peer".into(),
            token_hash:sha256_hex(&mac(&cfg.secret,&format!("kc-mcp-v1:{secret}"))),
            scopes_json:json!(["orchestration:read"]).to_string(),peer_environment_id:Some("mcp-plugin".into()),
            mcp_access_json:Some(json!({"access":"read-only","projectIds":["shared"],"workspace":"worktree-only","allowClientPairing":false}).to_string()),
            created_at_ms:now,expires_at_ms:Some(now+60_000)
        }).await);
        let list = json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}).to_string();
        assert_eq!(
            mcp::call(state, &cfg, &secret, &list).await,
            json!({"status":403})
        );
        cfg.mcp_clients.push("plugin".into());
        let (mut peer, done) = relay_peer(state, &cfg).await;
        let stream = "mcp:0123456789abcdef0123456789abcdef";
        deliver(&mut peer, stream, &secret, &list).await;
        let value: Value = ok(serde_json::from_str(&some(reply(&mut peer, stream).await)));
        let tools = some(
            value
                .pointer("/body/result/tools")
                .and_then(Value::as_array),
        );
        // machine_list, project_list, thread_list and thread_read.
        assert_eq!(tools.len(), 4);
        assert!(tools.iter().all(
            |t| t.pointer("/annotations/readOnlyHint") == Some(&json!(true))
                && t.get("title").and_then(Value::as_str).is_some()
        ));
        for name in [
            "project_list",
            "thread_launch",
            "thread_group",
            "request_secret",
        ] {
            let request =
                json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":name}});
            deliver(&mut peer, stream, &secret, &request.to_string()).await;
            let response: Value = ok(serde_json::from_str(&some(reply(&mut peer, stream).await)));
            if name == "project_list" {
                let text = some(
                    response
                        .pointer("/body/result/content/0/text")
                        .and_then(Value::as_str),
                );
                assert!(text.contains("shared") && !text.contains("private"));
            } else {
                assert!(response.pointer("/body/error").is_some());
            }
        }
        assert!(revoke_session(state, "plugin").await);
        deliver(&mut peer, stream, &secret, &list).await;
        assert_eq!(
            reply(&mut peer, stream).await,
            Some(json!({"status":403}).to_string())
        );
        drop(peer);
        ok(soon(done).await);
        handle.shutdown().await;
    }

    /// Sends `request` from the computer `from`, with this test passing frames on as the Worker
    /// does. `claimed` is the computer the relay says is calling.
    async fn from_computer(
        peer: &mut Peer,
        state: &DaemonState,
        cfg: &Config,
        [from, claimed]: [&str; 2],
        request: &Value,
    ) -> Result<reqwest::Response, computers::Failure> {
        let (near, far) = tokio::io::duplex(1024 * 1024);
        let near = WebSocketStream::from_raw_socket(near, Role::Client, None).await;
        let mut far = WebSocketStream::from_raw_socket(far, Role::Server, None).await;
        let (to, to_key) = (
            state.environment_id.clone(),
            state.peer_identity.public_key(),
        );
        let (cfg_copy, from, request) = (cfg.clone(), from.to_owned(), request.clone());
        let (head, mut answer) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let route = [from.as_str(), to.as_str(), to_key.as_str()];
            computers::exchange(near, &cfg_copy, route, &request, head).await;
        });
        let stream = ok(generate_random_hex_256());
        let device = cfg.computers_device();
        let relaying = async {
            loop {
                tokio::select! {
                    sent = far.next() => {
                        let Some(Ok(Message::Text(text))) = sent else { return };
                        let text = match text.strip_prefix("computer:").and_then(|v| v.split_once(':')) {
                            Some((nonce, _)) => format!("computer:{nonce}:{claimed}"),
                            None => text.to_string(),
                        };
                        deliver(peer, &stream, &device, &text).await;
                    }
                    data = reply(peer, &stream) => match data {
                        Some(data) => ok(far.send(Message::Text(data.into())).await),
                        None => return,
                    },
                }
            }
        };
        soon(relaying).await;
        drop(far);
        match soon(&mut answer).await {
            Ok(result) => result,
            Err(_) => Err(computers::Failure::Unreachable),
        }
    }

    #[tokio::test]
    async fn computers_on_the_account_reach_each_other_until_revoked() {
        let dir = ok(tempfile::tempdir());
        let listener = ok(TcpListener::bind("127.0.0.1:0").await);
        let config = DaemonConfig::new(dir.path().to_path_buf(), "test");
        let handle = ok(DaemonHandle::start(listener, config).await);
        let state = handle.state();
        let cfg = computers::tests::config();
        let id = some(computers::tests::admit_listed(state, &cfg, "laptop").await);
        let (mut peer, done) = relay_peer(state, &cfg).await;
        let list = json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}).to_string();
        let request = json!({
            "kind":"http","method":"POST","path":"/mcp","body":B64.encode(list),
            "headers":{"content-type":"application/json","authorization":"Bearer made-up"},
        });

        let laptop = ["laptop", "laptop"];
        let response = ok(from_computer(&mut peer, state, &cfg, laptop, &request).await);
        assert_eq!(response.status(), StatusCode::OK);
        let body = ok(response.bytes().await);
        let tools: Value = ok(serde_json::from_slice(&body));
        let names: Vec<_> = some(tools.pointer("/result/tools").and_then(Value::as_array))
            .iter()
            .filter_map(|tool| tool.get("name").and_then(Value::as_str))
            .collect();
        assert!(names.contains(&"thread_launch"), "{names:?}");

        // The session is only good for what peers may do.
        let owner = json!({
            "kind":"http","method":"POST","path":"/api/connect",
            "headers":{"content-type":"application/json"},
            "body":B64.encode(json!({"action":"status"}).to_string()),
        });
        let response = ok(from_computer(&mut peer, state, &cfg, laptop, &owner).await);
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

        // A relay that names another computer breaks the channel.
        let forged = from_computer(&mut peer, state, &cfg, ["tablet", "laptop"], &request).await;
        assert!(forged.is_err());

        assert!(revoke_session(state, &id).await);
        let response = ok(from_computer(&mut peer, state, &cfg, laptop, &request).await);
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

        // A computer can end its own session, which then really is over.
        let id = some(computers::tests::admit_listed(state, &cfg, "laptop").await);
        let logout = json!({"kind":"http","method":"POST","path":"/api/auth/logout","headers":{}});
        let response = ok(from_computer(&mut peer, state, &cfg, laptop, &logout).await);
        assert_eq!(ok(response.text().await), r#"{"ok":true}"#);
        let active = state.store.find_active_peer_client_by_id(&id, now_ms());
        assert!(ok(active.await).is_none());

        // Other devices cannot use the greeting.
        let nonce = "d".repeat(64);
        let greeting = format!("computer:{nonce}:laptop");
        deliver(&mut peer, "stranger", &"a".repeat(64), &greeting).await;
        ok(peer.send(Message::Ping(Bytes::from_static(b"hi"))).await);
        loop {
            match ok(some(soon(peer.next()).await)) {
                Message::Pong(_) => break,
                Message::Text(raw) => assert!(!raw.contains("stranger")),
                _ => {}
            }
        }
        drop(peer);
        ok(soon(done).await);
        handle.shutdown().await;
    }

    #[tokio::test]
    async fn relay_authorizes_devices_limits_streams_and_obeys_close_codes() {
        let dir = ok(tempfile::tempdir());
        let listener = ok(TcpListener::bind("127.0.0.1:0").await);
        let config = DaemonConfig::new(dir.path().to_path_buf(), "0.1.0-test");
        let handle = ok(DaemonHandle::start(listener, config).await);
        let state = handle.state();
        let (approved, unknown) = ("a".repeat(64), "b".repeat(64));
        let cfg = Config {
            origin: "https://relay.example".into(),
            secret: "c".repeat(64),
            label: "Test".into(),
            routes: vec!["https://direct.example".into()],
            mcp_clients: vec![],
            mcp_machines: HashMap::new(),
            cloud: false,
            denied: vec![],
            grants: HashMap::from([(approved.clone(), "client-1".into())]),
        };
        ok(state
            .store
            .insert_auth_client(NewAuthClient {
                id: "client-1".into(),
                label: "Test".into(),
                client_surface: "connect".into(),
                token_hash: sha256_hex(&cfg.bearer("client-1")),
                scopes_json: ok(auth::serialize_stored_scopes(&AuthScope::PAIRING_DEFAULT)),
                peer_environment_id: None,
                mcp_access_json: None,
                created_at_ms: now_ms(),
                expires_at_ms: None,
            })
            .await);

        let (mut peer, done) = relay_peer(state, &cfg).await;
        let client_nonce = "d".repeat(64);
        for (device, expected) in [
            (&unknown, json!({"pending":true})),
            (
                &approved,
                json!({"routes":cfg.routes,"bearer":cfg.bearer("client-1")}),
            ),
        ] {
            deliver(&mut peer, device, device, &format!("window:{client_nonce}")).await;
            let nonce = some(reply(&mut peer, device).await);
            assert!(valid_id(&nonce));
            let context = format!(
                "kc-connect-v1:{}:{}:{client_nonce}:{nonce}",
                state.environment_id,
                state.peer_identity.public_key()
            );
            let mut seal = some(Cipher::new(&cfg.key(device), &format!("{context}:in")));
            let mut open = some(Cipher::new(&cfg.key(device), &format!("{context}:out")));
            let request = some(seal.seal(true, b"{\"kind\":\"info\"}"));
            deliver(&mut peer, device, device, &request).await;
            assert_eq!(reply(&mut peer, device).await.as_deref(), Some("ack"));
            let plain = some(open.open(&some(reply(&mut peer, device).await)));
            let (last, body) = some(plain.split_first());
            assert_eq!(*last, 1);
            assert_eq!(ok(serde_json::from_slice::<Value>(body)), expected);
            assert_eq!(reply(&mut peer, device).await, None, "closed when served");
        }

        let revoke = json!({"stream":"revoke","deviceId":approved,"data":null});
        ok(peer.send(Message::Text(revoke.to_string().into())).await);
        ok(peer.send(Message::Ping(Bytes::from_static(b"hi"))).await);
        loop {
            if let Message::Pong(data) = ok(some(soon(peer.next()).await))
                && data.as_ref() == b"hi"
            {
                break;
            }
        }
        assert!(
            auth::resolve_bearer(state, &cfg.bearer("client-1"))
                .await
                .is_none()
        );
        ok(peer.close(None).await);
        assert!(ok(soon(done).await), "a plain close reconnects");

        let (mut peer, done) = relay_peer(state, &cfg).await;
        for i in 0..MAX_STREAMS {
            deliver(
                &mut peer,
                &format!("s{i}"),
                &approved,
                &format!("window:{client_nonce}"),
            )
            .await;
        }
        deliver(
            &mut peer,
            "extra",
            &approved,
            &format!("window:{client_nonce}"),
        )
        .await;
        assert_eq!(reply(&mut peer, "extra").await, None);
        drop(peer);
        assert!(ok(soon(done).await), "a lost connection reconnects");

        for (code, reconnect) in [(1008u16, true), (4404, true), (4409, false), (4410, false)] {
            let (mut peer, done) = relay_peer(state, &cfg).await;
            let reason = CloseFrame {
                code: code.into(),
                reason: "".into(),
            };
            ok(peer.close(Some(reason)).await);
            assert_eq!(ok(soon(done).await), reconnect, "close code {code}");
        }
        handle.shutdown().await;
    }
}
