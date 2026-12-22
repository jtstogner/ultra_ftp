use std::sync::{Arc, Mutex};

use tokio::sync::Notify;

pub const DEFAULT_MAX_CONCURRENT_TRANSFERS: u32 = 4;
pub const MIN_CONCURRENT_TRANSFERS: u32 = 1;
pub const MAX_CONCURRENT_TRANSFERS: u32 = 16;

pub fn clamp_concurrency(n: u32) -> u32 {
    n.clamp(MIN_CONCURRENT_TRANSFERS, MAX_CONCURRENT_TRANSFERS)
}

struct LimiterState {
    active: usize,
    limit: usize,
}

pub struct ConcurrencyLimiter {
    state: Mutex<LimiterState>,
    notify: Notify,
}

pub struct TransferPermit {
    limiter: Arc<ConcurrencyLimiter>,
}

impl Drop for TransferPermit {
    fn drop(&mut self) {
        {
            let mut state = self
                .limiter
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            state.active = state.active.saturating_sub(1);
        }
        self.limiter.notify.notify_one();
    }
}

impl ConcurrencyLimiter {
    pub fn new(limit: usize) -> Arc<Self> {
        let clamped = clamp_concurrency(limit as u32) as usize;
        Arc::new(Self {
            state: Mutex::new(LimiterState {
                active: 0,
                limit: clamped,
            }),
            notify: Notify::new(),
        })
    }

    pub async fn acquire(self: &Arc<Self>) -> TransferPermit {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            // Register waiter before checking state to prevent missed wakeups.
            notified.as_mut().enable();
            {
                let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
                if state.active < state.limit {
                    state.active += 1;
                    return TransferPermit {
                        limiter: Arc::clone(self),
                    };
                }
            }
            notified.await;
        }
    }

    pub fn set_limit(&self, new_limit: usize) {
        let clamped = clamp_concurrency(new_limit as u32) as usize;
        {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.limit = clamped;
        }
        self.notify.notify_waiters();
    }

    #[cfg(test)]
    pub fn limit(&self) -> usize {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).limit
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    #[tokio::test]
    async fn enforces_max_concurrency_and_releases_on_drop() {
        let limiter = ConcurrencyLimiter::new(2);
        let active = Arc::new(AtomicUsize::new(0));
        let max_seen = Arc::new(AtomicUsize::new(0));

        let mut handles = Vec::new();
        for _ in 0..6 {
            let limiter = Arc::clone(&limiter);
            let active = Arc::clone(&active);
            let max_seen = Arc::clone(&max_seen);
            handles.push(tokio::spawn(async move {
                let _permit = limiter.acquire().await;
                let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                max_seen.fetch_max(now, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(20)).await;
                active.fetch_sub(1, Ordering::SeqCst);
            }));
        }

        for h in handles {
            h.await.unwrap();
        }

        assert_eq!(active.load(Ordering::SeqCst), 0);
        assert!(max_seen.load(Ordering::SeqCst) <= 2);
        assert_eq!(max_seen.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn raising_limit_wakes_waiting_tasks() {
        let limiter = ConcurrencyLimiter::new(1);
        let _p1 = limiter.acquire().await;

        let limiter_clone = Arc::clone(&limiter);
        let waiter = tokio::spawn(async move {
            let _p2 = limiter_clone.acquire().await;
        });

        // Give waiter a moment to park.
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(!waiter.is_finished());

        limiter.set_limit(2);
        assert_eq!(limiter.limit(), 2);

        tokio::time::timeout(Duration::from_secs(1), waiter)
            .await
            .expect("waiter should wake when limit is raised")
            .unwrap();
    }
}
