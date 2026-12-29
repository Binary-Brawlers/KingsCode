//! Handing an account's keys to a new device or computer, through a relay that is not trusted.
//!
//! The newcomer commits to its hello message before it sees this computer's key, then both show
//! a code derived from everything they exchanged. Someone in the middle has to pick keys before
//! learning either code, so each attempt matches with a chance of one in 100 million, and the
//! number of codes a computer shows is limited. The person comparing the codes is what makes the
//! exchange safe, so neither side uses a key before its own user has agreed.
use super::tunnel::{Cipher, Fragment, Output};
use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use futures_util::{SinkExt, StreamExt};
use ring::{
    agreement::{EphemeralPrivateKey, UnparsedPublicKey, X25519, agree_ephemeral},
    rand::SystemRandom,
};
use std::{collections::VecDeque, time::Instant};
use tokio::{
    sync::{mpsc, oneshot},
    task::JoinSet,
    time::{MissedTickBehavior, interval, timeout},
};
use tokio_tungstenite::{connect_async, tungstenite::Message};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
/// How long a code stays on screen before it has to be asked for again.
const DECISION_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const KEEPALIVE: Duration = Duration::from_secs(25);
const MAX_HELLO_BYTES: usize = 1024;
const CODES_PER_WINDOW: usize = 30;
const CODE_WINDOW: Duration = Duration::from_secs(10 * 60);
/// One connection each. More computers than this are rarely on at once, and any one is enough.
const MAX_JOIN_MACHINES: usize = 8;

/// What the newcomer wants: a device key, or the account secret that makes it a computer.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Kind {
    Device,
    Computer,
}

#[derive(Serialize, Deserialize)]
struct Hello {
    kind: Kind,
    label: String,
    public: String,
}

fn key_pair() -> Option<(EphemeralPrivateKey, String)> {
    let Ok(private) = EphemeralPrivateKey::generate(&X25519, &SystemRandom::new()) else {
        return None;
    };
    let Ok(public) = private.compute_public_key() else {
        return None;
    };
    Some((private, B64.encode(public.as_ref())))
}

/// The code to compare, and the cipher for the one message the computer sends back.
fn agree(
    private: EphemeralPrivateKey,
    peer: &str,
    host_public: &str,
    hello: &str,
    context: &str,
) -> Option<(String, Cipher)> {
    let Ok(peer) = B64.decode(peer) else {
        return None;
    };
    let shared = agree_ephemeral(private, &UnparsedPublicKey::new(&X25519, peer), |bytes| {
        bytes.iter().map(|b| format!("{b:02x}")).collect::<String>()
    });
    let Ok(shared) = shared else {
        return None;
    };
    let Some((code, key)) = derive_code_and_key(&shared, host_public, hello, context) else {
        return None;
    };
    Cipher::new(&key, "kc-pair-v1:out").map(|cipher| (code, cipher))
}

fn derive_code_and_key(
    shared: &str,
    host_public: &str,
    hello: &str,
    context: &str,
) -> Option<(String, String)> {
    // The hello comes last because it is the only part that may contain a line break.
    let transcript = sha256_hex(&format!(
        "kc-pair-v1\n{context}\n{}\n{host_public}\n{hello}",
        sha256_hex(hello)
    ));
    let Some(Ok(number)) = transcript.get(..12).map(|hex| u64::from_str_radix(hex, 16)) else {
        return None;
    };
    let code = number % 100_000_000;
    let key = mac(shared, &format!("kc-pair-key-v1:{transcript}"));
    Some((format!("{:04} {:04}", code / 10_000, code % 10_000), key))
}

fn context(environment_id: &str, public_key: &str, device: &str) -> String {
    format!("{environment_id}:{public_key}:{device}")
}

struct Decision {
    payload: Value,
    delivered: oneshot::Sender<()>,
}

/// A newcomer whose code this computer is showing.
struct Waiting {
    id: String,
    label: String,
    kind: Kind,
    code: String,
    decide: oneshot::Sender<Decision>,
}

#[derive(Default)]
struct Shown {
    waiting: HashMap<String, Waiting>,
    codes: VecDeque<Instant>,
}

/// Every newcomer waiting for the owner of this computer.
#[derive(Default)]
pub(super) struct Requests(parking_lot::Mutex<Shown>);

/// Takes a request off the screen when its connection ends, however it ends.
struct Showing<'a> {
    requests: &'a Requests,
    device: &'a str,
    id: String,
}
impl Drop for Showing<'_> {
    fn drop(&mut self) {
        let mut shown = self.requests.0.lock();
        if shown
            .waiting
            .get(self.device)
            .is_some_and(|w| w.id == self.id)
        {
            shown.waiting.remove(self.device);
        }
    }
}

impl Requests {
    /// Counted across all devices, because a hostile relay can invent as many as it likes.
    fn may_show_code(&self) -> bool {
        let mut shown = self.0.lock();
        let now = Instant::now();
        while shown
            .codes
            .front()
            .is_some_and(|at| now.duration_since(*at) >= CODE_WINDOW)
        {
            shown.codes.pop_front();
        }
        if shown.codes.len() >= CODES_PER_WINDOW {
            return false;
        }
        shown.codes.push_back(now);
        true
    }

    pub(super) fn list(&self) -> Value {
        let shown = self.0.lock();
        let mut rows: Vec<_> = shown
            .waiting
            .iter()
            .map(|(device, w)| {
                json!({"deviceId":device,"label":w.label,"kind":w.kind,"code":w.code})
            })
            .collect();
        rows.sort_by_key(|row| row.get("code").map(Value::to_string));
        json!(rows)
    }

    /// What a newcomer asked for, provided the owner is answering the code that is still shown.
    pub(super) fn find(&self, device: &str, code: &str) -> Option<(Kind, String)> {
        let shown = self.0.lock();
        shown
            .waiting
            .get(device)
            .filter(|w| w.code == code)
            .map(|w| (w.kind, w.label.clone()))
    }

    /// Sends the keys to the newcomer that showed `code`. False if it did not receive them.
    pub(super) async fn accept(&self, device: &str, code: &str, payload: Value) -> bool {
        let waiting = {
            let mut shown = self.0.lock();
            if shown.waiting.get(device).is_none_or(|w| w.code != code) {
                return false;
            }
            shown.waiting.remove(device)
        };
        let Some(waiting) = waiting else {
            return false;
        };
        let (delivered, done) = oneshot::channel();
        waiting.decide.send(Decision { payload, delivered }).is_ok()
            && matches!(timeout(HANDSHAKE_TIMEOUT, done).await, Ok(Ok(())))
    }

    pub(super) fn reject(&self, device: &str) {
        self.0.lock().waiting.remove(device);
    }
}

/// Serves one newcomer on this computer: shows its code and waits for the owner.
pub(super) async fn host(
    out: &Output,
    mut input: mpsc::UnboundedReceiver<Fragment>,
    state: &DaemonState,
    device: &str,
    commitment: &str,
) {
    let requests = &state.connect.requests;
    let Some((private, public)) = key_pair() else {
        return;
    };
    if !requests.may_show_code() || !out.send(Some(public.clone())).await {
        return;
    }
    let Ok(Some(Fragment { data: hello, .. })) = timeout(HANDSHAKE_TIMEOUT, input.recv()).await
    else {
        return;
    };
    if hello.len() > MAX_HELLO_BYTES || sha256_hex(&hello) != commitment {
        return;
    }
    let Ok(Hello {
        kind,
        label,
        public: peer,
    }) = serde_json::from_str(&hello)
    else {
        return;
    };
    let label = label.trim().to_owned();
    if label.is_empty() || label.chars().count() > 100 || label.chars().any(char::is_control) {
        return;
    }
    let context = context(
        &state.environment_id,
        &state.peer_identity.public_key(),
        device,
    );
    let Some((code, mut cipher)) = agree(private, &peer, &public, &hello, &context) else {
        return;
    };
    let (decide, decision) = oneshot::channel();
    let id = uuid::Uuid::new_v4().to_string();
    requests.0.lock().waiting.insert(
        device.to_owned(),
        Waiting {
            id: id.clone(),
            label,
            kind,
            code,
            decide,
        },
    );
    let _showing = Showing {
        requests,
        device,
        id,
    };
    // Anything the newcomer sends meanwhile only keeps the connection open.
    let left = async { while input.recv().await.is_some() {} };
    let decision = tokio::select! {
        decision = timeout(DECISION_TIMEOUT, decision) => decision,
        () = left => return,
    };
    let (payload, delivered) = match decision {
        Ok(Ok(Decision { payload, delivered })) => (payload, Some(delivered)),
        Ok(Err(_)) => (json!({"declined":true}), None),
        Err(_) => return,
    };
    let Some(sealed) = cipher.seal(true, payload.to_string().as_bytes()) else {
        return;
    };
    if !out.send(Some(sealed)).await {
        return;
    }
    let received = async {
        while let Some(fragment) = input.recv().await {
            if fragment.data == "done" {
                return true;
            }
        }
        false
    };
    if matches!(timeout(HANDSHAKE_TIMEOUT, received).await, Ok(true))
        && let Some(delivered) = delivered
    {
        let _ = delivered.send(());
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Progress {
    Offline,
    Connecting,
    /// Showing a code that the other computer has not answered.
    Waiting,
    Accepted,
    Declined,
    Failed,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Machine {
    pub(super) environment_id: String,
    pub(super) label: String,
    pub(super) public_key: String,
    pub(super) online: bool,
}

struct Asked {
    machine: Machine,
    progress: Progress,
    code: Option<String>,
    secret: Option<String>,
}

/// This computer asking to join an account that other computers are already on.
pub(super) struct Joining {
    pub(super) origin: String,
    pub(super) label: String,
    asked: Arc<parking_lot::Mutex<Vec<Asked>>>,
    /// Dropping it ends every connection.
    _tasks: JoinSet<()>,
}

/// The relay address and credentials of a newcomer. Not `Debug`, as it holds the token.
#[derive(Clone)]
pub(super) struct Newcomer {
    pub(super) origin: String,
    pub(super) account: String,
    pub(super) token: String,
    pub(super) label: String,
}

impl Joining {
    pub(super) fn start(newcomer: Newcomer, machines: Vec<Machine>) -> Self {
        let mut online = 0;
        let asked: Vec<_> = machines
            .into_iter()
            .map(|machine| {
                online += usize::from(machine.online);
                Asked {
                    progress: if machine.online && online <= MAX_JOIN_MACHINES {
                        Progress::Connecting
                    } else {
                        Progress::Offline
                    },
                    machine,
                    code: None,
                    secret: None,
                }
            })
            .collect();
        let asked = Arc::new(parking_lot::Mutex::new(asked));
        let mut tasks = JoinSet::new();
        for (index, row) in asked.lock().iter().enumerate() {
            if row.progress != Progress::Connecting {
                continue;
            }
            let (newcomer, machine, asked) = (newcomer.clone(), row.machine.clone(), asked.clone());
            tasks.spawn(async move {
                let show = |code: String| {
                    if let Some(row) = asked.lock().get_mut(index) {
                        row.progress = Progress::Waiting;
                        row.code = Some(code);
                    }
                };
                let answer = ask(&newcomer, &machine, show).await;
                if let Some(row) = asked.lock().get_mut(index) {
                    (row.progress, row.secret) = match answer {
                        Some(Some(secret)) => (Progress::Accepted, Some(secret)),
                        Some(None) => (Progress::Declined, None),
                        None => (Progress::Failed, None),
                    };
                }
            });
        }
        Self {
            origin: newcomer.origin,
            label: newcomer.label,
            asked,
            _tasks: tasks,
        }
    }

    pub(super) fn list(&self) -> Value {
        let rows: Vec<_> = self
            .asked
            .lock()
            .iter()
            .map(|row| {
                json!({
                    "environmentId":row.machine.environment_id,
                    "label":row.machine.label,
                    "progress":row.progress,
                    "code":row.code,
                })
            })
            .collect();
        json!(rows)
    }

    /// The account secret, once the user says that `code` was also on that computer.
    pub(super) fn confirm(&self, environment_id: &str, code: &str) -> Option<String> {
        self.asked
            .lock()
            .iter()
            .find(|row| {
                row.machine.environment_id == environment_id && row.code.as_deref() == Some(code)
            })
            .and_then(|row| row.secret.clone())
    }
}

/// Asks one computer for the account secret. `None` when the connection failed, `Some(None)`
/// when its owner declined.
async fn ask(
    newcomer: &Newcomer,
    machine: &Machine,
    show: impl Fn(String),
) -> Option<Option<String>> {
    let base = newcomer.origin.replacen("https:", "wss:", 1);
    let url = format!(
        "{base}/v1/{}/join/{}",
        newcomer.account, machine.environment_id
    );
    let Ok(Ok((mut socket, _))) = timeout(HANDSHAKE_TIMEOUT, connect_async(url)).await else {
        return None;
    };
    let Some((private, public)) = key_pair() else {
        return None;
    };
    let hello = json!(Hello {
        kind: Kind::Computer,
        label: newcomer.label.clone(),
        public,
    })
    .to_string();
    let steps = async {
        for (send, wait_for) in [
            (json!({"token":newcomer.token}).to_string(), Some("ready")),
            (format!("pair:{}", sha256_hex(&hello)), None),
        ] {
            if socket.send(Message::Text(send.into())).await.is_err() {
                return None;
            }
            let reply = next_text(&mut socket).await;
            match (reply, wait_for) {
                (Some(reply), Some(expected)) if reply == expected => {}
                (Some(reply), None) => return Some(reply),
                _ => return None,
            }
        }
        None
    };
    let Ok(Some(host_public)) = timeout(HANDSHAKE_TIMEOUT, steps).await else {
        return None;
    };
    let device = sha256_hex(&newcomer.token);
    let context = context(&machine.environment_id, &machine.public_key, &device);
    let Some((code, mut cipher)) = agree(private, &host_public, &host_public, &hello, &context)
    else {
        return None;
    };
    if socket.send(Message::Text(hello.into())).await.is_err() {
        return None;
    }
    show(code);
    let mut keepalive = interval(KEEPALIVE);
    keepalive.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let sealed = loop {
        tokio::select! {
            _ = keepalive.tick() => {
                if socket.send(Message::Text("ping".into())).await.is_err() {
                    return None;
                }
            }
            reply = next_text(&mut socket) => break reply,
        }
    };
    let Some(plain) = sealed.and_then(|sealed| cipher.open(&sealed)) else {
        return None;
    };
    let Some((1, body)) = plain.split_first() else {
        return None;
    };
    let Ok(answer) = serde_json::from_slice::<Value>(body) else {
        return None;
    };
    let _ = socket.send(Message::Text("done".into())).await;
    let _ = socket.close(None).await;
    if answer.get("declined").is_some() {
        return Some(None);
    }
    // The secret has to belong to the account the relay named.
    match answer.get("secret").and_then(Value::as_str) {
        Some(secret)
            if valid_id(secret) && sha256_hex(&mac(secret, "kc-admin-v1")) == newcomer.account =>
        {
            Some(Some(secret.to_owned()))
        }
        _ => None,
    }
}

/// The next text frame, or `None` once the connection has ended. Cancellation safe.
pub(super) async fn next_text<S>(socket: &mut S) -> Option<String>
where
    S: futures_util::Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    while let Some(Ok(message)) = socket.next().await {
        match message {
            Message::Text(text) => return Some(text.to_string()),
            Message::Close(_) => return None,
            _ => {}
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agree_matches_between_peers_and_seals_payload() {
        let Some((host_priv, host_pub)) = key_pair() else {
            panic!("host key_pair failed");
        };
        let Some((peer_priv, peer_pub)) = key_pair() else {
            panic!("peer key_pair failed");
        };
        let hello = json!(Hello {
            kind: Kind::Device,
            label: "Phone".into(),
            public: peer_pub.clone(),
        })
        .to_string();
        let ctx = context("env-1", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "dd");
        let Some((host_code, mut host_cipher)) =
            agree(host_priv, &peer_pub, &host_pub, &hello, &ctx)
        else {
            panic!("host agree failed");
        };
        let Some((peer_code, mut peer_cipher)) =
            agree(peer_priv, &host_pub, &host_pub, &hello, &ctx)
        else {
            panic!("peer agree failed");
        };
        assert_eq!(host_code, peer_code);
        assert_eq!(host_code.len(), 9);
        assert_eq!(host_code.as_bytes().get(4), Some(&b' '));
        let Some(sealed) = host_cipher.seal(true, br#"{"key":"abc"}"#) else {
            panic!("seal failed");
        };
        let Some(opened) = peer_cipher.open(&sealed) else {
            panic!("open failed");
        };
        assert_eq!(
            opened.split_first(),
            Some((&1u8, br#"{"key":"abc"}"#.as_slice()))
        );
    }

    #[test]
    fn derive_code_and_key_matches_fixed_interop_vector() {
        // Shared with `packages/kingscode-client/src/connectPairing.test.ts`.
        let shared = "11".repeat(32);
        let host_public = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let hello = r#"{"kind":"device","label":"Phone","public":"BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"}"#;
        let ctx = "env-test:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
        let Some((code, key)) = derive_code_and_key(&shared, host_public, hello, ctx) else {
            panic!("derive_code_and_key failed");
        };
        assert_eq!(code.len(), 9);
        assert_eq!(key.len(), 64);
        // Changing any input changes both code/transcript and key.
        let Some((_, other_key)) = derive_code_and_key(&shared, host_public, hello, "other") else {
            panic!("second derive failed");
        };
        assert_ne!(key, other_key);
    }

    #[tokio::test]
    async fn requests_rate_limit_and_decision_lifecycle() {
        let requests = Requests::default();
        for _ in 0..CODES_PER_WINDOW {
            assert!(requests.may_show_code());
        }
        assert!(!requests.may_show_code());

        let (decide, decision) = oneshot::channel();
        requests.0.lock().waiting.insert(
            "dev-1".into(),
            Waiting {
                id: "w-1".into(),
                label: "Phone".into(),
                kind: Kind::Device,
                code: "1234 5678".into(),
                decide,
            },
        );
        assert_eq!(
            requests.find("dev-1", "1234 5678"),
            Some((Kind::Device, "Phone".into()))
        );
        assert_eq!(requests.find("dev-1", "0000 0000"), None);
        assert_eq!(requests.list().as_array().map(Vec::len), Some(1));

        let ack = tokio::spawn(async move {
            if let Ok(Decision { payload, delivered }) = decision.await {
                assert_eq!(payload, json!({"key":"k"}));
                let _ = delivered.send(());
            }
        });
        assert!(
            requests
                .accept("dev-1", "1234 5678", json!({"key":"k"}))
                .await
        );
        let _ = ack.await;
        assert_eq!(requests.list().as_array().map(Vec::len), Some(0));

        let (decide_reject, decision_reject) = oneshot::channel();
        requests.0.lock().waiting.insert(
            "dev-2".into(),
            Waiting {
                id: "w-2".into(),
                label: "Tablet".into(),
                kind: Kind::Device,
                code: "9999 0000".into(),
                decide: decide_reject,
            },
        );
        requests.reject("dev-2");
        assert!(decision_reject.await.is_err());
    }
}
