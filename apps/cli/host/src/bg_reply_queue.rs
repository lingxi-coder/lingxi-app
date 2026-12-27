//! Durable offline reply queue for background jobs.
//!
//! When a user's follow-up reply cannot be delivered to a LIVE worker — the
//! worker already exited, its attach socket is gone, or the live write failed
//! mid-flight — Claude Code's background fleet must not silently drop the
//! message (the "失败投递无法持久化" harm: a failed delivery that cannot be
//! persisted). This module is the durable fallback: a crash-safe, per-job queue
//! of pending replies that the worker DRAINS when it (re)spawns, so the message
//! is delivered on the next turn instead of being lost.
//!
//! Layout: one file per reply under `jobs/<short>/replies/<seq>-<uuid>.json`,
//! each written atomically (temporary sibling + rename) so a torn write is
//! never observed. `seq` is a zero-padded monotonic counter derived from the
//! current queue contents so lexical filename order == enqueue order.
//!
//! Draining CLAIMS each reply by removing its file as it is read (at-most-once).
//! This is deliberate and consistent with the daemon's fail-closed philosophy
//! (a worker that crashes mid-turn is failed closed, not resumed): a claimed
//! reply is never re-delivered, so a partial turn cannot duplicate a reply's
//! side effects.
//!
//! There is no source/binary/strings reference for the daemon orchestration
//! layer, so the on-disk shape here is a grounded engineering choice, NOT
//! byte-parity with the real binary.

use crate::agents_registry;
use lingxi_core::host::rooted_fs;
use std::path::{Path, PathBuf};

/// A single persisted follow-up reply awaiting delivery to a background job.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct QueuedReply {
    /// Stable per-reply id (a UUID) — also the tail of the on-disk filename.
    pub id: String,
    /// Enqueue time, epoch-millis (roster/job timestamps are epoch-millis).
    #[serde(rename = "at")]
    pub at_millis: i64,
    /// The reply text to feed the worker as a follow-up turn.
    pub text: String,
}

/// `jobs/<short>/replies/` — the per-job durable reply queue directory.
#[must_use]
pub fn replies_dir(config_home: &Path, short: &str) -> PathBuf {
    agents_registry::jobs_dir(config_home)
        .join(short)
        .join("replies")
}

/// Epoch-millis clock (matches the roster/job timestamp unit).
fn now_millis() -> i64 {
    jiff::Timestamp::now().as_millisecond()
}

/// Collect the pending reply filenames under `dir`, sorted lexically (== enqueue
/// order, thanks to the zero-padded `seq` prefix). Non-`.json` entries and the
/// transient `*.tmp.*` siblings are ignored.
fn pending_files(config_home: &Path, short: &str) -> Vec<PathBuf> {
    if !agents_registry::valid_job_component(short) {
        return Vec::new();
    }
    let dir = Path::new("jobs").join(short).join("replies");
    if !std::fs::symlink_metadata(config_home.join(&dir)).is_ok_and(|m| m.is_dir()) {
        return Vec::new();
    }
    let mut files: Vec<PathBuf> = match std::fs::read_dir(config_home.join(&dir)) {
        Ok(rd) => rd
            .filter_map(Result::ok)
            .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
            .map(|e| dir.join(e.file_name()))
            .filter(|p| p.extension().is_some_and(|ext| ext == "json"))
            .collect(),
        Err(_) => Vec::new(),
    };
    files.sort();
    files
}

/// Next monotonic sequence number: one past the highest `seq` prefix already on
/// disk (0 for an empty queue). Keeps lexical filename order == enqueue order
/// even across process restarts.
fn next_seq(config_home: &Path, short: &str) -> std::io::Result<u64> {
    pending_files(config_home, short)
        .iter()
        .filter_map(|p| p.file_name().and_then(|n| n.to_str()))
        .filter_map(|name| name.split('-').next())
        .filter_map(|prefix| prefix.parse::<u64>().ok())
        .max()
        .map_or(Ok(0), |max| {
            max.checked_add(1)
                .filter(|seq| *seq < 1_000_000_000_000)
                .ok_or_else(|| std::io::Error::other("reply queue sequence exhausted"))
        })
}

/// Persist `text` as a pending reply for job `short`, returning the stored
/// record. Atomic publication keeps partially written replies invisible to
/// readers. Empty/whitespace-only text is rejected.
pub fn enqueue_reply(config_home: &Path, short: &str, text: &str) -> std::io::Result<QueuedReply> {
    if text.trim().is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "empty reply text",
        ));
    }
    // Serialize sequence allocation and publication across CLI processes.
    let _lock = agents_registry::lock_job_state(config_home, short)?;

    let reply = QueuedReply {
        id: uuid::Uuid::new_v4().to_string(),
        at_millis: now_millis(),
        text: text.to_string(),
    };
    let seq = next_seq(config_home, short)?;
    // 12-digit zero-pad keeps lexical order == numeric order well past any
    // realistic queue depth.
    let name = format!("{seq:012}-{}.json", reply.id);
    let target = Path::new("jobs").join(short).join("replies").join(name);
    let body = serde_json::to_vec(&reply).map_err(std::io::Error::other)?;
    rooted_fs::atomic_write(
        config_home,
        &target,
        &body,
        rooted_fs::AtomicWriteOptions {
            overwrite: false,
            ..Default::default()
        },
    )
    .map_err(|error| std::io::Error::other(error.to_string()))?;
    Ok(reply)
}

/// Read the pending replies for `short` WITHOUT consuming them, in enqueue
/// order. A torn/unparsable file is skipped (a half-written `state` is never
/// observed thanks to the atomic rename, but defensiveness is cheap).
#[must_use]
pub fn peek_replies(config_home: &Path, short: &str) -> Vec<QueuedReply> {
    pending_files(config_home, short)
        .iter()
        .filter_map(|p| rooted_fs::read_to_string(config_home, p).ok())
        .filter_map(|s| serde_json::from_str::<QueuedReply>(&s).ok())
        .collect()
}

/// Number of pending replies for `short`.
#[must_use]
pub fn pending_count(config_home: &Path, short: &str) -> usize {
    pending_files(config_home, short).len()
}

/// Drain (CLAIM) every pending reply for `short`, in enqueue order, removing
/// each file as it is read. A file that removes cleanly but fails to parse is
/// dropped (it was already claimed). See the module docs for the at-most-once
/// rationale.
#[must_use]
pub fn drain_replies(config_home: &Path, short: &str) -> Vec<QueuedReply> {
    let Ok(_lock) = agents_registry::lock_job_state(config_home, short) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for path in pending_files(config_home, short) {
        // Read BEFORE remove so a mid-drain crash leaves the file for the next
        // spawn; only claim (remove) once the bytes are in hand.
        let Ok(body) = rooted_fs::read_to_string(config_home, &path) else {
            continue;
        };
        if rooted_fs::remove_file(config_home, &path).is_err() {
            continue;
        }
        if let Ok(reply) = serde_json::from_str::<QueuedReply>(&body) {
            out.push(reply);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn tmpdir() -> PathBuf {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let mut p = std::env::temp_dir();
        p.push(format!("lingxi-bgreply-test-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn enqueue_then_drain_preserves_order() {
        let home = tmpdir();
        enqueue_reply(&home, "job1", "first").unwrap();
        enqueue_reply(&home, "job1", "second").unwrap();
        enqueue_reply(&home, "job1", "third").unwrap();
        assert_eq!(pending_count(&home, "job1"), 3);

        let drained: Vec<String> = drain_replies(&home, "job1")
            .into_iter()
            .map(|r| r.text)
            .collect();
        assert_eq!(drained, vec!["first", "second", "third"]);
        // Draining is a one-shot claim.
        assert_eq!(pending_count(&home, "job1"), 0);
        assert!(drain_replies(&home, "job1").is_empty());
    }

    #[test]
    fn order_is_preserved_across_process_restart_via_seq_prefix() {
        // next_seq is recovered from disk, so a second enqueue "session" keeps
        // appending after the first even though nothing is held in memory.
        let home = tmpdir();
        enqueue_reply(&home, "j", "a").unwrap();
        enqueue_reply(&home, "j", "b").unwrap();
        // Simulate a restart: nothing cached, enqueue continues.
        enqueue_reply(&home, "j", "c").unwrap();
        let texts: Vec<String> = peek_replies(&home, "j")
            .into_iter()
            .map(|r| r.text)
            .collect();
        assert_eq!(texts, vec!["a", "b", "c"]);
    }

    #[test]
    fn peek_does_not_consume() {
        let home = tmpdir();
        enqueue_reply(&home, "j", "keep me").unwrap();
        assert_eq!(peek_replies(&home, "j").len(), 1);
        assert_eq!(peek_replies(&home, "j").len(), 1);
        assert_eq!(pending_count(&home, "j"), 1);
    }

    #[test]
    fn empty_text_is_rejected() {
        let home = tmpdir();
        assert!(enqueue_reply(&home, "j", "   ").is_err());
        assert!(enqueue_reply(&home, "j", "").is_err());
        assert_eq!(pending_count(&home, "j"), 0);
    }

    #[test]
    fn missing_dir_drains_and_counts_as_empty() {
        let home = tmpdir();
        assert_eq!(pending_count(&home, "never"), 0);
        assert!(drain_replies(&home, "never").is_empty());
        assert!(peek_replies(&home, "never").is_empty());
    }

    #[test]
    fn tmp_siblings_are_ignored() {
        let home = tmpdir();
        enqueue_reply(&home, "j", "real").unwrap();
        // A crashed enqueue could leave a *.tmp.<pid> sibling; it must not be
        // read as a pending reply.
        let dir = replies_dir(&home, "j");
        std::fs::write(dir.join("000000000009-x.json.tmp.999"), b"garbage").unwrap();
        assert_eq!(pending_count(&home, "j"), 1);
        let drained = drain_replies(&home, "j");
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].text, "real");
    }

    #[test]
    fn concurrent_drainers_deliver_each_claim_once() {
        let home = tmpdir();
        let reply = enqueue_reply(&home, "j", "one message").unwrap();
        let barrier = std::sync::Barrier::new(4);
        let drained = std::thread::scope(|scope| {
            let threads: Vec<_> = (0..4)
                .map(|_| {
                    scope.spawn(|| {
                        barrier.wait();
                        drain_replies(&home, "j")
                    })
                })
                .collect();
            threads
                .into_iter()
                .flat_map(|t| t.join().unwrap())
                .collect::<Vec<_>>()
        });
        assert_eq!(drained, vec![reply]);
    }

    #[cfg(unix)]
    #[test]
    fn reply_queue_rejects_redirection_and_keeps_contents_private() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let home = tmpdir();
        let queue = replies_dir(&home, "j");
        let reply = enqueue_reply(&home, "j", "private text").unwrap();
        let file = std::fs::read_dir(&queue)
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        assert_eq!(
            std::fs::metadata(file).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let other = replies_dir(&home, "other");
        std::fs::create_dir_all(other.parent().unwrap()).unwrap();
        symlink(&queue, &other).unwrap();
        assert!(enqueue_reply(&home, "other", "wrong queue").is_err());
        assert!(enqueue_reply(&home, "../escape", "wrong queue").is_err());
        assert!(drain_replies(&home, "other").is_empty());
        assert_eq!(drain_replies(&home, "j"), vec![reply]);
    }

    #[test]
    fn queues_are_isolated_per_job() {
        let home = tmpdir();
        enqueue_reply(&home, "alpha", "for-alpha").unwrap();
        enqueue_reply(&home, "beta", "for-beta").unwrap();
        assert_eq!(pending_count(&home, "alpha"), 1);
        assert_eq!(pending_count(&home, "beta"), 1);
        let a = drain_replies(&home, "alpha");
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].text, "for-alpha");
        // Draining alpha left beta untouched.
        assert_eq!(pending_count(&home, "beta"), 1);
    }
}
