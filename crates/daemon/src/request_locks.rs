//! Makes identical client requests wait for each other, so a request resent after a lost
//! connection finds the first one's result instead of running next to it.

use std::collections::HashMap;
use std::sync::{Arc, Weak};

use parking_lot::Mutex;
use tokio::sync::OwnedMutexGuard;

#[derive(Default)]
pub(crate) struct RequestLocks(Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>);

impl RequestLocks {
    /// Waits for any other holder of `key`. Unused keys are dropped on the next call, so the map
    /// only holds requests in flight.
    pub(crate) async fn lock(&self, key: &str) -> OwnedMutexGuard<()> {
        let lock = {
            let mut locks = self.0.lock();
            locks.retain(|_, lock| lock.strong_count() > 0);
            match locks.get(key).and_then(Weak::upgrade) {
                Some(lock) => lock,
                None => {
                    let lock = Arc::new(tokio::sync::Mutex::new(()));
                    locks.insert(key.to_string(), Arc::downgrade(&lock));
                    lock
                }
            }
        };
        lock.lock_owned().await
    }
}
