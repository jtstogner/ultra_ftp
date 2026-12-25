use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

/// Default rolling window for transfer speed estimation.
pub const DEFAULT_SPEED_WINDOW: Duration = Duration::from_secs(3);

/// Modification-time tolerance (in milliseconds) to account for filesystem timestamp rounding
/// (e.g. FAT32 2-second granularity or SFTP whole-second mtime truncation).
pub const MTIME_TOLERANCE_MS: u64 = 2_000;

/// Thread-safe registry mapping transfer IDs to cooperative cancellation tokens.
#[derive(Clone, Default)]
pub struct TransferRegistry {
    tokens: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

impl TransferRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a new cancellation token for `id` (replacing any previous token)
    /// and returns a shared handle to it.
    pub fn register(&self, id: impl Into<String>) -> Arc<AtomicBool> {
        let token = Arc::new(AtomicBool::new(false));
        let mut map = self.tokens.lock().unwrap_or_else(|e| e.into_inner());
        map.insert(id.into(), Arc::clone(&token));
        token
    }

    /// Marks the transfer identified by `id` as cancelled.
    /// Returns `true` if the transfer was registered, `false` otherwise.
    pub fn cancel(&self, id: &str) -> bool {
        let map = self.tokens.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(token) = map.get(id) {
            token.store(true, Ordering::Release);
            true
        } else {
            false
        }
    }

    /// Returns the cancellation token for `id`, if registered.
    #[cfg(test)]
    pub fn token(&self, id: &str) -> Option<Arc<AtomicBool>> {
        let map = self.tokens.lock().unwrap_or_else(|e| e.into_inner());
        map.get(id).cloned()
    }

    /// Returns `true` if `id` is currently registered and marked cancelled.
    #[cfg(test)]
    pub fn is_cancelled(&self, id: &str) -> bool {
        let map = self.tokens.lock().unwrap_or_else(|e| e.into_inner());
        map.get(id)
            .is_some_and(|token| token.load(Ordering::Acquire))
    }

    /// Removes the cancellation token for `id` from the registry.
    pub fn remove(&self, id: &str) {
        let mut map = self.tokens.lock().unwrap_or_else(|e| e.into_inner());
        map.remove(id);
    }
}

/// User-configured policy for handling existing destination files.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConflictPolicy {
    #[default]
    Ask,
    Overwrite,
    Skip,
    OverwriteNewerOrDifferent,
    Resume,
}

/// Concrete action to take for a single file transfer conflict.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConflictAction {
    Overwrite,
    Skip,
    Resume,
    Ask,
}

/// Determines how to resolve a conflict between a source file and an existing destination file.
pub fn decide_conflict_action(
    policy: ConflictPolicy,
    src_size: u64,
    src_modified_ms: Option<u64>,
    dst_size: u64,
    dst_modified_ms: Option<u64>,
    supports_resume: bool,
) -> ConflictAction {
    match policy {
        ConflictPolicy::Ask => ConflictAction::Ask,
        ConflictPolicy::Overwrite => ConflictAction::Overwrite,
        ConflictPolicy::Skip => ConflictAction::Skip,
        ConflictPolicy::Resume => {
            if !supports_resume {
                ConflictAction::Overwrite
            } else if dst_size == src_size {
                ConflictAction::Skip
            } else if dst_size == 0 {
                ConflictAction::Overwrite
            } else if dst_size < src_size {
                ConflictAction::Resume
            } else {
                // Destination is larger than source; cannot safely resume forward.
                ConflictAction::Overwrite
            }
        }
        ConflictPolicy::OverwriteNewerOrDifferent => {
            if src_size != dst_size {
                return ConflictAction::Overwrite;
            }
            match (src_modified_ms, dst_modified_ms) {
                (Some(src_ms), Some(dst_ms)) if src_ms > dst_ms.saturating_add(MTIME_TOLERANCE_MS) => {
                    ConflictAction::Overwrite
                }
                _ => ConflictAction::Skip,
            }
        }
    }
}

/// Rolling-window transfer speed and ETA estimator.
#[derive(Debug, Clone)]
pub struct SpeedTracker {
    window: Duration,
    samples: VecDeque<(Instant, u64)>,
}

impl Default for SpeedTracker {
    fn default() -> Self {
        Self::new(DEFAULT_SPEED_WINDOW)
    }
}

impl SpeedTracker {
    /// Creates a new tracker using the given rolling window duration.
    pub fn new(window: Duration) -> Self {
        Self {
            window,
            samples: VecDeque::new(),
        }
    }

    /// Clears all recorded samples.
    #[cfg(test)]
    pub fn reset(&mut self) {
        self.samples.clear();
    }

    /// Records `bytes_transferred` at `Instant::now()` and returns `(bytes_per_sec, eta_secs)`.
    pub fn update(&mut self, bytes_transferred: u64, total_bytes: u64) -> (f64, Option<u64>) {
        self.update_at(Instant::now(), bytes_transferred, total_bytes)
    }

    /// Records `bytes_transferred` at an explicit timestamp `now` and returns
    /// `(bytes_per_sec, eta_secs)`.
    pub fn update_at(
        &mut self,
        now: Instant,
        bytes_transferred: u64,
        total_bytes: u64,
    ) -> (f64, Option<u64>) {
        // Reset if byte count decreased (restart/resume reset) or timestamp went backwards.
        if let Some(&(last_t, last_b)) = self.samples.back() {
            if bytes_transferred < last_b || now < last_t {
                self.samples.clear();
            } else if now == last_t {
                if let Some(last) = self.samples.back_mut() {
                    last.1 = bytes_transferred;
                }
            } else {
                self.samples.push_back((now, bytes_transferred));
            }
        }
        if self.samples.is_empty() {
            self.samples.push_back((now, bytes_transferred));
        }

        // Keep one anchor sample at or just past the window boundary when possible.
        while self.samples.len() > 2 && now.duration_since(self.samples[1].0) >= self.window {
            self.samples.pop_front();
        }

        if self.samples.len() < 2 {
            let eta = if total_bytes > 0 && bytes_transferred >= total_bytes {
                Some(0)
            } else {
                None
            };
            return (0.0, eta);
        }

        let (first_t, first_b) = self.samples[0];
        let elapsed = now.duration_since(first_t).as_secs_f64();
        if elapsed <= 0.0 {
            return (0.0, None);
        }

        let delta_bytes = bytes_transferred.saturating_sub(first_b) as f64;
        let bytes_per_sec = (delta_bytes / elapsed).max(0.0);

        let eta_secs = if total_bytes > 0 && bytes_transferred >= total_bytes {
            Some(0)
        } else if total_bytes == 0 || bytes_per_sec <= 0.0 {
            None
        } else {
            let remaining = total_bytes.saturating_sub(bytes_transferred) as f64;
            Some((remaining / bytes_per_sec).ceil() as u64)
        };

        (bytes_per_sec, eta_secs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_registers_cancels_and_removes_tokens() {
        let registry = TransferRegistry::new();
        let clone = registry.clone();

        assert!(!registry.cancel("missing"));
        assert!(!registry.is_cancelled("missing"));
        assert!(registry.token("missing").is_none());

        let tok = registry.register("tx-1");
        assert!(!tok.load(Ordering::Acquire));
        assert!(!clone.is_cancelled("tx-1"));
        assert!(clone.token("tx-1").is_some());

        assert!(clone.cancel("tx-1"));
        assert!(tok.load(Ordering::Acquire));
        assert!(registry.is_cancelled("tx-1"));

        // Re-registering replaces the token with a fresh uncancelled one.
        let tok2 = registry.register("tx-1");
        assert!(!tok2.load(Ordering::Acquire));
        assert!(!registry.is_cancelled("tx-1"));
        // Old token remains cancelled for the abandoned task.
        assert!(tok.load(Ordering::Acquire));

        registry.remove("tx-1");
        assert!(registry.token("tx-1").is_none());
        assert!(!registry.is_cancelled("tx-1"));
        assert!(!registry.cancel("tx-1"));
    }

    #[test]
    fn conflict_policy_ask_overwrite_and_skip() {
        assert_eq!(
            decide_conflict_action(ConflictPolicy::Ask, 100, Some(5_000), 100, Some(5_000), true),
            ConflictAction::Ask
        );
        assert_eq!(
            decide_conflict_action(ConflictPolicy::Overwrite, 50, Some(1_000), 100, Some(5_000), true),
            ConflictAction::Overwrite
        );
        assert_eq!(
            decide_conflict_action(ConflictPolicy::Skip, 200, Some(9_000), 100, Some(1_000), true),
            ConflictAction::Skip
        );
    }

    #[test]
    fn conflict_policy_resume_branches() {
        // Resumable partial file.
        assert_eq!(
            decide_conflict_action(ConflictPolicy::Resume, 1_000, None, 400, None, true),
            ConflictAction::Resume
        );
        // Protocol does not support resume.
        assert_eq!(
            decide_conflict_action(ConflictPolicy::Resume, 1_000, None, 400, None, false),
            ConflictAction::Overwrite
        );
        // Destination empty: overwrite cleanly.
        assert_eq!(
            decide_conflict_action(ConflictPolicy::Resume, 1_000, None, 0, None, true),
            ConflictAction::Overwrite
        );
        // Destination already same size: skip.
        assert_eq!(
            decide_conflict_action(ConflictPolicy::Resume, 1_000, None, 1_000, None, true),
            ConflictAction::Skip
        );
        assert_eq!(
            decide_conflict_action(ConflictPolicy::Resume, 0, None, 0, None, true),
            ConflictAction::Skip
        );
        // Destination larger than source: overwrite.
        assert_eq!(
            decide_conflict_action(ConflictPolicy::Resume, 500, None, 1_000, None, true),
            ConflictAction::Overwrite
        );
    }

    #[test]
    fn conflict_policy_overwrite_newer_or_different_branches() {
        // Different size always overwrites regardless of mtime.
        assert_eq!(
            decide_conflict_action(
                ConflictPolicy::OverwriteNewerOrDifferent,
                200,
                Some(1_000),
                100,
                Some(9_000),
                false,
            ),
            ConflictAction::Overwrite
        );
        // Same size, source newer beyond 2s tolerance.
        assert_eq!(
            decide_conflict_action(
                ConflictPolicy::OverwriteNewerOrDifferent,
                100,
                Some(12_001),
                100,
                Some(10_000),
                false,
            ),
            ConflictAction::Overwrite
        );
        // Same size, source within 2s tolerance.
        assert_eq!(
            decide_conflict_action(
                ConflictPolicy::OverwriteNewerOrDifferent,
                100,
                Some(12_000),
                100,
                Some(10_000),
                false,
            ),
            ConflictAction::Skip
        );
        // Same size, destination newer.
        assert_eq!(
            decide_conflict_action(
                ConflictPolicy::OverwriteNewerOrDifferent,
                100,
                Some(5_000),
                100,
                Some(10_000),
                false,
            ),
            ConflictAction::Skip
        );
        // Same size, missing mtimes.
        assert_eq!(
            decide_conflict_action(
                ConflictPolicy::OverwriteNewerOrDifferent,
                100,
                None,
                100,
                Some(10_000),
                false,
            ),
            ConflictAction::Skip
        );
    }

    #[test]
    fn conflict_policy_serializes_camel_case() {
        let json = serde_json::to_string(&ConflictPolicy::OverwriteNewerOrDifferent).unwrap();
        assert_eq!(json, "\"overwriteNewerOrDifferent\"");
        let parsed: ConflictPolicy = serde_json::from_str("\"resume\"").unwrap();
        assert_eq!(parsed, ConflictPolicy::Resume);
        assert_eq!(ConflictPolicy::default(), ConflictPolicy::Ask);
    }

    #[test]
    fn speed_tracker_computes_rolling_speed_and_eta() {
        let mut tracker = SpeedTracker::new(Duration::from_secs(3));
        let t0 = Instant::now();

        // Single sample yields 0 speed and no ETA.
        let (bps, eta) = tracker.update_at(t0, 0, 1_000);
        assert_eq!(bps, 0.0);
        assert_eq!(eta, None);

        // 100 B/s over 1 second -> 900 B remaining -> 9s ETA.
        let (bps, eta) = tracker.update_at(t0 + Duration::from_secs(1), 100, 1_000);
        assert!((bps - 100.0).abs() < 1e-6);
        assert_eq!(eta, Some(9));

        // 200 B/s average over 2 seconds -> 600 B remaining -> 3s ETA.
        let (bps, eta) = tracker.update_at(t0 + Duration::from_secs(2), 400, 1_000);
        assert!((bps - 200.0).abs() < 1e-6);
        assert_eq!(eta, Some(3));

        // At t=5s, sample at t=0s and t=1s should have rolled out of the 3s window;
        // anchor is t=2s (400B) -> t=5s (1000B) = 200 B/s, completed -> ETA 0.
        let (bps, eta) = tracker.update_at(t0 + Duration::from_secs(5), 1_000, 1_000);
        assert!((bps - 200.0).abs() < 1e-6);
        assert_eq!(eta, Some(0));
    }

    #[test]
    fn speed_tracker_handles_stalls_unknown_total_and_resets() {
        let mut tracker = SpeedTracker::new(Duration::from_secs(3));
        let t0 = Instant::now();

        tracker.update_at(t0, 500, 0);
        let (bps, eta) = tracker.update_at(t0 + Duration::from_secs(2), 700, 0);
        assert!((bps - 100.0).abs() < 1e-6);
        assert_eq!(eta, None);

        // Stalled transfer (no bytes progressed).
        let (bps, eta) = tracker.update_at(t0 + Duration::from_secs(6), 700, 2_000);
        assert_eq!(bps, 0.0);
        assert_eq!(eta, None);

        // Byte count drops (transfer restarted) -> resets cleanly.
        let (bps, eta) = tracker.update_at(t0 + Duration::from_secs(7), 100, 1_000);
        assert_eq!(bps, 0.0);
        assert_eq!(eta, None);

        let (bps, eta) = tracker.update_at(t0 + Duration::from_secs(8), 350, 1_000);
        assert!((bps - 250.0).abs() < 1e-6);
        assert_eq!(eta, Some(3)); // ceil(650 / 250) = 3

        tracker.reset();
        let (bps, eta) = tracker.update_at(t0 + Duration::from_secs(9), 400, 1_000);
        assert_eq!(bps, 0.0);
        assert_eq!(eta, None);
    }
}
