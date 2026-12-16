//! Ties headless Chromium's whole process tree to KingsCode's lifetime on Windows.
//!
//! Chromium is a browser process plus GPU, network and renderer processes. Killing the browser
//! process alone, as `kill_on_drop` does, can leave the helpers behind, and if KingsCode crashes
//! or is ended from Task Manager nothing stops any of them: they stay in the background, using
//! memory and holding the profile directory. Unix systems are left as they are.

use tokio::process::Child;

/// Stops Chromium and every process it started when dropped. On Windows it also does so when
/// KingsCode dies in any way, because Windows closes a dead process's handles and the job's
/// last handle closing ends everything in it.
pub(crate) struct ProcessTreeGuard {
    /// Held only to be dropped: closing the last handle ends the job's processes.
    #[cfg(windows)]
    _job: Option<win32job::Job>,
}

impl ProcessTreeGuard {
    /// Puts `child` in a kill-on-close Job Object. Call it right after spawning: processes the
    /// child starts afterwards join the job by themselves. When the job cannot be created or
    /// joined (for example because the child already exited) this logs and guards nothing, so
    /// the browser still starts, as it did before.
    #[cfg(windows)]
    pub(crate) fn attach(child: &Child) -> Self {
        let Some(handle) = child.raw_handle() else {
            return Self { _job: None };
        };
        let mut info = win32job::ExtendedLimitInfo::new();
        info.limit_kill_on_job_close();
        let job = match win32job::Job::create_with_limit_info(&info) {
            Ok(job) => job,
            Err(err) => {
                tracing::warn!(error = %err, "failed to create the Chromium job object");
                return Self { _job: None };
            }
        };
        match job.assign_process(handle as isize) {
            Ok(()) => Self { _job: Some(job) },
            Err(err) => {
                tracing::warn!(error = %err, "failed to add Chromium to its job object");
                Self { _job: None }
            }
        }
    }

    #[cfg(not(windows))]
    pub(crate) fn attach(_child: &Child) -> Self {
        Self {}
    }

    /// The ids of the processes in the job, for tests.
    #[cfg(all(windows, test))]
    fn process_ids(&self) -> Vec<usize> {
        match self._job.as_ref().map(win32job::Job::query_process_id_list) {
            Some(Ok(pids)) => pids,
            _ => Vec::new(),
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use std::process::Stdio;
    use std::time::Duration;

    use tokio::process::Command;

    use super::*;

    /// Whether a process with this id still runs, asked of `tasklist` so the test needs no
    /// Win32 bindings of its own.
    fn is_running(pid: usize) -> bool {
        let output = match std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
            .output()
        {
            Ok(output) => output,
            Err(err) => panic!("tasklist failed: {err}"),
        };
        String::from_utf8_lossy(&output.stdout).contains(&format!("\"{pid}\""))
    }

    #[tokio::test]
    async fn dropping_the_guard_ends_the_child_and_what_it_started() {
        // A parent that starts a long-running grandchild, like Chromium starting a renderer. On a
        // busy machine `cmd` can start its first command before `attach` runs, leaving that one
        // outside the job, so the long-running `ping` starts only after a short one has finished.
        let mut child = match Command::new("cmd")
            .args(["/C", "ping -n 2 127.0.0.1 >NUL & ping -n 60 127.0.0.1 >NUL"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(child) => child,
            Err(err) => panic!("spawn failed: {err}"),
        };
        let guard = ProcessTreeGuard::attach(&child);
        assert!(guard._job.is_some(), "the child should join its job");

        // Wait for `ping` to start inside the job.
        let mut grandchildren = Vec::new();
        for _ in 0..100 {
            let parent = child.id().map(|id| id as usize);
            grandchildren = guard
                .process_ids()
                .into_iter()
                .filter(|pid| Some(*pid) != parent)
                .collect();
            if !grandchildren.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(!grandchildren.is_empty(), "ping never joined the job");

        drop(guard);

        // The parent exits...
        let status = tokio::time::timeout(Duration::from_secs(10), child.wait()).await;
        assert!(
            matches!(status, Ok(Ok(_))),
            "the parent outlived its job: {status:?}"
        );
        // ...and so does the grandchild that killing the parent alone would have left behind.
        let mut gone = false;
        for _ in 0..50 {
            if grandchildren.iter().all(|pid| !is_running(*pid)) {
                gone = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(gone, "processes {grandchildren:?} outlived the job");
    }
}
