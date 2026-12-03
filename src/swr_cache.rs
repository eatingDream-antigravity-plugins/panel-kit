//! Generic thread-safe Single-Flight Background SWR Prewarm & Coalescing Cache.
//!
//! Guarantees:
//! - Warm reads (`get_or_trigger_refresh`) return in `<1 ms` without EVER blocking
//!   the caller on slow CLI, disk, or hardware I/O.
//! - At most one background refresh thread is in-flight at any moment (single-flight
//!   coalescing across concurrent callers).
//! - Monotonic `rev` counter + `is_unchanged(since_rev)` enable 0-byte unchanged polling.
//! - Optional bounded cold wait on initial boot prevents thundering herds while never
//!   hanging indefinitely.

use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

/// Configuration for [`SwrCache`].
#[derive(Debug, Clone)]
pub struct SwrConfig {
    /// Duration a cached value stays fresh before background revalidation triggers.
    pub fresh_ttl: Duration,
    /// Optional bounded wait for cold callers when no cached value exists yet.
    /// Set to `Duration::ZERO` to fail fast without waiting on a cold cache.
    pub cold_wait_timeout: Duration,
    /// Minimum cooldown after a failed background refresh before retrying automatically.
    pub error_backoff: Duration,
    /// Optional hard upper bound on staleness.
    pub max_stale_ttl: Option<Duration>,
    /// Name assigned to spawned background refresh threads.
    pub thread_name: String,
}

impl Default for SwrConfig {
    fn default() -> Self {
        Self {
            fresh_ttl: Duration::from_secs(2),
            cold_wait_timeout: Duration::from_millis(500),
            error_backoff: Duration::ZERO,
            max_stale_ttl: None,
            thread_name: "agy-swr-refresh".to_string(),
        }
    }
}

/// Snapshot returned by [`SwrCache::get_or_trigger_refresh`].
#[derive(Debug)]
pub struct SwrSnapshot<T> {
    pub value: Arc<T>,
    pub rev: u64,
    pub stale: bool,
}

impl<T> Clone for SwrSnapshot<T> {
    fn clone(&self) -> Self {
        Self {
            value: Arc::clone(&self.value),
            rev: self.rev,
            stale: self.stale,
        }
    }
}

struct SwrState<T> {
    value: Option<Arc<T>>,
    rev: u64,
    generation: u64,
    updated_at: Option<Instant>,
    forced_stale: bool,
    in_flight: bool,
    in_flight_gen: Option<u64>,
    last_error: Option<String>,
    last_error_at: Option<Instant>,
}

impl<T> SwrState<T> {
    fn install(&mut self, value: Arc<T>) -> Option<Arc<T>> {
        self.rev = self.rev.saturating_add(1);
        let old = self.value.replace(value);
        self.updated_at = Some(Instant::now());
        self.forced_stale = false;
        self.last_error = None;
        self.last_error_at = None;
        old
    }

    fn record_error(&mut self, msg: String) {
        self.last_error = Some(msg);
        self.last_error_at = Some(Instant::now());
    }
}

struct SwrInner<T> {
    config: SwrConfig,
    loader: Arc<dyn Fn() -> Result<T, String> + Send + Sync>,
    state: Mutex<SwrState<T>>,
    cvar: Condvar,
}

impl<T> SwrInner<T> {
    fn lock_state(&self) -> MutexGuard<'_, SwrState<T>> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Ensures `in_flight` is cleared and waiting threads are woken even if the loader panics.
struct InFlightGuard<T> {
    inner: Arc<SwrInner<T>>,
    refresh_gen: u64,
    completed: bool,
}

impl<T> Drop for InFlightGuard<T> {
    fn drop(&mut self) {
        if !self.completed {
            let mut st = self.inner.lock_state();
            if st.generation == self.refresh_gen {
                st.record_error("background refresh panicked".to_string());
            }
            st.in_flight = false;
            st.in_flight_gen = None;
            self.inner.cvar.notify_all();
        }
    }
}

/// Thread-safe Single-Flight Background Stale-While-Revalidate (SWR) cache.
pub struct SwrCache<T: Send + Sync + 'static> {
    inner: Arc<SwrInner<T>>,
}

impl<T: Send + Sync + 'static> Clone for SwrCache<T> {
    fn clone(&self) -> Self {
        Self {
            inner: Arc::clone(&self.inner),
        }
    }
}

impl<T: Send + Sync + 'static> SwrCache<T> {
    /// Creates a new SWR cache with the given configuration and blocking loader closure.
    pub fn new(
        config: SwrConfig,
        loader: Arc<dyn Fn() -> Result<T, String> + Send + Sync>,
    ) -> Self {
        Self {
            inner: Arc::new(SwrInner {
                config,
                loader,
                state: Mutex::new(SwrState {
                    value: None,
                    rev: 0,
                    generation: 0,
                    updated_at: None,
                    forced_stale: false,
                    in_flight: false,
                    in_flight_gen: None,
                    last_error: None,
                    last_error_at: None,
                }),
                cvar: Condvar::new(),
            }),
        }
    }

    /// Triggers an asynchronous single-flight prewarm if no refresh is already in-flight.
    pub fn prewarm(&self) {
        let mut st = self.inner.lock_state();
        let _ = self.spawn_refresh_locked(&mut st);
    }

    /// Triggers an asynchronous single-flight refresh even if the cached value is still fresh.
    pub fn force_refresh_async(&self) -> bool {
        let mut st = self.inner.lock_state();
        self.spawn_refresh_locked(&mut st)
    }

    /// Marks the currently cached value stale without dropping it and bumps state generation.
    pub fn invalidate(&self) {
        let mut st = self.inner.lock_state();
        st.generation = st.generation.wrapping_add(1);
        st.forced_stale = true;
    }

    /// Directly installs a freshly computed value, bumps `rev` and generation, and drops
    /// any replaced `Arc<T>` outside the mutex lock.
    pub fn set_value(&self, value: T) -> u64 {
        let new_arc = Arc::new(value);
        let (rev, old_val) = {
            let mut st = self.inner.lock_state();
            st.generation = st.generation.wrapping_add(1);
            let old = st.install(new_arc);
            let rev = st.rev;
            self.inner.cvar.notify_all();
            (rev, old)
        };
        drop(old_val);
        rev
    }

    /// Returns the current monotonic revision (`0` if no value has been loaded yet).
    pub fn current_rev(&self) -> u64 {
        self.inner.lock_state().rev
    }

    /// Returns `true` when `since_rev > 0`, `rev` matches, and the entry is within `max_stale_ttl`.
    pub fn is_unchanged(&self, since_rev: u64) -> bool {
        if since_rev == 0 {
            return false;
        }
        let st = self.inner.lock_state();
        st.rev == since_rev && self.has_servable_value_locked(&st)
    }

    /// Checks whether `since_rev` matches and triggers background revalidation if stale.
    pub fn is_unchanged_and_revalidate(&self, since_rev: u64) -> bool {
        let mut st = self.inner.lock_state();
        let unchanged = since_rev > 0 && st.rev == since_rev && self.has_servable_value_locked(&st);
        if self.is_stale_locked(&st) && !self.in_error_backoff_locked(&st) {
            let _ = self.spawn_refresh_locked(&mut st);
        }
        unchanged
    }

    /// Returns `true` if a background refresh thread is currently executing.
    pub fn in_flight(&self) -> bool {
        self.inner.lock_state().in_flight
    }

    /// Returns the most recent background refresh error, if the last refresh failed.
    pub fn last_error(&self) -> Option<String> {
        self.inner.lock_state().last_error.clone()
    }

    /// Returns the cached snapshot immediately on warm hits (triggering at most one background
    /// refresh if stale), or performs a bounded single-flight wait on cold boot / `max_stale_ttl`.
    pub fn get_or_trigger_refresh(&self) -> Result<SwrSnapshot<T>, String> {
        let mut st = self.inner.lock_state();

        if self.has_servable_value_locked(&st) {
            if let Some(ref val) = st.value {
                let stale = self.is_stale_locked(&st);
                let snap = SwrSnapshot {
                    value: Arc::clone(val),
                    rev: st.rev,
                    stale,
                };
                if stale && !self.in_error_backoff_locked(&st) {
                    let _ = self.spawn_refresh_locked(&mut st);
                }
                return Ok(snap);
            }
        }

        if !st.in_flight && self.in_error_backoff_locked(&st) {
            return Err(st
                .last_error
                .clone()
                .unwrap_or_else(|| "cache refresh in error backoff".to_string()));
        }

        let start_rev = st.rev;
        let _ = self.spawn_refresh_locked(&mut st);
        let mut active_gen = st.in_flight_gen;

        let timeout = self.inner.config.cold_wait_timeout;
        if timeout.is_zero() {
            return Err(st
                .last_error
                .clone()
                .unwrap_or_else(|| "cache warming in background".to_string()));
        }

        let deadline = Instant::now().checked_add(timeout);
        loop {
            if self.has_servable_value_locked(&st) || (st.rev != start_rev && st.value.is_some()) {
                break;
            }
            if !st.in_flight {
                if active_gen != Some(st.generation)
                    && !self.in_error_backoff_locked(&st)
                    && self.spawn_refresh_locked(&mut st)
                {
                    active_gen = st.in_flight_gen;
                } else {
                    break;
                }
            }
            if let Some(dl) = deadline {
                let Some(remaining) = dl
                    .checked_duration_since(Instant::now())
                    .filter(|d| !d.is_zero())
                else {
                    break;
                };
                let (guard, wait_res) = self
                    .inner
                    .cvar
                    .wait_timeout(st, remaining)
                    .unwrap_or_else(|e| e.into_inner());
                st = guard;
                if wait_res.timed_out() {
                    break;
                }
            } else {
                st = self.inner.cvar.wait(st).unwrap_or_else(|e| e.into_inner());
            }
        }

        if let Some(ref val) = st.value {
            if self.has_servable_value_locked(&st) || st.rev != start_rev {
                return Ok(SwrSnapshot {
                    value: Arc::clone(val),
                    rev: st.rev,
                    stale: self.is_stale_locked(&st),
                });
            }
        }
        Err(st
            .last_error
            .clone()
            .unwrap_or_else(|| "cache cold wait timed out while refresh in flight".to_string()))
    }

    fn is_expired_locked(&self, st: &SwrState<T>) -> bool {
        self.inner
            .config
            .max_stale_ttl
            .is_some_and(|max_stale| st.updated_at.map_or(true, |at| at.elapsed() >= max_stale))
    }

    fn has_servable_value_locked(&self, st: &SwrState<T>) -> bool {
        st.value.is_some() && !self.is_expired_locked(st)
    }

    fn is_stale_locked(&self, st: &SwrState<T>) -> bool {
        st.forced_stale
            || st
                .updated_at
                .map_or(true, |at| at.elapsed() >= self.inner.config.fresh_ttl)
    }

    fn in_error_backoff_locked(&self, st: &SwrState<T>) -> bool {
        !self.inner.config.error_backoff.is_zero()
            && st
                .last_error_at
                .is_some_and(|at| at.elapsed() < self.inner.config.error_backoff)
    }

    fn spawn_refresh_locked(&self, st: &mut SwrState<T>) -> bool {
        if st.in_flight {
            return false;
        }
        st.in_flight = true;
        let refresh_gen = st.generation;
        st.in_flight_gen = Some(refresh_gen);

        let inner = Arc::clone(&self.inner);
        let thread_name = inner.config.thread_name.clone();
        let spawn_res = thread::Builder::new().name(thread_name).spawn(move || {
            let mut guard = InFlightGuard {
                inner: Arc::clone(&inner),
                refresh_gen,
                completed: false,
            };
            let res = (inner.loader)();
            let old_val = {
                let mut st = inner.lock_state();
                let mut replaced = None;
                if st.generation == refresh_gen {
                    match res {
                        Ok(val) => replaced = st.install(Arc::new(val)),
                        Err(err) => st.record_error(err),
                    }
                }
                st.in_flight = false;
                st.in_flight_gen = None;
                guard.completed = true;
                inner.cvar.notify_all();
                replaced
            };
            drop(old_val);
        });

        if let Err(err) = spawn_res {
            st.in_flight = false;
            st.in_flight_gen = None;
            st.record_error(format!("failed to spawn refresh thread: {err}"));
            self.inner.cvar.notify_all();
            return false;
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Barrier;

    #[test]
    fn coalesces_concurrent_cold_callers_into_single_flight_refresh() {
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = Arc::clone(&calls);

        let cache = SwrCache::new(
            SwrConfig {
                fresh_ttl: Duration::from_secs(5),
                cold_wait_timeout: Duration::from_secs(2),
                error_backoff: Duration::ZERO,
                thread_name: "test-swr-cold".into(),
                ..SwrConfig::default()
            },
            Arc::new(move || {
                calls_clone.fetch_add(1, Ordering::SeqCst);
                thread::sleep(Duration::from_millis(60));
                Ok("fresh-value".to_string())
            }),
        );

        let workers = 8;
        let barrier = Arc::new(Barrier::new(workers));
        let mut handles = Vec::with_capacity(workers);
        for _ in 0..workers {
            let c = cache.clone();
            let b = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                b.wait();
                c.get_or_trigger_refresh()
            }));
        }

        for h in handles {
            let snap = h.join().unwrap().expect("cold wait succeeds");
            assert_eq!(*snap.value, "fresh-value");
            assert_eq!(snap.rev, 1);
            assert!(!snap.stale);
        }
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "all concurrent cold callers must coalesce onto 1 loader invocation"
        );
    }

    #[test]
    fn warm_stale_read_returns_sub_millisecond_without_blocking_on_slow_loader() {
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = Arc::clone(&calls);

        let cache = SwrCache::new(
            SwrConfig {
                fresh_ttl: Duration::from_millis(80),
                cold_wait_timeout: Duration::from_millis(200),
                error_backoff: Duration::ZERO,
                thread_name: "test-swr-warm".into(),
                ..SwrConfig::default()
            },
            Arc::new(move || {
                let n = calls_clone.fetch_add(1, Ordering::SeqCst) + 1;
                if n > 1 {
                    thread::sleep(Duration::from_millis(150));
                }
                Ok(n)
            }),
        );

        let s1 = cache.get_or_trigger_refresh().unwrap();
        assert_eq!(*s1.value, 1);
        assert_eq!(s1.rev, 1);
        assert!(!s1.stale);
        assert!(cache.is_unchanged(1));
        assert!(!cache.is_unchanged(0));
        assert!(!cache.is_unchanged(2));

        thread::sleep(Duration::from_millis(95));

        let t0 = Instant::now();
        for _ in 0..10 {
            let snap = cache.get_or_trigger_refresh().unwrap();
            assert_eq!(*snap.value, 1);
            assert_eq!(snap.rev, 1);
            assert!(snap.stale);
        }
        assert!(
            t0.elapsed() < Duration::from_millis(50),
            "warm stale reads must never block on slow loader (elapsed {:?})",
            t0.elapsed()
        );
        assert!(cache.in_flight());

        let wait_start = Instant::now();
        while cache.in_flight() && wait_start.elapsed() < Duration::from_secs(2) {
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(
            calls.load(Ordering::SeqCst),
            2,
            "at most 1 background refresh spawned"
        );

        let s2 = cache.get_or_trigger_refresh().unwrap();
        assert_eq!(*s2.value, 2);
        assert_eq!(s2.rev, 2);
        assert!(!s2.stale);
        assert!(!cache.is_unchanged(1));
        assert!(cache.is_unchanged(2));
    }

    #[test]
    fn preserves_stale_value_on_refresh_error_and_supports_set_value() {
        let should_fail = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let fail_flag = Arc::clone(&should_fail);

        let cache = SwrCache::new(
            SwrConfig {
                fresh_ttl: Duration::from_secs(10),
                cold_wait_timeout: Duration::from_millis(200),
                error_backoff: Duration::ZERO,
                thread_name: "test-swr-err".into(),
                ..SwrConfig::default()
            },
            Arc::new(move || {
                if fail_flag.load(Ordering::SeqCst) {
                    Err("device offline".to_string())
                } else {
                    Ok("initial".to_string())
                }
            }),
        );

        let rev = cache.set_value("seeded".to_string());
        assert_eq!(rev, 1);
        assert!(cache.is_unchanged(1));

        should_fail.store(true, Ordering::SeqCst);
        cache.invalidate();
        let snap = cache.get_or_trigger_refresh().unwrap();
        assert_eq!(*snap.value, "seeded");
        assert!(snap.stale);

        let start = Instant::now();
        while cache.in_flight() && start.elapsed() < Duration::from_secs(1) {
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(cache.last_error().as_deref(), Some("device offline"));
        let snap2 = cache.get_or_trigger_refresh().unwrap();
        assert_eq!(*snap2.value, "seeded");
        assert_eq!(snap2.rev, 1);
    }

    #[test]
    fn cold_zero_timeout_returns_without_blocking() {
        let cache = SwrCache::new(
            SwrConfig {
                fresh_ttl: Duration::from_secs(5),
                cold_wait_timeout: Duration::ZERO,
                error_backoff: Duration::ZERO,
                thread_name: "test-swr-nonblock".into(),
                ..SwrConfig::default()
            },
            Arc::new(|| {
                thread::sleep(Duration::from_millis(120));
                Ok(42usize)
            }),
        );

        let t0 = Instant::now();
        let err = cache.get_or_trigger_refresh().unwrap_err();
        assert!(t0.elapsed() < Duration::from_millis(50));
        assert!(err.contains("warming"));

        thread::sleep(Duration::from_millis(160));
        let snap = cache.get_or_trigger_refresh().unwrap();
        assert_eq!(*snap.value, 42);
    }

    #[test]
    fn stale_refresh_does_not_overwrite_newer_set_value_or_invalidate() {
        let started = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let s_clone = Arc::clone(&started);
        let r_clone = Arc::clone(&release);

        let cache = SwrCache::new(
            SwrConfig {
                fresh_ttl: Duration::from_secs(30),
                cold_wait_timeout: Duration::ZERO,
                error_backoff: Duration::ZERO,
                thread_name: "test-swr-gen".into(),
                ..SwrConfig::default()
            },
            Arc::new(move || {
                s_clone.wait();
                r_clone.wait();
                Ok("stale-from-loader".to_string())
            }),
        );

        assert!(cache.force_refresh_async());
        started.wait();

        let rev = cache.set_value("newer-mutation".to_string());
        assert_eq!(rev, 1);

        release.wait();
        let wait_start = Instant::now();
        while cache.in_flight() && wait_start.elapsed() < Duration::from_secs(1) {
            thread::sleep(Duration::from_millis(5));
        }

        let snap = cache.get_or_trigger_refresh().unwrap();
        assert_eq!(*snap.value, "newer-mutation");
        assert_eq!(snap.rev, 1);
        assert!(!snap.stale);
    }

    #[test]
    fn cold_path_respects_error_backoff_and_drops_old_value_outside_lock() {
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = Arc::clone(&calls);

        let failing_cache: SwrCache<String> = SwrCache::new(
            SwrConfig {
                fresh_ttl: Duration::from_secs(5),
                cold_wait_timeout: Duration::from_secs(1),
                error_backoff: Duration::from_secs(60),
                thread_name: "test-swr-backoff".into(),
                ..SwrConfig::default()
            },
            Arc::new(move || {
                calls_clone.fetch_add(1, Ordering::SeqCst);
                Err("transient failure".to_string())
            }),
        );

        assert_eq!(
            failing_cache.get_or_trigger_refresh().unwrap_err(),
            "transient failure"
        );
        assert_eq!(
            failing_cache.get_or_trigger_refresh().unwrap_err(),
            "transient failure"
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        struct ReentrantDrop {
            on_drop: Box<dyn Fn() + Send + Sync>,
        }
        impl Drop for ReentrantDrop {
            fn drop(&mut self) {
                (self.on_drop)();
            }
        }

        let cache: SwrCache<ReentrantDrop> =
            SwrCache::new(SwrConfig::default(), Arc::new(|| Err("unused".to_string())));
        let cache_for_drop = cache.clone();
        let dropped = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let dropped_flag = Arc::clone(&dropped);

        cache.set_value(ReentrantDrop {
            on_drop: Box::new(move || {
                assert_eq!(cache_for_drop.current_rev(), 2);
                dropped_flag.store(true, Ordering::SeqCst);
            }),
        });
        cache.set_value(ReentrantDrop {
            on_drop: Box::new(|| {}),
        });
        assert!(dropped.load(Ordering::SeqCst));
    }

    #[test]
    fn cold_wait_respawns_after_invalidate_fences_panics_handles_duration_max_and_max_stale_ttl() {
        let started = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let calls = Arc::new(AtomicUsize::new(0));
        let s_clone = Arc::clone(&started);
        let r_clone = Arc::clone(&release);
        let c_clone = Arc::clone(&calls);

        let cache = SwrCache::new(
            SwrConfig {
                fresh_ttl: Duration::from_secs(10),
                cold_wait_timeout: Duration::from_secs(2),
                error_backoff: Duration::ZERO,
                max_stale_ttl: None,
                thread_name: "test-swr-cold-inv".into(),
            },
            Arc::new(move || {
                let n = c_clone.fetch_add(1, Ordering::SeqCst) + 1;
                if n == 1 {
                    s_clone.wait();
                    r_clone.wait();
                    Ok("stale-gen-0".to_string())
                } else {
                    Ok("fresh-gen-1".to_string())
                }
            }),
        );

        let c_waiter = cache.clone();
        let handle = thread::spawn(move || c_waiter.get_or_trigger_refresh());
        started.wait();
        cache.invalidate();
        release.wait();

        let snap = handle
            .join()
            .unwrap()
            .expect("cold wait must re-spawn and succeed");
        assert_eq!(*snap.value, "fresh-gen-1");
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        let p_started = Arc::new(Barrier::new(2));
        let p_release = Arc::new(Barrier::new(2));
        let ps = Arc::clone(&p_started);
        let pr = Arc::clone(&p_release);
        let panic_cache = SwrCache::new(
            SwrConfig {
                fresh_ttl: Duration::from_secs(30),
                cold_wait_timeout: Duration::ZERO,
                error_backoff: Duration::from_secs(60),
                max_stale_ttl: None,
                thread_name: "test-swr-panic-fence".into(),
            },
            Arc::new(move || -> Result<String, String> {
                ps.wait();
                pr.wait();
                panic!("simulated stale loader panic");
            }),
        );
        assert!(panic_cache.force_refresh_async());
        p_started.wait();
        panic_cache.set_value("clean-state".to_string());
        p_release.wait();
        let wait_start = Instant::now();
        while panic_cache.in_flight() && wait_start.elapsed() < Duration::from_secs(1) {
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(panic_cache.last_error(), None);
        assert_eq!(
            *panic_cache.get_or_trigger_refresh().unwrap().value,
            "clean-state"
        );

        let max_cache = SwrCache::new(
            SwrConfig {
                fresh_ttl: Duration::from_secs(5),
                cold_wait_timeout: Duration::MAX,
                error_backoff: Duration::ZERO,
                max_stale_ttl: None,
                thread_name: "test-swr-dur-max".into(),
            },
            Arc::new(|| Ok(99usize)),
        );
        assert_eq!(*max_cache.get_or_trigger_refresh().unwrap().value, 99);

        let seq = Arc::new(AtomicUsize::new(0));
        let seq_clone = Arc::clone(&seq);
        let bounded = SwrCache::new(
            SwrConfig {
                fresh_ttl: Duration::from_millis(20),
                cold_wait_timeout: Duration::from_secs(2),
                error_backoff: Duration::ZERO,
                max_stale_ttl: Some(Duration::from_millis(60)),
                thread_name: "test-swr-max-stale".into(),
            },
            Arc::new(move || Ok(seq_clone.fetch_add(1, Ordering::SeqCst) + 1)),
        );
        assert_eq!(*bounded.get_or_trigger_refresh().unwrap().value, 1);
        thread::sleep(Duration::from_millis(80));
        assert!(!bounded.is_unchanged(1));
        let refreshed = bounded.get_or_trigger_refresh().unwrap();
        assert_eq!(*refreshed.value, 2);
        assert_eq!(refreshed.rev, 2);
    }
}
