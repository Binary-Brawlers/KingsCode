//! Device side of a relayed preview. The desktop app carries each loopback TCP connection
//! over its own relay socket to the host's preview tunnel.
use super::tunnel::Cipher;
use crate::auth::generate_random_hex_256;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use futures_util::{
    SinkExt, StreamExt,
    stream::{SplitSink, SplitStream},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    sync::mpsc,
    time::{MissedTickBehavior, interval, timeout},
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async_with_config,
    tungstenite::{Message, Utf8Bytes, protocol::WebSocketConfig},
};
use tracing::instrument::WithSubscriber;

/// Covers the relay handshake and the host's own 15 second connection to its tunnel.
const OPEN_TIMEOUT: Duration = Duration::from_secs(20);
const HEARTBEAT: Duration = Duration::from_secs(25);
/// Small enough that a chunk, encoded in its JSON message, always fits one fragment.
const CHUNK_BYTES: usize = 64 * 1024;
/// The relay caps a frame at 1 MiB.
const MAX_FRAME_BYTES: usize = 1024 * 1024;
/// Fits the preview tunnel's largest message (1 MiB) as base64 inside JSON.
const MAX_MESSAGE_BYTES: usize = 2 * 1024 * 1024;

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// A device's Connect credentials and the machine to reach. Deliberately not `Debug`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewLink {
    origin: String,
    account: String,
    token: String,
    key: String,
    environment_id: String,
    public_key: String,
}

/// One preview tunnel on a relayed host. Deliberately not `Debug`, as it holds secrets.
#[derive(Clone)]
pub struct PreviewEndpoint {
    url: String,
    token: String,
    key: String,
    /// The part of the key derivation context that identifies the host.
    identity: String,
    request: Value,
}

impl PreviewEndpoint {
    /// Returns `None` for a malformed link. `path` is the tunnel path the host issued and
    /// `bearer` the device's session on that host; the relay sees neither.
    pub fn new(link: PreviewLink, bearer: &str, path: &str) -> Option<Self> {
        let public_key = B64.decode(&link.public_key);
        if !super::origin(&link.origin)
            || ![&link.account, &link.token, &link.key]
                .into_iter()
                .all(|id| super::valid_id(id))
            || !valid_environment_id(&link.environment_id)
            || !public_key.is_ok_and(|key| key.len() == 32)
            || !path.starts_with('/')
        {
            return None;
        }
        // The desktop app can get here without having started a daemon in this process.
        if rustls::crypto::CryptoProvider::get_default().is_none() {
            let _ = rustls::crypto::ring::default_provider().install_default();
        }
        let base = link.origin.replacen("https:", "wss:", 1);
        Some(Self {
            url: format!("{base}/v1/{}/join/{}", link.account, link.environment_id),
            token: link.token,
            key: link.key,
            identity: format!("{}:{}", link.environment_id, link.public_key),
            request: json!({
                "kind": "ws",
                "path": path,
                "headers": {"authorization": format!("Bearer {bearer}")},
            }),
        })
    }

    /// Carries one TCP connection until either side closes it.
    pub async fn relay(&self, mut tcp: TcpStream) {
        // Tungstenite traces outgoing frames, and the first one holds the device token.
        let opening = self
            .open()
            .with_subscriber(tracing::subscriber::NoSubscriber::default());
        let Ok(Some((mut writer, mut reader, mut traffic))) = timeout(OPEN_TIMEOUT, opening).await
        else {
            return;
        };
        let (mut tcp_read, mut tcp_write) = tcp.split();
        // Independent directions, so a full buffer in one cannot stall the other.
        let upstream = async {
            let mut buffer = vec![0; CHUNK_BYTES];
            let mut outstanding = 1usize; // opening request
            // Browsers keep idle connections open, and proxies drop silent WebSockets.
            let mut heartbeat = interval(HEARTBEAT);
            heartbeat.set_missed_tick_behavior(MissedTickBehavior::Delay);
            loop {
                let sent = tokio::select! {
                    _ = heartbeat.tick() => {
                        writer.sink.send(Message::Ping(Default::default())).await.is_ok()
                    }
                    Some(event)=traffic.recv()=> match event {
                        Progress::Sent => {outstanding=outstanding.saturating_sub(1);true}
                        Progress::Received => writer.sink.send(Message::Text("ack".into())).await.is_ok(),
                    },
                    read = tcp_read.read(&mut buffer), if outstanding < super::tunnel::WINDOW => {
                        outstanding+=1;
                        let Ok(length) = read else { return };
                        let Some(bytes) = buffer.get(..length).filter(|b| !b.is_empty()) else {
                            return;
                        };
                        writer.send(&json!({"binary": B64.encode(bytes)})).await
                    }
                };
                if !sent {
                    return;
                }
            }
        };
        let downstream = async {
            while let Some(message) = reader.read().await {
                let Some(encoded) = message.get("binary").and_then(Value::as_str) else {
                    return;
                };
                let Ok(bytes) = B64.decode(encoded) else {
                    return;
                };
                if tcp_write.write_all(&bytes).await.is_err() {
                    return;
                }
            }
        };
        tokio::select! {
            () = upstream => {}
            () = downstream => {}
        }
        drop(tcp);
        let _ = timeout(Duration::from_millis(100), writer.sink.close()).await;
    }

    /// Joins the host's relay stream and waits until its preview tunnel is open.
    async fn open(&self) -> Option<(Writer, Reader, mpsc::Receiver<Progress>)> {
        let limits = WebSocketConfig::default()
            .max_message_size(Some(MAX_FRAME_BYTES))
            .max_frame_size(Some(MAX_FRAME_BYTES));
        let Ok((socket, _)) = connect_async_with_config(&self.url, Some(limits), true).await else {
            return None;
        };
        let (mut sink, mut stream) = socket.split();
        let join = json!({"token": self.token}).to_string();
        if sink.send(Message::Text(join.into())).await.is_err() {
            return None;
        }
        if next_text(&mut stream).await.as_deref() != Some("ready") {
            return None;
        }
        let Ok(client_nonce) = generate_random_hex_256() else {
            return None;
        };
        let hello = Message::Text(format!("window:{client_nonce}").into());
        if sink.send(hello).await.is_err() {
            return None;
        }
        let Some(nonce) = next_text(&mut stream).await else {
            return None;
        };
        if !super::valid_id(&nonce) {
            return None;
        }
        let context = format!("kc-connect-v1:{}:{client_nonce}:{nonce}", self.identity);
        // Directions are named from the host's point of view.
        let (Some(seal), Some(open)) = (
            Cipher::new(&self.key, &format!("{context}:in")),
            Cipher::new(&self.key, &format!("{context}:out")),
        ) else {
            return None;
        };
        let mut writer = Writer { sink, cipher: seal };
        let (events, traffic) = mpsc::channel(16);
        let mut reader = Reader {
            events,
            stream,
            cipher: open,
        };
        if !writer.send(&self.request).await {
            return None;
        }
        // Anything else, such as `pending`, means the host refused this device.
        match reader.read().await {
            Some(reply) if reply.get("open") == Some(&Value::Bool(true)) => {
                Some((writer, reader, traffic))
            }
            _ => None,
        }
    }
}

/// Matches the ids that clients accept from the directory, which are safe in a URL path.
fn valid_environment_id(id: &str) -> bool {
    id.len() <= 128
        && id.starts_with(|c: char| c.is_ascii_alphanumeric())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

struct Writer {
    sink: SplitSink<Socket, Message>,
    cipher: Cipher,
}
impl Writer {
    /// Sends one message as a single fragment. Callers keep messages below the frame cap.
    async fn send(&mut self, value: &Value) -> bool {
        let Some(data) = self.cipher.seal(true, value.to_string().as_bytes()) else {
            return false;
        };
        self.sink.send(Message::Text(data.into())).await.is_ok()
    }
}

enum Progress {
    Sent,
    Received,
}

struct Reader {
    events: mpsc::Sender<Progress>,
    stream: SplitStream<Socket>,
    cipher: Cipher,
}
impl Reader {
    /// Reads one message. `None` ends the stream, also on a fragment that fails authentication.
    async fn read(&mut self) -> Option<Value> {
        let mut message = Vec::new();
        while let Some(data) = next_text(&mut self.stream).await {
            if data.as_str() == "ack" {
                if self.events.send(Progress::Sent).await.is_err() {
                    return None;
                }
                continue;
            }
            let plain = self.cipher.open(&data);
            let (last, chunk) = match plain.as_deref().and_then(<[u8]>::split_first) {
                Some((0, chunk)) => (false, chunk),
                Some((1, chunk)) => (true, chunk),
                _ => return None,
            };
            if message.len() + chunk.len() > MAX_MESSAGE_BYTES {
                return None;
            }
            message.extend_from_slice(chunk);
            if self.events.send(Progress::Received).await.is_err() {
                return None;
            }
            if last {
                return serde_json::from_slice(&message).ok();
            }
        }
        None
    }
}

async fn next_text(stream: &mut SplitStream<Socket>) -> Option<Utf8Bytes> {
    while let Some(Ok(message)) = stream.next().await {
        match message {
            Message::Text(text) => return Some(text),
            Message::Ping(_) | Message::Pong(_) => {}
            _ => return None,
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fmt::Debug;
    use tokio::net::TcpListener;
    use tokio_tungstenite::{
        accept_hdr_async,
        tungstenite::handshake::server::{Request, Response},
    };

    const PATH: &str = "/api/preview-tunnel/test-token";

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
    fn link() -> Value {
        json!({
            "origin": "https://relay.example",
            "account": "a".repeat(64),
            "token": "b".repeat(64),
            "key": "c".repeat(64),
            "environmentId": "env-test",
            "publicKey": B64.encode([0u8; 32]),
        })
    }
    fn endpoint(link: Value) -> Option<PreviewEndpoint> {
        PreviewEndpoint::new(ok(serde_json::from_value(link)), "test-bearer", PATH)
    }

    #[test]
    fn rejects_malformed_links() {
        let url = some(endpoint(link())).url;
        let account = "a".repeat(64);
        assert_eq!(
            url,
            format!("wss://relay.example/v1/{account}/join/env-test")
        );
        for (field, value) in [
            ("origin", "http://relay.example"),
            ("origin", "https://relay.example/path"),
            ("account", "../other"),
            ("token", "short"),
            ("key", ""),
            ("environmentId", "../host"),
            ("environmentId", "env/host"),
            ("environmentId", ""),
            ("publicKey", "AAAA"),
        ] {
            let mut link = link();
            if let Some(entry) = link.get_mut(field) {
                *entry = json!(value);
            }
            assert!(endpoint(link).is_none(), "accepted {field}: {value}");
        }
    }

    /// Plays the relay and the host behind it on one socket.
    async fn host(listener: TcpListener) {
        let (tcp, _) = ok(listener.accept().await);
        // The WebSocket upgrade callback's error response is defined by tungstenite.
        #[allow(clippy::result_large_err)]
        let check = |request: &Request, response: Response| {
            let account = "a".repeat(64);
            assert_eq!(request.uri().path(), format!("/v1/{account}/join/env-test"));
            assert!(!request.headers().contains_key("authorization"));
            Ok(response)
        };
        let mut ws = ok(accept_hdr_async(tcp, check).await);
        let mut texts = vec![];
        for reply in ["ready".to_owned(), "d".repeat(64)] {
            texts.push(ok(ok(some(ws.next().await)).into_text()));
            ok(ws.send(Message::Text(reply.into())).await);
        }
        let join: Value = ok(serde_json::from_str(some(texts.first()).as_str()));
        assert_eq!(join, json!({"token": "b".repeat(64)}));
        let context = format!(
            "kc-connect-v1:env-test:{}:{}:{}",
            B64.encode([0u8; 32]),
            some(some(texts.last()).strip_prefix("window:")),
            "d".repeat(64)
        );
        let key = "c".repeat(64);
        let mut open = some(Cipher::new(&key, &format!("{context}:in")));
        let mut seal = some(Cipher::new(&key, &format!("{context}:out")));
        let mut first = true;
        while let Some(Ok(message)) = ws.next().await {
            let Message::Text(data) = message else {
                continue;
            };
            if data.as_str() == "ack" {
                continue;
            }
            ok(ws.send(Message::Text("ack".into())).await);
            let plain = some(open.open(&data));
            let (last, body) = some(plain.split_first());
            assert_eq!(*last, 1);
            let value: Value = ok(serde_json::from_slice(body));
            let reply = if std::mem::take(&mut first) {
                assert_eq!(
                    value,
                    json!({"kind": "ws", "path": PATH,
                        "headers": {"authorization": "Bearer test-bearer"}})
                );
                json!({"open": true})
            } else {
                value
            };
            // Split in two, as the daemon does with large messages.
            let text = reply.to_string();
            let (head, tail) = text.as_bytes().split_at(5);
            for (last, chunk) in [(false, head), (true, tail)] {
                let data = some(seal.seal(last, chunk));
                ok(ws.send(Message::Text(data.into())).await);
            }
        }
    }

    #[tokio::test]
    async fn relays_a_connection_through_the_encrypted_stream() {
        let run = async {
            let relay = ok(TcpListener::bind("127.0.0.1:0").await);
            let mut endpoint = some(endpoint(link()));
            endpoint.url = endpoint.url.replacen(
                "wss://relay.example",
                &format!("ws://{}", ok(relay.local_addr())),
                1,
            );
            let host = tokio::spawn(host(relay));
            let local = ok(TcpListener::bind("127.0.0.1:0").await);
            let mut client = ok(TcpStream::connect(ok(local.local_addr())).await);
            let (tcp, _) = ok(local.accept().await);
            let relayed = tokio::spawn(async move { endpoint.relay(tcp).await });

            // Larger than one chunk, so ordering across messages matters.
            let payload: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
            let (mut read, mut write) = client.split();
            let mut echoed = vec![0; payload.len()];
            let (sent, received) =
                tokio::join!(write.write_all(&payload), read.read_exact(&mut echoed));
            ok(sent);
            ok(received);
            assert!(echoed == payload, "bytes changed in transit");

            drop(client);
            ok(relayed.await);
            ok(host.await);
        };
        ok(timeout(Duration::from_secs(20), run).await);
    }
}
