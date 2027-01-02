//! Primed standby process pool for Codex (`codex app-server`) and ACP agents.
//!
//! Cold-starting 300+ MB agent executables on Windows takes several seconds across `CreateProcess`,
//! antivirus scanning, runtime startup, and the first `thread/start` or `session/new`. When the
//! user focuses a draft composer (or before a thread claims its process), this pool spawns a
//! standby process in the background, runs the handshake (and a disposable priming call where
//! supported), and hands the ready process directly to the next matching thread.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use kingscode_core::CoreStore;
use parking_lot::Mutex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{oneshot, watch};
use tracing::{debug, warn};

use crate::acp::{RunningProcess, eager_auth_method, initialize_params, spawn_acp_process};

const MAX_STANDBY_PROCESSES: usize = 2;
const STANDBY_TTL: Duration = Duration::from_secs(5 * 60);
const PRIMING_TIMEOUT: Duration = Duration::from_secs(15);
const AUTH_REQUIRED_CODE: i64 = -32000;
const METHOD_NOT_FOUND_CODE: i64 = -32601;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) enum WarmKind {
    Codex,
    Acp,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct WarmKey {
    kind: WarmKind,
    command: String,
    args: Vec<String>,
    env_digest: [u8; 32],
}

impl WarmKey {
    pub(crate) fn codex(command: &str, args: &[String], env: &BTreeMap<String, String>) -> Self {
        Self::new(WarmKind::Codex, command, args, env)
    }

    pub(crate) fn acp(command: &str, args: &[String], env: &BTreeMap<String, String>) -> Self {
        Self::new(WarmKind::Acp, command, args, env)
    }

    fn new(kind: WarmKind, command: &str, args: &[String], env: &BTreeMap<String, String>) -> Self {
        let mut hasher = Sha256::new();
        for (key, value) in env {
            hasher.update(key.as_bytes());
            hasher.update([0]);
            hasher.update(value.as_bytes());
            hasher.update([0]);
        }
        let env_digest: [u8; 32] = hasher.finalize().into();
        Self {
            kind,
            command: command.to_string(),
            args: args.to_vec(),
            env_digest,
        }
    }
}

pub(crate) struct WarmCodexProcess {
    pub(crate) process: RunningProcess,
}

pub(crate) struct WarmAcpProcess {
    pub(crate) process: RunningProcess,
    pub(crate) supports_load: bool,
    pub(crate) supports_resume: bool,
    pub(crate) supports_mcp_http: bool,
    pub(crate) supports_image_prompts: bool,
}

enum ReadyProcess {
    Codex(WarmCodexProcess),
    Acp(WarmAcpProcess),
}

impl ReadyProcess {
    fn is_alive(&mut self) -> bool {
        match self {
            Self::Codex(codex) => codex.process.is_alive(),
            Self::Acp(acp) => acp.process.is_alive(),
        }
    }

    async fn terminate(&mut self, store: &CoreStore) {
        match self {
            Self::Codex(codex) => {
                let _ = codex.process.terminate(store).await;
            }
            Self::Acp(acp) => {
                let _ = acp.process.terminate(store).await;
            }
        }
    }
}

struct ReadySlot {
    process: ReadyProcess,
    created_at: Instant,
}

struct WarmingSlot {
    id: u64,
    started_at: Instant,
    cancel: watch::Sender<bool>,
    claimer: Arc<Mutex<Option<oneshot::Sender<Option<ReadyProcess>>>>>,
}

enum PoolSlot {
    Warming(WarmingSlot),
    Ready(Box<ReadySlot>),
}

impl PoolSlot {
    fn timestamp(&self) -> Instant {
        match self {
            Self::Warming(slot) => slot.started_at,
            Self::Ready(slot) => slot.created_at,
        }
    }
}

pub(crate) struct WarmProcessPool {
    store: CoreStore,
    shutting_down: AtomicBool,
    next_id: AtomicU64,
    slots: Mutex<HashMap<WarmKey, PoolSlot>>,
    /// Every process still being primed, including those a thread already claimed (which are no
    /// longer in `slots`), so shutdown can stop them all. Changed under the `slots` lock.
    priming: watch::Sender<HashMap<u64, watch::Sender<bool>>>,
}

/// Ends a priming entry when its task is over, whatever became of the process.
struct Priming {
    pool: Arc<WarmProcessPool>,
    id: u64,
}

impl Drop for Priming {
    fn drop(&mut self) {
        self.pool.priming.send_modify(|priming| {
            priming.remove(&self.id);
        });
    }
}

impl WarmProcessPool {
    pub(crate) fn new(store: CoreStore) -> Self {
        Self {
            store,
            shutting_down: AtomicBool::new(false),
            next_id: AtomicU64::new(1),
            slots: Mutex::new(HashMap::new()),
            priming: watch::Sender::new(HashMap::new()),
        }
    }

    pub(crate) fn warm_codex(
        self: &Arc<Self>,
        command: String,
        args: Vec<String>,
        env: BTreeMap<String, String>,
    ) {
        let key = WarmKey::codex(&command, &args, &env);
        self.warm_key(key, command, args, env);
    }

    pub(crate) fn warm_acp(
        self: &Arc<Self>,
        command: String,
        args: Vec<String>,
        env: BTreeMap<String, String>,
    ) {
        let key = WarmKey::acp(&command, &args, &env);
        self.warm_key(key, command, args, env);
    }

    fn warm_key(
        self: &Arc<Self>,
        key: WarmKey,
        command: String,
        args: Vec<String>,
        env: BTreeMap<String, String>,
    ) {
        if self.shutting_down.load(Ordering::SeqCst) {
            return;
        }
        let mut evicted_ready = Vec::new();
        let (slot_id, cancel_rx, claimer) = {
            let mut slots = self.slots.lock();
            if self.shutting_down.load(Ordering::SeqCst) {
                return;
            }
            if let Some(existing) = slots.get_mut(&key) {
                let keep = match existing {
                    PoolSlot::Warming(_) => true,
                    PoolSlot::Ready(ready) => {
                        ready.created_at.elapsed() <= STANDBY_TTL && ready.process.is_alive()
                    }
                };
                if keep {
                    return;
                }
                if let Some(PoolSlot::Ready(expired)) = slots.remove(&key) {
                    evicted_ready.push(expired.process);
                }
            }

            let expired_keys: Vec<WarmKey> = slots
                .iter_mut()
                .filter_map(|(k, slot)| match slot {
                    PoolSlot::Ready(ready) => {
                        if ready.created_at.elapsed() > STANDBY_TTL || !ready.process.is_alive() {
                            Some(k.clone())
                        } else {
                            None
                        }
                    }
                    PoolSlot::Warming(_) => None,
                })
                .collect();
            for expired_key in expired_keys {
                if let Some(PoolSlot::Ready(expired)) = slots.remove(&expired_key) {
                    evicted_ready.push(expired.process);
                }
            }

            while slots.len() >= MAX_STANDBY_PROCESSES {
                let Some(oldest_key) = slots
                    .iter()
                    .min_by_key(|(_, slot)| slot.timestamp())
                    .map(|(k, _)| k.clone())
                else {
                    break;
                };
                if let Some(evicted) = slots.remove(&oldest_key) {
                    match evicted {
                        PoolSlot::Warming(warming) => {
                            let _ = warming.cancel.send(true);
                        }
                        PoolSlot::Ready(ready) => evicted_ready.push(ready.process),
                    }
                }
            }

            let slot_id = self.next_id.fetch_add(1, Ordering::SeqCst);
            let (cancel_tx, cancel_rx) = watch::channel(false);
            let claimer = Arc::new(Mutex::new(None));
            self.priming.send_modify(|priming| {
                priming.insert(slot_id, cancel_tx.clone());
            });
            slots.insert(
                key.clone(),
                PoolSlot::Warming(WarmingSlot {
                    id: slot_id,
                    started_at: Instant::now(),
                    cancel: cancel_tx,
                    claimer: Arc::clone(&claimer),
                }),
            );
            (slot_id, cancel_rx, claimer)
        };

        if !evicted_ready.is_empty() {
            let store = self.store.clone();
            tokio::spawn(async move {
                for mut process in evicted_ready {
                    process.terminate(&store).await;
                }
            });
        }

        let pool = Arc::clone(self);
        let priming = Priming {
            pool: Arc::clone(self),
            id: slot_id,
        };
        tokio::spawn(async move {
            let _priming = priming;
            let mut result = match key.kind {
                WarmKind::Codex => {
                    prime_codex_process(&pool.store, &command, &args, &env, cancel_rx).await
                }
                WarmKind::Acp => {
                    prime_acp_process(&pool.store, &command, &args, &env, cancel_rx).await
                }
            };

            let shutting_down = pool.shutting_down.load(Ordering::SeqCst);
            let (pending_claimer, orphan) = {
                let mut slots = pool.slots.lock();
                let pending_claimer = claimer.lock().take();
                if pending_claimer.is_some() {
                    if shutting_down {
                        (pending_claimer, result.take())
                    } else {
                        (pending_claimer, None)
                    }
                } else {
                    let still_expected = !shutting_down
                        && matches!(slots.get(&key), Some(PoolSlot::Warming(w)) if w.id == slot_id);
                    if still_expected {
                        match result.take() {
                            Some(process) => {
                                slots.insert(
                                    key,
                                    PoolSlot::Ready(Box::new(ReadySlot {
                                        process,
                                        created_at: Instant::now(),
                                    })),
                                );
                            }
                            None => {
                                slots.remove(&key);
                            }
                        }
                        (None, None)
                    } else {
                        (None, result.take())
                    }
                }
            };
            if let Some(tx) = pending_claimer {
                if shutting_down {
                    let _ = tx.send(None);
                } else if let Err(Some(mut undelivered)) = tx.send(result) {
                    undelivered.terminate(&pool.store).await;
                }
            }
            if let Some(mut process) = orphan {
                process.terminate(&pool.store).await;
            }
        });
    }

    pub(crate) async fn take_codex(&self, key: &WarmKey) -> Option<WarmCodexProcess> {
        match self.take(key).await {
            Some(ReadyProcess::Codex(codex)) => Some(codex),
            Some(mut other) => {
                other.terminate(&self.store).await;
                None
            }
            None => None,
        }
    }

    pub(crate) async fn take_acp(&self, key: &WarmKey) -> Option<WarmAcpProcess> {
        match self.take(key).await {
            Some(ReadyProcess::Acp(acp)) => Some(acp),
            Some(mut other) => {
                other.terminate(&self.store).await;
                None
            }
            None => None,
        }
    }

    async fn take(&self, key: &WarmKey) -> Option<ReadyProcess> {
        enum Claim {
            Miss,
            Ready(Box<ReadySlot>),
            Waiting(oneshot::Receiver<Option<ReadyProcess>>, watch::Sender<bool>),
        }
        let claim = {
            let mut slots = self.slots.lock();
            match slots.remove(key) {
                None => Claim::Miss,
                Some(PoolSlot::Ready(slot)) => Claim::Ready(slot),
                Some(PoolSlot::Warming(warming)) => {
                    let (tx, rx) = oneshot::channel();
                    *warming.claimer.lock() = Some(tx);
                    Claim::Waiting(rx, warming.cancel)
                }
            }
        };
        match claim {
            Claim::Miss => None,
            Claim::Ready(mut slot) => {
                if slot.created_at.elapsed() <= STANDBY_TTL && slot.process.is_alive() {
                    Some(slot.process)
                } else {
                    slot.process.terminate(&self.store).await;
                    None
                }
            }
            Claim::Waiting(rx, cancel) => match tokio::time::timeout(PRIMING_TIMEOUT, rx).await {
                Ok(Ok(Some(mut process))) => {
                    if process.is_alive() {
                        Some(process)
                    } else {
                        process.terminate(&self.store).await;
                        None
                    }
                }
                Err(_) => {
                    let _ = cancel.send(true);
                    None
                }
                _ => None,
            },
        }
    }

    pub(crate) async fn evict_expired(&self) {
        self.evict_older_than(STANDBY_TTL).await;
    }

    /// Stops ready standby processes older than `age`, and any that exited.
    pub(crate) async fn evict_older_than(&self, age: Duration) {
        let expired: Vec<ReadyProcess> = {
            let mut slots = self.slots.lock();
            let keys: Vec<WarmKey> = slots
                .iter_mut()
                .filter_map(|(key, slot)| match slot {
                    PoolSlot::Ready(ready) => {
                        if ready.created_at.elapsed() > age || !ready.process.is_alive() {
                            Some(key.clone())
                        } else {
                            None
                        }
                    }
                    PoolSlot::Warming(_) => None,
                })
                .collect();
            let mut out = Vec::with_capacity(keys.len());
            for key in keys {
                if let Some(PoolSlot::Ready(slot)) = slots.remove(&key) {
                    out.push(slot.process);
                }
            }
            out
        };
        for mut process in expired {
            process.terminate(&self.store).await;
        }
    }

    /// Stops every standby process, and waits up to `limit` for those still being primed.
    pub(crate) async fn shutdown_all(&self, limit: Duration) {
        self.shutting_down.store(true, Ordering::SeqCst);
        let ready = {
            let mut slots = self.slots.lock();
            for cancel in self.priming.borrow().values() {
                let _ = cancel.send(true);
            }
            let drained = std::mem::take(&mut *slots);
            let mut out = Vec::new();
            for (_, slot) in drained {
                if let PoolSlot::Ready(ready) = slot {
                    out.push(ready.process);
                }
            }
            out
        };
        let mut priming = self.priming.subscribe();
        let stop = async {
            for mut process in ready {
                process.terminate(&self.store).await;
            }
            let _ = priming.wait_for(HashMap::is_empty).await;
        };
        if tokio::time::timeout(limit, stop).await.is_err() {
            warn!("timed out waiting for standby agent processes to stop");
        }
    }
}

async fn send_json_frame(process: &RunningProcess, frame: &Value) -> Result<(), String> {
    let Some(ref stdin_tx) = process.stdin_tx else {
        return Err("stdin pipe is closed".to_string());
    };
    let line = match serde_json::to_string(frame) {
        Ok(line) => line,
        Err(err) => return Err(err.to_string()),
    };
    match stdin_tx.send(line).await {
        Ok(()) => Ok(()),
        Err(_) => Err("stdin writer task closed".to_string()),
    }
}

async fn wait_for_cancel(mut cancel: watch::Receiver<bool>) {
    if *cancel.borrow() {
        return;
    }
    loop {
        if cancel.changed().await.is_err() || *cancel.borrow() {
            return;
        }
    }
}

async fn wait_for_rpc_response(
    process: &mut RunningProcess,
    expected_id: &str,
) -> Result<Result<Value, (Option<i64>, String)>, String> {
    loop {
        let line = match process.stdout_rx.recv().await {
            Some(Ok(line)) => line,
            Some(Err(err)) => return Err(err),
            None => return Err("agent exited during warmup".to_string()),
        };
        let Ok(message) = serde_json::from_str::<Value>(line.trim()) else {
            continue;
        };
        let Some(id) = message.get("id").filter(|id| !id.is_null()) else {
            continue;
        };
        if let Some(method) = message.get("method").and_then(Value::as_str) {
            let refusal = json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {
                    "code": METHOD_NOT_FOUND_CODE,
                    "message": format!("Method '{method}' is not implemented during warmup")
                }
            });
            if let Err(err) = send_json_frame(process, &refusal).await {
                return Err(err);
            }
            continue;
        }
        if id.as_str() != Some(expected_id) {
            continue;
        }
        if let Some(error) = message.get("error") {
            let code = error.get("code").and_then(Value::as_i64);
            let detail = match error.get("message").and_then(Value::as_str) {
                Some(text) => text.to_string(),
                None => error.to_string(),
            };
            return Ok(Err((code, detail)));
        }
        let result = match message.get("result") {
            Some(val) => val.clone(),
            None => Value::Null,
        };
        return Ok(Ok(result));
    }
}

async fn prime_codex_process(
    store: &CoreStore,
    command: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
    cancel: watch::Receiver<bool>,
) -> Option<ReadyProcess> {
    let cwd = std::env::temp_dir();
    let mut process = match spawn_acp_process(command, args, &cwd, env, None, store).await {
        Ok(process) => process,
        Err(err) => {
            debug!(command, error = %err, "codex standby spawn failed");
            return None;
        }
    };

    let init_future = async {
        let init_frame = json!({
            "jsonrpc": "2.0",
            "id": "warm-1",
            "method": "initialize",
            "params": crate::codex::initialize_params(),
        });
        if send_json_frame(&process, &init_frame).await.is_err() {
            return false;
        }
        match wait_for_rpc_response(&mut process, "warm-1").await {
            Ok(Ok(_)) => {}
            _ => return false,
        }
        if send_json_frame(
            &process,
            &json!({ "jsonrpc": "2.0", "method": "initialized" }),
        )
        .await
        .is_err()
        {
            return false;
        }
        // Best-effort ephemeral priming: moves Codex's ~3–6s cold init into standby without
        // writing a rollout file. Older CLIs that reject `ephemeral` stay ready after initialize.
        let prime_frame = json!({
            "jsonrpc": "2.0",
            "id": "warm-2",
            "method": "thread/start",
            "params": {
                "cwd": cwd.to_string_lossy(),
                "approvalPolicy": "on-request",
                "sandbox": "workspace-write",
                "ephemeral": true,
            },
        });
        if send_json_frame(&process, &prime_frame).await.is_err() {
            return false;
        }
        match wait_for_rpc_response(&mut process, "warm-2").await {
            Ok(Ok(_)) => true,
            Ok(Err((code, msg))) => {
                debug!(?code, error = %msg, "codex ephemeral warmup rejected; keeping initialized process");
                true
            }
            Err(_) => false,
        }
    };

    let ok = tokio::select! {
        res = tokio::time::timeout(PRIMING_TIMEOUT, init_future) => match res {
            Ok(ok) => ok,
            Err(_) => false,
        },
        _ = wait_for_cancel(cancel) => false,
    };
    if ok && process.is_alive() {
        Some(ReadyProcess::Codex(WarmCodexProcess { process }))
    } else {
        let _ = process.terminate(store).await;
        None
    }
}

async fn prime_acp_process(
    store: &CoreStore,
    command: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
    cancel: watch::Receiver<bool>,
) -> Option<ReadyProcess> {
    let cwd = std::env::temp_dir();
    let mut process = match spawn_acp_process(command, args, &cwd, env, None, store).await {
        Ok(process) => process,
        Err(err) => {
            debug!(command, error = %err, "ACP standby spawn failed");
            return None;
        }
    };

    let init_future = async {
        let init_frame = json!({
            "jsonrpc": "2.0",
            "id": "warm-1",
            "method": "initialize",
            "params": initialize_params(),
        });
        if send_json_frame(&process, &init_frame).await.is_err() {
            return None;
        }
        let init_result = match wait_for_rpc_response(&mut process, "warm-1").await {
            Ok(Ok(result)) => result,
            _ => return None,
        };
        let supports_load = init_result
            .pointer("/agentCapabilities/loadSession")
            .and_then(Value::as_bool)
            == Some(true);
        let supports_resume = init_result
            .pointer("/agentCapabilities/sessionCapabilities/resume")
            .is_some();
        let supports_image_prompts = init_result
            .pointer("/agentCapabilities/promptCapabilities/image")
            .and_then(Value::as_bool)
            == Some(true);
        let supports_mcp_http = init_result
            .pointer("/agentCapabilities/mcpCapabilities/http")
            .and_then(Value::as_bool)
            == Some(true);
        let supports_close = init_result
            .pointer("/agentCapabilities/sessionCapabilities/close")
            .is_some();

        if let Some(method_id) = eager_auth_method(env) {
            let auth_frame = json!({
                "jsonrpc": "2.0",
                "id": "warm-2",
                "method": "authenticate",
                "params": { "methodId": method_id },
            });
            if send_json_frame(&process, &auth_frame).await.is_err() {
                return None;
            }
            match wait_for_rpc_response(&mut process, "warm-2").await {
                Ok(Ok(_)) => {}
                _ => return None,
            }
        }

        if supports_close {
            let new_frame = json!({
                "jsonrpc": "2.0",
                "id": "warm-3",
                "method": "session/new",
                "params": {
                    "cwd": cwd.to_string_lossy(),
                    "mcpServers": [],
                },
            });
            if send_json_frame(&process, &new_frame).await.is_err() {
                return None;
            }
            match wait_for_rpc_response(&mut process, "warm-3").await {
                Ok(Ok(result)) => {
                    if let Some(sid) = result.get("sessionId").and_then(Value::as_str) {
                        let close_frame = json!({
                            "jsonrpc": "2.0",
                            "id": "warm-4",
                            "method": "session/close",
                            "params": { "sessionId": sid },
                        });
                        if send_json_frame(&process, &close_frame).await.is_err() {
                            return None;
                        }
                        if let Ok(Err((code, msg))) =
                            wait_for_rpc_response(&mut process, "warm-4").await
                        {
                            debug!(?code, error = %msg, "ACP standby session/close returned error");
                        }
                    }
                }
                Ok(Err((Some(AUTH_REQUIRED_CODE), _))) => return None,
                Ok(Err((code, msg))) => {
                    debug!(?code, error = %msg, "ACP standby session/new returned error; keeping initialized process");
                }
                Err(_) => return None,
            }
        }

        Some((
            supports_load,
            supports_resume,
            supports_mcp_http,
            supports_image_prompts,
        ))
    };

    let caps = tokio::select! {
        res = tokio::time::timeout(PRIMING_TIMEOUT, init_future) => match res {
            Ok(caps) => caps,
            Err(_) => None,
        },
        _ = wait_for_cancel(cancel) => None,
    };
    match caps {
        Some((supports_load, supports_resume, supports_mcp_http, supports_image_prompts))
            if process.is_alive() =>
        {
            Some(ReadyProcess::Acp(WarmAcpProcess {
                process,
                supports_load,
                supports_resume,
                supports_mcp_http,
                supports_image_prompts,
            }))
        }
        _ => {
            let _ = process.terminate(store).await;
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kingscode_core::CoreDb;

    async fn test_store() -> (tempfile::TempDir, CoreDb, CoreStore) {
        let dir = match tempfile::tempdir() {
            Ok(dir) => dir,
            Err(err) => panic!("tempdir: {err}"),
        };
        let db = match CoreDb::open(dir.path()).await {
            Ok(db) => db,
            Err(err) => panic!("CoreDb::open: {err}"),
        };
        let store = CoreStore::new(db.clone());
        (dir, db, store)
    }

    fn fake_server_script(dir: &std::path::Path, name: &str, body: &str) -> (String, Vec<String>) {
        let script = dir.join(name);
        if let Err(err) = std::fs::write(&script, body) {
            panic!("write fake server script: {err}");
        }
        #[cfg(windows)]
        let python = "python";
        #[cfg(not(windows))]
        let python = "python3";
        (
            python.to_string(),
            vec!["-u".to_string(), script.to_string_lossy().into_owned()],
        )
    }

    #[test]
    fn warm_key_isolates_env_and_args() {
        let mut env_a = BTreeMap::new();
        env_a.insert("FOO".to_string(), "1".to_string());
        let mut env_b = BTreeMap::new();
        env_b.insert("FOO".to_string(), "2".to_string());

        let args = vec!["--flag".to_string()];
        let k1 = WarmKey::codex("codex", &args, &env_a);
        let k2 = WarmKey::codex("codex", &args, &env_b);
        let k3 = WarmKey::acp("codex", &args, &env_a);
        let k4 = WarmKey::codex("codex", &[], &env_a);
        assert_ne!(k1, k2);
        assert_ne!(k1, k3);
        assert_ne!(k1, k4);
        assert_eq!(k1, WarmKey::codex("codex", &args, &env_a));
    }

    #[tokio::test]
    async fn warm_pool_primes_claims_evicts_and_shuts_down_cleanly() {
        let (dir, db, store) = test_store().await;
        let codex_py = r#"
import sys, json
for line in sys.stdin:
    msg = json.loads(line)
    mid = msg.get("id")
    method = msg.get("method")
    if method == "initialize":
        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":mid,"result":{"ok":True}}) + "\n")
        sys.stdout.flush()
    elif method == "thread/start":
        eph = bool((msg.get("params") or {}).get("ephemeral"))
        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":mid,"result":{"thread":{"id":"eph-1" if eph else "real-1"}}}) + "\n")
        sys.stdout.flush()
"#;
        let acp_py = r#"
import sys, json
for line in sys.stdin:
    msg = json.loads(line)
    mid = msg.get("id")
    method = msg.get("method")
    if method == "initialize":
        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":mid,"result":{"agentCapabilities":{"loadSession":True,"mcpCapabilities":{"http":True},"sessionCapabilities":{"resume":{},"close":{}}}}}) + "\n")
        sys.stdout.flush()
    elif method == "session/new":
        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":mid,"result":{"sessionId":"warm-s"}}) + "\n")
        sys.stdout.flush()
    elif method == "session/close":
        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":mid,"result":{}}) + "\n")
        sys.stdout.flush()
"#;
        let (py, codex_args) = fake_server_script(dir.path(), "codex_stub.py", codex_py);
        let (_, acp_args) = fake_server_script(dir.path(), "acp_stub.py", acp_py);
        let env = BTreeMap::new();
        let pool = Arc::new(WarmProcessPool::new(store.clone()));

        // Claiming an in-flight codex warmup succeeds and returns a live process.
        pool.warm_codex(py.clone(), codex_args.clone(), env.clone());
        let codex_key = WarmKey::codex(&py, &codex_args, &env);
        let Some(mut claimed_codex) = pool.take_codex(&codex_key).await else {
            panic!("expected warmed codex process");
        };
        assert!(claimed_codex.process.is_alive());
        let _ = claimed_codex.process.terminate(&store).await;

        // ACP warmup extracts capabilities and primes via session/new + session/close.
        pool.warm_acp(py.clone(), acp_args.clone(), env.clone());
        let acp_key = WarmKey::acp(&py, &acp_args, &env);
        let Some(mut claimed_acp) = pool.take_acp(&acp_key).await else {
            panic!("expected warmed ACP process");
        };
        assert!(claimed_acp.supports_load);
        assert!(claimed_acp.supports_resume);
        assert!(claimed_acp.supports_mcp_http);
        let _ = claimed_acp.process.terminate(&store).await;

        // Capacity cap evicts the oldest standby slot when more than MAX_STANDBY_PROCESSES warm.
        for tag in ["a", "b", "c"] {
            let mut tagged_env = BTreeMap::new();
            tagged_env.insert("SLOT".to_string(), tag.to_string());
            pool.warm_codex(py.clone(), codex_args.clone(), tagged_env);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(pool.slots.lock().len() <= MAX_STANDBY_PROCESSES);

        pool.shutdown_all(Duration::from_secs(5)).await;
        assert!(pool.slots.lock().is_empty());
        assert!(pool.priming.borrow().is_empty());
        db.close().await;
    }
}
