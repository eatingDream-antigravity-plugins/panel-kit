//! Property-based tests (proptest), bounded finite-state model checking (I2),
//! differential reference oracles (I3), and failure-class regression invariants
//! for `agy-mcp-kit`.
//!
//! Kept strictly under top-level `tests/` so downstream plugins that vendor
//! `src/*.rs` via `scripts/sync-kit.sh` inherit zero dev-dependencies.

use agy_mcp_kit::{
    dispatch_jsonrpc, dispatch_mcp_jsonrpc, dispatch_mcp_jsonrpc_str, ensure_not_in_test,
    escape_json_for_inline_script, filter_tools_for_session, guard_host_effect,
    is_safe_js_identifier, is_tool_allowed_in_catalog, is_tool_callable_by_in_catalog, jsonrpc_ok,
    negotiate_protocol_version, read_bounded_frame, serialize_boot_json, write_jsonrpc_frame,
    BoundedFrame, CompiledTemplate, HtmlLoader, McpSession, SwrCache, SwrConfig, ToolCaller,
    ToolVisibility, INVALID_REQUEST, LATEST_PROTOCOL_VERSION, PARSE_ERROR,
    SUPPORTED_PROTOCOL_VERSIONS, TEST_GUARD_ENV,
};
use proptest::prelude::*;
use proptest::test_runner::{Config as ProptestConfig, RngAlgorithm, TestRng, TestRunner};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io::{self, BufRead, BufReader, Cursor, Read};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Barrier, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const DETERMINISTIC_SEED: [u8; 32] = [
    0xA1, 0x67, 0x20, 0x26, 0x12, 0x03, 0x00, 0x01, 0x4B, 0x49, 0x54, 0x56, 0x32, 0x50, 0x42, 0x54,
    0xDE, 0xAD, 0xBE, 0xEF, 0x13, 0x37, 0xC0, 0xDE, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,
];

fn deterministic_runner(cases: u32) -> TestRunner {
    let config = ProptestConfig {
        cases,
        max_shrink_iters: 2048,
        failure_persistence: None,
        ..ProptestConfig::default()
    };
    let rng = TestRng::from_seed(RngAlgorithm::ChaCha, &DETERMINISTIC_SEED);
    TestRunner::new_with_rng(config, rng)
}

#[derive(Default)]
struct TelemetryInner {
    valid_samples: usize,
    discards: usize,
    branches: BTreeMap<&'static str, usize>,
}

struct PropertyTelemetry {
    name: &'static str,
    inner: Mutex<TelemetryInner>,
}

impl PropertyTelemetry {
    fn new(name: &'static str) -> Self {
        Self {
            name,
            inner: Mutex::new(TelemetryInner::default()),
        }
    }

    fn record_sample(&self) {
        self.inner.lock().unwrap().valid_samples += 1;
    }

    fn hit(&self, branch: &'static str) {
        *self
            .inner
            .lock()
            .unwrap()
            .branches
            .entry(branch)
            .or_insert(0) += 1;
    }

    fn valid_samples(&self) -> usize {
        self.inner.lock().unwrap().valid_samples
    }

    fn branch_count(&self, branch: &'static str) -> usize {
        self.inner
            .lock()
            .unwrap()
            .branches
            .get(branch)
            .copied()
            .unwrap_or(0)
    }

    fn emit(&self) {
        let g = self.inner.lock().unwrap();
        let mut branch_map = Map::new();
        for (k, v) in &g.branches {
            branch_map.insert((*k).to_string(), json!(v));
        }
        eprintln!(
            "[PBT_TELEMETRY] {}",
            json!({
                "property": self.name,
                "seedHex": "a1672026120300014b49545632504254",
                "validSamples": g.valid_samples,
                "discards": g.discards,
                "branchHits": branch_map,
            })
        );
    }
}

// ============================================================================
// Tier 1: Static Type & Contract Constraints
// ============================================================================

#[test]
fn tier1_static_enum_contracts_are_exhaustive() {
    let all_vis = [
        ToolVisibility::ModelAndApp,
        ToolVisibility::ModelOnly,
        ToolVisibility::AppOnly,
        ToolVisibility::Hidden,
    ];
    let all_callers = [ToolCaller::Model, ToolCaller::App];

    for vis in all_vis {
        for caller in all_callers {
            for apps_capable in [false, true] {
                let expected = match (vis, caller, apps_capable) {
                    (ToolVisibility::Hidden, _, _) => false,
                    (ToolVisibility::AppOnly, ToolCaller::Model, _) => false,
                    (ToolVisibility::AppOnly, ToolCaller::App, cap) => cap,
                    (ToolVisibility::ModelOnly, ToolCaller::App, _) => false,
                    (ToolVisibility::ModelOnly, ToolCaller::Model, _) => true,
                    (ToolVisibility::ModelAndApp, ToolCaller::Model, _) => true,
                    (ToolVisibility::ModelAndApp, ToolCaller::App, cap) => cap,
                };
                let tool = match vis {
                    ToolVisibility::ModelAndApp => json!({"name": "t"}),
                    ToolVisibility::ModelOnly => {
                        json!({"name": "t", "_meta": {"ui": {"visibility": ["model"]}}})
                    }
                    ToolVisibility::AppOnly => {
                        json!({"name": "t", "_meta": {"ui": {"visibility": ["app"]}}})
                    }
                    ToolVisibility::Hidden => {
                        json!({"name": "t", "_meta": {"ui": {"visibility": []}}})
                    }
                };
                assert_eq!(ToolVisibility::from_tool_json(&tool), vis);
                assert_eq!(
                    vis.is_allowed(apps_capable),
                    matches!(vis, ToolVisibility::ModelAndApp | ToolVisibility::ModelOnly)
                        || (apps_capable && matches!(vis, ToolVisibility::AppOnly))
                );
                assert_eq!(
                    is_tool_callable_by_in_catalog(
                        "t",
                        std::slice::from_ref(&tool),
                        caller,
                        apps_capable
                    ),
                    expected,
                    "matrix mismatch for ({vis:?}, {caller:?}, apps_capable={apps_capable})"
                );
                let catalog_ok =
                    is_tool_allowed_in_catalog("t", std::slice::from_ref(&tool), apps_capable);
                assert_eq!(catalog_ok, vis.is_allowed(apps_capable));
            }
        }
    }

    // Closed BoundedFrame variants compile-checked.
    let frames = [
        BoundedFrame::Line(String::new()),
        BoundedFrame::TooLarge,
        BoundedFrame::Eof,
    ];
    assert_eq!(frames.len(), 3);
}

// ============================================================================
// Tier 2: I2 — Bounded Exhaustive BFS Model of SwrState + Negative Self-Test
//         + Production Entrypoint Replay + 100-Thread Single-Flight Proof
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
enum SwrEvent {
    ColdRead,
    WarmRead,
    RefreshStart,
    RefreshOk(u8),
    RefreshErr,
    RefreshPanic,
    SetValue(u8),
    Invalidate,
    TtlExpire,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
struct SwrModelState {
    value: Option<u8>,
    rev: u8,
    generation: u8,
    stale: bool,
    in_flight: bool,
    in_flight_gen: Option<u8>,
    has_error: bool,
    /// Ghost variable tracking the highest value written via `SetValue` in the current epoch,
    /// so we can detect if a stale `RefreshOk` ever overwrites it.
    last_set_value: Option<(u8, u8)>, // (gen, val)
}

impl SwrModelState {
    fn initial() -> Self {
        Self {
            value: None,
            rev: 0,
            generation: 0,
            stale: false,
            in_flight: false,
            in_flight_gen: None,
            has_error: false,
            last_set_value: None,
        }
    }
}

fn step_swr_model(
    st: SwrModelState,
    ev: SwrEvent,
    max_gen: u8,
    inject_broken_gen_fence: bool,
) -> Option<SwrModelState> {
    let mut next = st;
    match ev {
        SwrEvent::ColdRead => {
            if st.value.is_some() {
                return None;
            }
            if !st.in_flight {
                next.in_flight = true;
                next.in_flight_gen = Some(st.generation);
            }
        }
        SwrEvent::WarmRead => {
            st.value?;
            if st.stale && !st.in_flight {
                next.in_flight = true;
                next.in_flight_gen = Some(st.generation);
            }
        }
        SwrEvent::RefreshStart => {
            if st.in_flight {
                return None;
            }
            next.in_flight = true;
            next.in_flight_gen = Some(st.generation);
        }
        SwrEvent::RefreshOk(val) => {
            let rgen = st.in_flight_gen?;
            if inject_broken_gen_fence || st.generation == rgen {
                next.value = Some(val);
                next.rev = next.rev.saturating_add(1);
                next.stale = false;
                next.has_error = false;
            }
            next.in_flight = false;
            next.in_flight_gen = None;
        }
        SwrEvent::RefreshErr => {
            let rgen = st.in_flight_gen?;
            if st.generation == rgen {
                next.has_error = true;
            }
            next.in_flight = false;
            next.in_flight_gen = None;
        }
        SwrEvent::RefreshPanic => {
            let rgen = st.in_flight_gen?;
            if st.generation == rgen {
                next.has_error = true;
            }
            next.in_flight = false;
            next.in_flight_gen = None;
        }
        SwrEvent::SetValue(val) => {
            if st.generation >= max_gen {
                return None;
            }
            next.generation += 1;
            next.value = Some(val);
            next.rev = next.rev.saturating_add(1);
            next.stale = false;
            next.has_error = false;
            next.last_set_value = Some((next.generation, val));
        }
        SwrEvent::Invalidate => {
            if st.generation >= max_gen {
                return None;
            }
            next.generation += 1;
            next.stale = true;
            next.has_error = false;
            next.last_set_value = None;
        }
        SwrEvent::TtlExpire => {
            if st.value.is_none() || st.stale {
                return None;
            }
            next.stale = true;
        }
    }
    Some(next)
}

fn check_swr_invariants(
    prev: SwrModelState,
    ev: SwrEvent,
    next: SwrModelState,
) -> Result<(), String> {
    if next.in_flight != next.in_flight_gen.is_some() {
        return Err("in_flight flag diverged from in_flight_gen".to_string());
    }
    if next.rev < prev.rev {
        return Err(format!("rev regressed from {} to {}", prev.rev, next.rev));
    }
    if matches!(ev, SwrEvent::RefreshPanic) && next.in_flight {
        return Err("in_flight remained true after panic".to_string());
    }
    // Critical I2 monotonicity invariant: if SetValue(v_new) ran at generation g,
    // an older in-flight RefreshOk(v_old) from rgen < g MUST NOT overwrite `value`.
    if let (SwrEvent::RefreshOk(_), Some(rgen), Some((set_gen, set_val))) =
        (ev, prev.in_flight_gen, prev.last_set_value)
    {
        if rgen < set_gen && next.value != Some(set_val) {
            return Err(format!(
                "stale refresh from gen {rgen} overwrote SetValue({set_val}) from gen {set_gen} with {:?}",
                next.value
            ));
        }
    }
    Ok(())
}

struct BfsOutcome {
    reachable_states: usize,
    transitions: usize,
    max_depth_reached: usize,
    violation: Option<(String, Vec<SwrEvent>)>,
}

fn run_swr_bfs(max_gen: u8, max_depth: usize, inject_broken_gen_fence: bool) -> BfsOutcome {
    let events = [
        SwrEvent::ColdRead,
        SwrEvent::WarmRead,
        SwrEvent::RefreshStart,
        SwrEvent::RefreshOk(1),
        SwrEvent::RefreshOk(2),
        SwrEvent::RefreshErr,
        SwrEvent::RefreshPanic,
        SwrEvent::SetValue(2),
        SwrEvent::SetValue(3),
        SwrEvent::Invalidate,
        SwrEvent::TtlExpire,
    ];
    let init = SwrModelState::initial();
    let mut visited = BTreeSet::new();
    visited.insert(init);
    let mut queue: VecDeque<(SwrModelState, Vec<SwrEvent>)> = VecDeque::new();
    queue.push_back((init, Vec::new()));

    let mut transitions = 0usize;
    let mut max_depth_reached = 0usize;

    while let Some((st, trace)) = queue.pop_front() {
        if trace.len() > max_depth_reached {
            max_depth_reached = trace.len();
        }
        if trace.len() >= max_depth {
            continue;
        }
        for &ev in &events {
            if let Some(next) = step_swr_model(st, ev, max_gen, inject_broken_gen_fence) {
                transitions += 1;
                let mut next_trace = trace.clone();
                next_trace.push(ev);
                if let Err(reason) = check_swr_invariants(st, ev, next) {
                    return BfsOutcome {
                        reachable_states: visited.len(),
                        transitions,
                        max_depth_reached,
                        violation: Some((reason, next_trace)),
                    };
                }
                if visited.insert(next) {
                    queue.push_back((next, next_trace));
                }
            }
        }
    }

    BfsOutcome {
        reachable_states: visited.len(),
        transitions,
        max_depth_reached,
        violation: None,
    }
}

fn wait_flag(pair: &(Mutex<bool>, Condvar), label: &str) {
    let (m, cv) = pair;
    let mut g = m.lock().unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while !*g {
        let rem = deadline
            .checked_duration_since(Instant::now())
            .filter(|d| !d.is_zero())
            .unwrap_or_else(|| panic!("timed out waiting for {label}"));
        let (next, res) = cv.wait_timeout(g, rem).unwrap();
        g = next;
        if res.timed_out() && !*g {
            panic!("timed out waiting for {label}");
        }
    }
}

#[test]
fn tier2_i2_swr_bounded_bfs_negative_self_test_and_production_replay() {
    // 1) Exhaustive BFS over clean SwrState model.
    let clean = run_swr_bfs(2, 6, false);
    eprintln!(
        "[MODEL_CHECK] {}",
        json!({
            "invariant": "I2_SwrState",
            "events": [
                "ColdRead", "WarmRead", "RefreshStart", "RefreshOk(1|2)",
                "RefreshErr", "RefreshPanic", "SetValue(2|3)", "Invalidate", "TtlExpire"
            ],
            "stateBounds": { "maxGenerations": 2, "maxDepth": 6, "maxInFlight": 1, "valueDomain": [1, 2, 3] },
            "reachableStates": clean.reachable_states,
            "transitions": clean.transitions,
            "maxDepthReached": clean.max_depth_reached,
            "assumptions": [
                "Single-flight mutex serializes state transitions",
                "Generation increments on SetValue and Invalidate",
                "Monotonic Instant clock approximated via explicit TtlExpire event"
            ]
        })
    );
    assert!(
        clean.violation.is_none(),
        "clean SWR BFS unexpectedly failed: {:?}",
        clean.violation
    );
    assert!(
        clean.reachable_states >= 50 && clean.transitions >= 200,
        "BFS state space suspiciously small: {} states / {} transitions",
        clean.reachable_states,
        clean.transitions
    );

    // 2) Negative self-test: broken generation fence MUST be caught with shortest counterexample.
    let broken = run_swr_bfs(2, 6, true);
    let (reason, counterexample) = broken
        .violation
        .expect("negative self-test failed: broken generation fence was NOT caught!");
    assert!(
        reason.contains("stale refresh"),
        "unexpected counterexample reason: {reason}"
    );
    assert!(
        counterexample.len() <= 4,
        "expected concise shortest counterexample, got: {counterexample:?}"
    );
    eprintln!(
        "[MODEL_NEGATIVE_SELF_TEST] {}",
        json!({
            "invariant": "I2_SwrState",
            "injectedBug": "ignore_generation_fence_on_refresh_ok",
            "caught": true,
            "reason": reason,
            "shortestCounterexample": format!("{counterexample:?}"),
        })
    );

    // 3) Replay shortest counterexample sequence directly on production SwrCache:
    //    RefreshStart(slow v_old=1) -> SetValue(v_new=2) -> RefreshOk(v_old=1)
    let started = Arc::new((Mutex::new(false), Condvar::new()));
    let release = Arc::new((Mutex::new(false), Condvar::new()));
    let s2 = Arc::clone(&started);
    let r2 = Arc::clone(&release);
    let cache = SwrCache::new(
        SwrConfig {
            fresh_ttl: Duration::from_secs(60),
            cold_wait_timeout: Duration::ZERO,
            error_backoff: Duration::ZERO,
            max_stale_ttl: None,
            thread_name: "pbt-i2-replay".to_string(),
        },
        Arc::new(move || {
            {
                let (m, cv) = &*s2;
                *m.lock().unwrap() = true;
                cv.notify_all();
            }
            {
                let (m, cv) = &*r2;
                let mut g = m.lock().unwrap();
                while !*g {
                    g = cv.wait(g).unwrap();
                }
            }
            Ok(1u8)
        }),
    );

    // Step 1: RefreshStart
    cache.prewarm();
    wait_flag(&started, "replay loader start");
    // Step 2: SetValue(2)
    cache.set_value(2u8);
    let after_set = cache.get_or_trigger_refresh().expect("fresh set_value");
    assert_eq!(*after_set.value, 2u8);
    assert_eq!(after_set.rev, 1);

    // Step 3: Release stale RefreshOk(1) and wait for completion.
    {
        let (m, cv) = &*release;
        *m.lock().unwrap() = true;
        cv.notify_all();
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    while cache.in_flight() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(2));
    }
    assert!(!cache.in_flight(), "stale refresh did not finish");
    let final_snap = cache.get_or_trigger_refresh().expect("value retained");
    assert_eq!(
        *final_snap.value, 2u8,
        "I2 violation on production replay: stale RefreshOk(1) overwrote SetValue(2)"
    );
    assert_eq!(final_snap.rev, 1, "stale refresh must not bump rev");
}

#[test]
fn tier2_i2_100_concurrent_cold_reads_single_generation_single_loader_call() {
    // Exact v2 I2 precondition: single generation, no active invalidation, 100 concurrent cold reads.
    let loader_calls = Arc::new(AtomicUsize::new(0));
    let calls_clone = Arc::clone(&loader_calls);
    let cache = SwrCache::new(
        SwrConfig {
            fresh_ttl: Duration::from_secs(60),
            cold_wait_timeout: Duration::from_secs(5),
            error_backoff: Duration::ZERO,
            max_stale_ttl: None,
            thread_name: "pbt-i2-100-cold".to_string(),
        },
        Arc::new(move || {
            calls_clone.fetch_add(1, Ordering::SeqCst);
            thread::sleep(Duration::from_millis(25));
            Ok("single-flight-payload".to_string())
        }),
    );

    const N: usize = 100;
    let barrier = Arc::new(Barrier::new(N));
    let mut handles = Vec::with_capacity(N);
    for _ in 0..N {
        let c = cache.clone();
        let b = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            b.wait();
            c.get_or_trigger_refresh()
        }));
    }

    let mut first_ptr: Option<*const String> = None;
    for h in handles {
        let snap = h
            .join()
            .expect("worker thread panicked")
            .expect("cold wait must receive loaded snapshot");
        assert_eq!(*snap.value, "single-flight-payload");
        assert_eq!(snap.rev, 1);
        assert!(!snap.stale);
        let ptr = Arc::as_ptr(&snap.value);
        if let Some(expected) = first_ptr {
            assert_eq!(ptr, expected, "all 100 readers must share the single Arc");
        } else {
            first_ptr = Some(ptr);
        }
    }
    assert_eq!(
        loader_calls.load(Ordering::SeqCst),
        1,
        "100 concurrent cold reads in single generation must invoke loader strictly once"
    );
}

#[test]
fn fc02_fc10_swr_backoff_respawn_stale_panic_max_stale_and_duration_max() {
    // 1) FC-02: Cold error_backoff prevents tight retry storms.
    let err_calls = Arc::new(AtomicUsize::new(0));
    let ec = Arc::clone(&err_calls);
    let err_cache = SwrCache::new(
        SwrConfig {
            fresh_ttl: Duration::from_secs(10),
            cold_wait_timeout: Duration::from_millis(500),
            error_backoff: Duration::from_secs(60),
            max_stale_ttl: None,
            thread_name: "pbt-fc02-backoff".to_string(),
        },
        Arc::new(move || {
            ec.fetch_add(1, Ordering::SeqCst);
            Err::<u32, String>("upstream unavailable".to_string())
        }),
    );
    assert!(err_cache.get_or_trigger_refresh().is_err());
    assert!(err_cache
        .last_error()
        .as_deref()
        .is_some_and(|e| e.contains("upstream unavailable")));
    // Second call within error_backoff must NOT re-trigger loader.
    assert!(err_cache.get_or_trigger_refresh().is_err());
    assert_eq!(err_calls.load(Ordering::SeqCst), 1);

    // 2) FC-10: Stale panicking loader must NOT pollute last_error after newer set_value.
    let panic_started = Arc::new((Mutex::new(false), Condvar::new()));
    let panic_release = Arc::new((Mutex::new(false), Condvar::new()));
    let ps = Arc::clone(&panic_started);
    let pr = Arc::clone(&panic_release);
    let panic_cache = SwrCache::new(
        SwrConfig {
            fresh_ttl: Duration::from_secs(60),
            cold_wait_timeout: Duration::ZERO,
            error_backoff: Duration::ZERO,
            max_stale_ttl: None,
            thread_name: "pbt-fc10-panic".to_string(),
        },
        Arc::new(move || -> Result<u32, String> {
            {
                let (m, cv) = &*ps;
                *m.lock().unwrap() = true;
                cv.notify_all();
            }
            {
                let (m, cv) = &*pr;
                let mut g = m.lock().unwrap();
                while !*g {
                    g = cv.wait(g).unwrap();
                }
            }
            panic!("simulated loader crash");
        }),
    );
    panic_cache.prewarm();
    wait_flag(&panic_started, "panic loader start");
    panic_cache.set_value(99u32);
    {
        let (m, cv) = &*panic_release;
        *m.lock().unwrap() = true;
        cv.notify_all();
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    while panic_cache.in_flight() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(2));
    }
    assert!(!panic_cache.in_flight());
    assert_eq!(
        panic_cache.last_error(),
        None,
        "stale panicking loader must not record error over newer generation"
    );
    assert_eq!(*panic_cache.get_or_trigger_refresh().unwrap().value, 99u32);

    // 3) FC-10: Cold-wait respawn after invalidate() when stale in-flight loader finishes.
    let call_num = Arc::new(AtomicUsize::new(0));
    let cn = Arc::clone(&call_num);
    let r1_started = Arc::new((Mutex::new(false), Condvar::new()));
    let r1_release = Arc::new((Mutex::new(false), Condvar::new()));
    let r1s = Arc::clone(&r1_started);
    let r1r = Arc::clone(&r1_release);
    let respawn_cache = SwrCache::new(
        SwrConfig {
            fresh_ttl: Duration::from_secs(60),
            cold_wait_timeout: Duration::from_secs(2),
            error_backoff: Duration::ZERO,
            max_stale_ttl: None,
            thread_name: "pbt-fc10-respawn".to_string(),
        },
        Arc::new(move || {
            let n = cn.fetch_add(1, Ordering::SeqCst) + 1;
            if n == 1 {
                {
                    let (m, cv) = &*r1s;
                    *m.lock().unwrap() = true;
                    cv.notify_all();
                }
                {
                    let (m, cv) = &*r1r;
                    let mut g = m.lock().unwrap();
                    while !*g {
                        g = cv.wait(g).unwrap();
                    }
                }
                Ok("stale-gen-0".to_string())
            } else {
                Ok("fresh-gen-1".to_string())
            }
        }),
    );
    respawn_cache.prewarm();
    wait_flag(&r1_started, "respawn loader start");
    respawn_cache.invalidate();
    let rc_waiter = respawn_cache.clone();
    let waiter = thread::spawn(move || rc_waiter.get_or_trigger_refresh());
    thread::sleep(Duration::from_millis(15));
    {
        let (m, cv) = &*r1_release;
        *m.lock().unwrap() = true;
        cv.notify_all();
    }
    let snap = waiter
        .join()
        .unwrap()
        .expect("cold waiter must respawn after stale refresh finishes");
    assert_eq!(*snap.value, "fresh-gen-1");
    assert_eq!(call_num.load(Ordering::SeqCst), 2);

    // 4) FC-10: max_stale_ttl expiry returns Err and triggers refresh; Duration::MAX never panics.
    let exp_cache = SwrCache::new(
        SwrConfig {
            fresh_ttl: Duration::from_millis(1),
            cold_wait_timeout: Duration::ZERO,
            error_backoff: Duration::ZERO,
            max_stale_ttl: Some(Duration::from_millis(5)),
            thread_name: "pbt-fc10-maxstale".to_string(),
        },
        Arc::new(|| {
            thread::sleep(Duration::from_millis(30));
            Ok(42u32)
        }),
    );
    exp_cache.set_value(7u32);
    thread::sleep(Duration::from_millis(15));
    assert!(
        exp_cache.get_or_trigger_refresh().is_err(),
        "expired value beyond max_stale_ttl must not be served"
    );

    let dur_max_cache = SwrCache::new(
        SwrConfig {
            fresh_ttl: Duration::MAX,
            cold_wait_timeout: Duration::MAX,
            error_backoff: Duration::MAX,
            max_stale_ttl: Some(Duration::MAX),
            thread_name: "pbt-fc10-durmax".to_string(),
        },
        Arc::new(|| Ok(123u32)),
    );
    let dm = dur_max_cache
        .get_or_trigger_refresh()
        .expect("Duration::MAX must not panic on deadline arithmetic");
    assert_eq!(*dm.value, 123u32);
}

// ============================================================================
// Tier 3: I3 — Differential Oracle + Proptest for `html_boot` (FC-04)
// ============================================================================

fn adversarial_string_strategy() -> impl Strategy<Value = String> {
    let token = prop_oneof![
        Just("</script>".to_string()),
        Just("</SCRIPT>".to_string()),
        Just("<script>alert(1)</script>".to_string()),
        Just("<!--".to_string()),
        Just("-->".to_string()),
        Just("&amp;".to_string()),
        Just("\u{2028}".to_string()),
        Just("\u{2029}".to_string()),
        Just("\"".to_string()),
        Just("\\".to_string()),
        Just("\n\r\t\x00\x1f".to_string()),
        Just("safe_ascii_123".to_string()),
        Just("中文日本語🚀".to_string()),
    ];
    prop::collection::vec(token, 0..10).prop_map(|parts| parts.concat())
}

fn adversarial_json_strategy() -> impl Strategy<Value = Value> {
    let leaf = prop_oneof![
        Just(Value::Null),
        any::<bool>().prop_map(Value::Bool),
        (-1_000_000i64..1_000_000i64).prop_map(|n| json!(n)),
        adversarial_string_strategy().prop_map(Value::String),
    ];
    leaf.prop_recursive(3, 48, 6, |inner| {
        prop_oneof![
            prop::collection::vec(inner.clone(), 0..6).prop_map(Value::Array),
            prop::collection::vec((adversarial_string_strategy(), inner), 0..6).prop_map(|pairs| {
                let mut m = Map::new();
                for (k, v) in pairs {
                    m.insert(k, v);
                }
                Value::Object(m)
            }),
        ]
    })
}

#[test]
fn tier3_i3_fc04_html_boot_differential_oracle_and_script_breakout_closure() {
    let mut runner = deterministic_runner(300);
    let tel = PropertyTelemetry::new("I3_FC04_html_boot_serialize_boot_json");

    runner
        .run(&adversarial_json_strategy(), |val| {
            tel.record_sample();
            let fast = serialize_boot_json(&val);
            let reference = escape_json_for_inline_script(&serde_json::to_string(&val).unwrap());
            prop_assert_eq!(
                &fast,
                &reference,
                "streaming InlineScriptFormatter diverged from reference oracle"
            );

            // Must contain zero raw inline-script hazards.
            let lsep = '\u{2028}';
            let psep = '\u{2029}';
            prop_assert!(!fast.contains('<'), "raw '<' leaked: {}", fast);
            prop_assert!(!fast.contains('>'), "raw '>' leaked: {}", fast);
            prop_assert!(!fast.contains('&'), "raw '&' leaked: {}", fast);
            prop_assert!(!fast.contains(lsep), "raw U+2028 leaked");
            prop_assert!(!fast.contains(psep), "raw U+2029 leaked");
            prop_assert!(!fast.to_ascii_lowercase().contains("</script"));
            prop_assert!(!fast.contains("<!--"));
            prop_assert!(!fast.contains("-->"));

            if fast.contains("\\u003c") {
                tel.hit("escaped_lt");
            }
            if fast.contains("\\u003e") {
                tel.hit("escaped_gt");
            }
            if fast.contains("\\u0026") {
                tel.hit("escaped_amp");
            }
            if fast.contains("\\u2028") || fast.contains("\\u2029") {
                tel.hit("escaped_line_sep");
            }

            // Lossless JSON round-trip.
            let decoded: Value = serde_json::from_str(&fast)
                .expect("escaped inline-script JSON must parse back as valid JSON");
            prop_assert_eq!(decoded, val);
            Ok(())
        })
        .expect("html_boot differential property failed");

    assert!(tel.valid_samples() >= 256);
    assert!(tel.branch_count("escaped_lt") > 0);
    assert!(tel.branch_count("escaped_amp") > 0);
    assert!(tel.branch_count("escaped_line_sep") > 0);
    tel.emit();
}

#[test]
fn tier3_i3_fc04_html_boot_global_var_safety_and_disk_limits() {
    let tpl = CompiledTemplate::from_html(
        "<!doctype html><script>/*__BOOT__*/</script>",
        "/*__BOOT__*/",
    );
    let payload = json!({"k": "</script><!--\u{2028}&"});

    let name_strat = prop_oneof![
        Just(String::new()),
        Just("__proto__".to_string()),
        Just("constructor".to_string()),
        Just("prototype".to_string()),
        Just("class".to_string()),
        Just("return".to_string()),
        Just("await".to_string()),
        Just("yield".to_string()),
        Just("default".to_string()),
        Just("__BOOT_DATA__".to_string()),
        Just("$valid_1".to_string()),
        adversarial_string_strategy(),
    ];

    let mut runner = deterministic_runner(260);
    let tel = PropertyTelemetry::new("I3_FC04_html_boot_global_var");

    runner
        .run(&name_strat, |name| {
            tel.record_sample();
            let forbidden = name.is_empty()
                || matches!(name.as_str(), "__proto__" | "constructor" | "prototype");
            let res = tpl.try_render_with_global_json(&name, &payload);
            if forbidden {
                tel.hit("rejected_proto_or_empty");
                prop_assert!(res.is_err(), "forbidden global {:?} was accepted", name);
                let fallback = tpl.render_with_global_json(&name, &payload);
                prop_assert!(fallback.contains("/* invalid boot global */"));
            } else {
                let html = res.expect("non-forbidden global must render safely");
                let script_inner = html
                    .strip_prefix("<!doctype html><script>")
                    .and_then(|s| s.strip_suffix("</script>"))
                    .expect("script envelope broken");
                let lsep = '\u{2028}';
                let psep = '\u{2029}';
                prop_assert!(!script_inner.contains('<'));
                prop_assert!(!script_inner.contains('>'));
                prop_assert!(!script_inner.contains('&'));
                prop_assert!(!script_inner.contains(lsep));
                prop_assert!(!script_inner.contains(psep));

                if is_safe_js_identifier(&name) {
                    tel.hit("dot_identifier");
                    let expected_prefix = format!("window.{name}=");
                    prop_assert!(script_inner.starts_with(&expected_prefix));
                } else {
                    tel.hit("bracket_escaped");
                    prop_assert!(script_inner.starts_with("window[\""));
                }
            }
            Ok(())
        })
        .expect("global var safety property failed");

    assert!(tel.branch_count("rejected_proto_or_empty") > 0);
    assert!(tel.branch_count("dot_identifier") > 0);
    assert!(tel.branch_count("bracket_escaped") > 0);
    tel.emit();

    // FC-04 disk fallback on empty / oversized (>10 MiB) files.
    let tmp_dir = std::env::temp_dir().join(format!("agy-kit-pbt-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&tmp_dir);
    let empty_file = tmp_dir.join("empty.html");
    std::fs::write(&empty_file, b"").unwrap();
    let loader = HtmlLoader::new("<html>embedded</html>", "/*__BOOT__*/", vec![empty_file]);
    assert_eq!(loader.load().render_with_boot(""), "<html>embedded</html>");

    let huge_file = tmp_dir.join("huge.html");
    let f = std::fs::File::create(&huge_file).unwrap();
    f.set_len(10 * 1024 * 1024 + 1).unwrap();
    drop(f);
    let huge_loader = HtmlLoader::new("<html>fallback</html>", "/*__BOOT__*/", vec![huge_file]);
    assert_eq!(
        huge_loader.load().render_with_boot(""),
        "<html>fallback</html>"
    );
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

// ============================================================================
// Tier 3: I3 — Proptest for `mcp_protocol` (FC-03, FC-09) + `read_bounded_frame`
// ============================================================================

#[test]
fn tier3_i3_fc09_tool_visibility_fail_closed_on_malformed_metadata() {
    let malformed_vis = prop_oneof![
        Just(json!([])),
        Just(json!("model")),
        Just(json!("app")),
        Just(json!(123)),
        Just(json!(true)),
        Just(json!(null)),
        Just(json!({"model": true})),
        Just(json!(["admin"])),
        Just(json!(["MODEL"])),
        Just(json!(["APP"])),
        prop::collection::vec(
            prop_oneof![
                Just(json!("bogus")),
                Just(json!("")),
                Just(json!(42)),
                Just(json!(null)),
                Just(json!({"app": true})),
                Just(json!("MODEL")),
            ],
            1..5
        )
        .prop_map(Value::Array),
    ];

    let mut runner = deterministic_runner(260);
    let tel = PropertyTelemetry::new("I3_FC09_tool_visibility_fail_closed");

    runner
        .run(&malformed_vis, |vis_val| {
            tel.record_sample();
            let tool = json!({
                "name": "sensitive_tool",
                "_meta": { "ui": { "visibility": vis_val } }
            });
            let parsed = ToolVisibility::from_tool_json(&tool);
            prop_assert_eq!(parsed, ToolVisibility::Hidden);
            prop_assert!(!parsed.is_allowed(false));
            prop_assert!(!parsed.is_allowed(true));

            let catalog = [tool];
            for apps_capable in [false, true] {
                prop_assert!(!is_tool_allowed_in_catalog(
                    "sensitive_tool",
                    &catalog,
                    apps_capable
                ));
                prop_assert!(!is_tool_callable_by_in_catalog(
                    "sensitive_tool",
                    &catalog,
                    ToolCaller::Model,
                    apps_capable
                ));
                prop_assert!(!is_tool_callable_by_in_catalog(
                    "sensitive_tool",
                    &catalog,
                    ToolCaller::App,
                    apps_capable
                ));
                let filtered = filter_tools_for_session(&catalog, apps_capable);
                prop_assert!(filtered.is_empty());
            }
            tel.hit("fail_closed_hidden");
            Ok(())
        })
        .expect("fail-closed visibility property failed");

    assert!(tel.valid_samples() >= 256);
    tel.emit();
}

#[test]
fn tier3_i3_fc03_fc09_mcp_ids_session_lifecycle_and_batch_rules() {
    let id_strat = prop_oneof![
        (-500i64..500i64).prop_map(|n| (json!(n), true)),
        prop_oneof![Just("req-1"), Just(""), Just("id:abc")].prop_map(|s| (json!(s), true)),
        Just((json!(1.5), false)),
        Just((json!(true), false)),
        Just((json!(false), false)),
        Just((json!(null), false)),
        Just((json!([]), false)),
        Just((json!({}), false)),
    ];

    let mut runner = deterministic_runner(280);
    let tel = PropertyTelemetry::new("I3_FC03_FC09_mcp_ids_and_lifecycle");

    runner
        .run(
            &(
                id_strat,
                prop::sample::select(SUPPORTED_PROTOCOL_VERSIONS),
                any::<bool>(),
                prop_oneof![
                    Just("ping"),
                    Just("initialize"),
                    Just("tools/list"),
                    Just("tools/call"),
                    Just("resources/read"),
                ],
            ),
            |((id_val, id_valid), version, initialized, method)| {
                tel.record_sample();
                let session = McpSession {
                    protocol_version: version,
                    apps_capable: true,
                    initialized,
                };
                let msg = json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "method": method,
                });
                let mut called = false;
                let resp = dispatch_mcp_jsonrpc(session, &msg, |req| {
                    called = true;
                    req.get("id")
                        .map(|id| jsonrpc_ok(id.clone(), json!({"ok": true})))
                })
                .expect("message with id field must produce a response");

                if !id_valid {
                    tel.hit("invalid_id_rejected");
                    prop_assert!(!called);
                    prop_assert_eq!(&resp["id"], &Value::Null);
                    prop_assert_eq!(&resp["error"]["code"], &json!(INVALID_REQUEST));
                } else if method == "initialize" && initialized {
                    tel.hit("dup_init_rejected");
                    prop_assert!(!called);
                    prop_assert_eq!(&resp["id"], &id_val);
                    prop_assert_eq!(&resp["error"]["code"], &json!(INVALID_REQUEST));
                } else if !initialized && method != "ping" && method != "initialize" {
                    tel.hit("pre_init_rejected");
                    prop_assert!(!called);
                    prop_assert_eq!(&resp["id"], &id_val);
                    prop_assert_eq!(&resp["error"]["code"], &json!(INVALID_REQUEST));
                } else {
                    tel.hit("valid_dispatched");
                    prop_assert!(called);
                    prop_assert_eq!(&resp["id"], &id_val);
                    prop_assert_eq!(&resp["result"]["ok"], &json!(true));
                }

                // Batch rules check for this protocol version:
                let batch = json!([
                    { "jsonrpc": "2.0", "id": 1, "method": "ping" },
                    { "jsonrpc": "2.0", "method": "notifications/initialized" }
                ]);
                let mut batch_hits = 0usize;
                let batch_resp = dispatch_mcp_jsonrpc(session, &batch, |req| {
                    batch_hits += 1;
                    req.get("id").map(|id| jsonrpc_ok(id.clone(), json!({})))
                })
                .expect("batch containing request must produce response");

                if matches!(version, "2025-11-25" | "2025-06-18") {
                    tel.hit("modern_batch_rejected");
                    prop_assert_eq!(batch_hits, 0);
                    prop_assert_eq!(&batch_resp["error"]["code"], &json!(INVALID_REQUEST));
                } else {
                    tel.hit("legacy_batch_allowed");
                    let arr = batch_resp.as_array().expect("legacy batch returns array");
                    prop_assert_eq!(arr.len(), 1);
                    prop_assert_eq!(&arr[0]["id"], &json!(1));
                }

                // Batched initialize is ALWAYS rejected across ALL versions.
                let init_batch = json!([
                    { "jsonrpc": "2.0", "id": 1, "method": "initialize" }
                ]);
                let ib_resp = dispatch_mcp_jsonrpc(session, &init_batch, |_| {
                    panic!("batched initialize must never reach handler")
                })
                .expect("batched initialize must return error");
                prop_assert_eq!(&ib_resp["error"]["code"], &json!(INVALID_REQUEST));

                Ok(())
            },
        )
        .expect("MCP lifecycle/batch property failed");

    assert!(tel.valid_samples() >= 256);
    assert!(tel.branch_count("invalid_id_rejected") > 0);
    assert!(tel.branch_count("dup_init_rejected") > 0);
    assert!(tel.branch_count("pre_init_rejected") > 0);
    assert!(tel.branch_count("modern_batch_rejected") > 0);
    assert!(tel.branch_count("legacy_batch_allowed") > 0);
    tel.emit();

    // try_negotiate validation + frozen state + dispatch_mcp_jsonrpc_str parse error.
    let mut sess = McpSession::default();
    assert!(sess.try_negotiate(&json!("not-an-obj")).is_err());
    assert!(!sess.initialized);
    assert!(sess
        .try_negotiate(
            &json!({"protocolVersion": "   ", "capabilities": {}, "clientInfo": {"name": "c"}})
        )
        .is_err());
    assert!(sess
        .try_negotiate(&json!({"protocolVersion": "2025-11-25", "capabilities": [], "clientInfo": {"name": "c"}}))
        .is_err());
    assert!(sess
        .try_negotiate(&json!({"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": ""}}))
        .is_err());
    assert!(!sess.initialized);
    assert_eq!(
        sess.try_negotiate(&json!({
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": {"name": "test-client"}
        })),
        Ok(("2025-06-18", false))
    );
    assert!(sess
        .try_negotiate(&json!({
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": {"name": "test-client"}
        }))
        .is_err());
    assert_eq!(sess.protocol_version, "2025-06-18");
    assert_eq!(
        negotiate_protocol_version(Some("unknown-future")),
        LATEST_PROTOCOL_VERSION
    );

    let parse_err = dispatch_mcp_jsonrpc_str(sess, "{broken json", |_| None).unwrap();
    assert_eq!(parse_err["error"]["code"], json!(PARSE_ERROR));
    let generic_ok = dispatch_jsonrpc(
        &json!({"jsonrpc": "2.0", "id": "s1", "method": "ping"}),
        |req| Some(jsonrpc_ok(req["id"].clone(), json!("pong"))),
    )
    .unwrap();
    assert_eq!(generic_ok["result"], json!("pong"));
}

/// Reader that injects periodic `EINTR` errors to verify `read_bounded_frame` retry handling.
struct EintrReader<R> {
    inner: R,
    reads: usize,
}

impl<R: Read> Read for EintrReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.reads += 1;
        if self.reads % 5 == 0 {
            return Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "synthetic EINTR",
            ));
        }
        self.inner.read(buf)
    }
}

/// Independent reference specification for newline-delimited bounded UTF-8 framing.
fn reference_read_all_frames(stream: &[u8], max_bytes: usize) -> Vec<Result<BoundedFrame, ()>> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos < stream.len() {
        let end = stream[pos..]
            .iter()
            .position(|&b| b == b'\n')
            .map(|rel| pos + rel);
        let (raw_line, next_pos) = match end {
            Some(nl) => (&stream[pos..nl], nl + 1),
            None => (&stream[pos..], stream.len()),
        };
        let stripped = raw_line.strip_suffix(b"\r").unwrap_or(raw_line);
        if stripped.len() > max_bytes {
            out.push(Ok(BoundedFrame::TooLarge));
        } else {
            match std::str::from_utf8(stripped) {
                Ok(s) => out.push(Ok(BoundedFrame::Line(s.to_string()))),
                Err(_) => out.push(Err(())),
            }
        }
        pos = next_pos;
    }
    out.push(Ok(BoundedFrame::Eof));
    out
}

fn read_all_with_cap(
    stream: &[u8],
    max_bytes: usize,
    buf_cap: usize,
) -> Vec<Result<BoundedFrame, ()>> {
    let reader = EintrReader {
        inner: Cursor::new(stream),
        reads: 0,
    };
    let mut br = BufReader::with_capacity(buf_cap, reader);
    let mut scratch = Vec::new();
    let mut out = Vec::new();
    loop {
        match read_bounded_frame(&mut br, max_bytes, &mut scratch) {
            Ok(BoundedFrame::Eof) => {
                out.push(Ok(BoundedFrame::Eof));
                break;
            }
            Ok(frame) => out.push(Ok(frame)),
            Err(e) if e.kind() == io::ErrorKind::InvalidData => out.push(Err(())),
            Err(e) => panic!("unexpected I/O error: {e}"),
        }
    }
    // Verify reader reached clean EOF with no leftover bytes (retrying synthetic EINTR).
    loop {
        match br.fill_buf() {
            Ok(b) => {
                assert!(b.is_empty());
                break;
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => panic!("unexpected EOF check error: {e}"),
        }
    }
    out
}

#[test]
fn tier3_i3_read_bounded_frame_chunk_invariance_and_write_roundtrip() {
    let line_strat = prop_oneof![
        Just(b"".to_vec()),
        Just(b"a".to_vec()),
        Just(b"abcde".to_vec()),
        Just(b"abcdef".to_vec()),
        Just(b"abcde\r".to_vec()),
        Just(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}".to_vec()),
        Just(b"\xff\xfe".to_vec()),
        prop::collection::vec(
            prop_oneof![Just(b'x'), Just(b'\r'), Just(b' '), Just(b'1')],
            0..18
        ),
    ];
    let sep_strat = prop_oneof![Just(b"\n".to_vec()), Just(b"\r\n".to_vec())];
    let stream_strat = (
        0usize..12usize,
        prop::collection::vec((line_strat, sep_strat), 0..8),
        any::<bool>(),
    );

    let mut runner = deterministic_runner(280);
    let tel = PropertyTelemetry::new("I3_read_bounded_frame_chunk_invariance");

    runner
        .run(&stream_strat, |(max_bytes, segments, drop_final_nl)| {
            tel.record_sample();
            let mut raw = Vec::new();
            for (idx, (body, sep)) in segments.iter().enumerate() {
                raw.extend_from_slice(body);
                if !(drop_final_nl && idx + 1 == segments.len()) {
                    raw.extend_from_slice(sep);
                }
            }
            let expected = reference_read_all_frames(&raw, max_bytes);
            for &cap in &[1usize, 2, 3, 5, 7, 13, 64] {
                let actual = read_all_with_cap(&raw, max_bytes, cap);
                prop_assert_eq!(
                    &actual,
                    &expected,
                    "chunk-boundary mismatch at cap={}, max_bytes={}, raw={:?}",
                    cap,
                    max_bytes,
                    raw
                );
            }
            for item in &expected {
                match item {
                    Ok(BoundedFrame::Line(_)) => tel.hit("line"),
                    Ok(BoundedFrame::TooLarge) => tel.hit("too_large"),
                    Ok(BoundedFrame::Eof) => tel.hit("eof"),
                    Err(()) => tel.hit("invalid_utf8"),
                }
            }
            Ok(())
        })
        .expect("read_bounded_frame chunk invariance property failed");

    assert!(tel.branch_count("too_large") > 0);
    assert!(tel.branch_count("invalid_utf8") > 0);
    tel.emit();

    // write_jsonrpc_frame -> read_bounded_frame roundtrip.
    let msg = json!({"jsonrpc": "2.0", "id": 7, "result": {"ok": true, "msg": "hello"}});
    let mut wire = Vec::new();
    write_jsonrpc_frame(&mut wire, &msg).unwrap();
    assert!(wire.ends_with(b"\n"));
    let mut br = BufReader::with_capacity(3, Cursor::new(wire));
    let mut scratch = Vec::new();
    let frame = read_bounded_frame(&mut br, 1024, &mut scratch).unwrap();
    match frame {
        BoundedFrame::Line(line) => {
            let parsed: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(parsed, msg);
        }
        other => panic!("expected Line, got {other:?}"),
    }
}

// ============================================================================
// Tier 3: I3 — `test_guard` Caller-Site & Runtime Env Isolation (FC-08)
// ============================================================================

#[test]
fn tier3_i3_fc08_test_guard_caller_site_and_runtime_env() {
    let mut runner = deterministic_runner(128);
    let tel = PropertyTelemetry::new("I3_FC08_test_guard");

    // Caller-site #[cfg(test)] macro must refuse every generated host action.
    runner
        .run(&adversarial_string_strategy(), |action| {
            tel.record_sample();
            let err = guard_host_effect!(&action).unwrap_err();
            prop_assert!(err.contains("refusing host side effect during test build"));
            prop_assert!(err.contains(&action));
            tel.hit("cfg_test_refused");
            Ok(())
        })
        .expect("guard_host_effect! failed");

    // Because this integration test links `agy_mcp_kit` as an external crate built
    // with `#[cfg(not(test))]`, `ensure_not_in_test` exercises the runtime env path.
    let prev = std::env::var(TEST_GUARD_ENV).ok();
    for truthy in ["1", "true", "TRUE", " yes ", "On"] {
        std::env::set_var(TEST_GUARD_ENV, truthy);
        let err = ensure_not_in_test("pmset displaysleepnow").unwrap_err();
        assert!(err.contains(TEST_GUARD_ENV));
        tel.hit("runtime_env_denied");
    }
    for falsy in ["0", "false", "", "no"] {
        std::env::set_var(TEST_GUARD_ENV, falsy);
        assert!(ensure_not_in_test("pmset displaysleepnow").is_ok());
        tel.hit("runtime_env_allowed");
    }
    match prev {
        Some(v) => std::env::set_var(TEST_GUARD_ENV, v),
        None => std::env::remove_var(TEST_GUARD_ENV),
    }

    tel.emit();
}

#[test]
fn tier3_i4_minimal_dependencies_and_zero_outbound_network() {
    let manifest_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let cargo_toml =
        std::fs::read_to_string(manifest_dir.join("Cargo.toml")).expect("read Cargo.toml");

    // Parse [dependencies], [dependencies.<crate>], and [target.*.dependencies] strictly;
    // only serde and serde_json are permitted (dev-dependencies and build-dependencies excluded).
    let mut in_deps = false;
    let mut runtime_deps = Vec::new();
    for raw_line in cargo_toml.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') {
            let header = line.split('#').next().unwrap_or(line).trim();
            if let Some(sub) = header
                .strip_prefix("[dependencies.")
                .and_then(|s| s.strip_suffix(']'))
            {
                runtime_deps.push(sub.split('.').next().unwrap_or(sub).trim().to_string());
                in_deps = false;
            } else if header.starts_with("[target.") && header.contains(".dependencies.") {
                if let Some(after) = header.split(".dependencies.").nth(1) {
                    let sub = after.trim_end_matches(']');
                    runtime_deps.push(sub.split('.').next().unwrap_or(sub).trim().to_string());
                }
                in_deps = false;
            } else {
                in_deps = header == "[dependencies]"
                    || (header.starts_with("[target.") && header.ends_with(".dependencies]"));
            }
            continue;
        }
        if in_deps {
            if let Some((key, _)) = line.split_once('=') {
                runtime_deps.push(key.trim().to_string());
            }
        }
    }
    runtime_deps.sort();
    runtime_deps.dedup();
    assert_eq!(
        runtime_deps,
        vec!["serde".to_string(), "serde_json".to_string()],
        "runtime [dependencies] must stay minimal (serde + serde_json only)"
    );

    // Verify src/*.rs contain zero outbound network primitives.
    let forbidden = ["TcpStream", "UdpSocket", "reqwest", "ureq", "hyper"];
    for entry in std::fs::read_dir(manifest_dir.join("src")).expect("read src/") {
        let path = entry.expect("dir entry").path();
        if path.extension().and_then(|s| s.to_str()) != Some("rs") {
            continue;
        }
        let body = std::fs::read_to_string(&path).expect("read rs");
        for tok in forbidden {
            assert!(
                !body.contains(tok),
                "{} must not contain outbound network token `{}`",
                path.display(),
                tok
            );
        }
    }
}
