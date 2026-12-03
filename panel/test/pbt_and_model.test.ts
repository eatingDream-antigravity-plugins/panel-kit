import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  App,
  LATEST_PROTOCOL_VERSION,
  applyDocumentTheme,
  applyHostStyleVariables,
  parseColorLum,
  type BridgeDocument,
  type BridgeMessageEvent,
  type BridgeStyleElement,
  type BridgeWindow,
  type DocumentTheme,
  type HostContext,
  type ThemePreference,
} from "../bridge.ts";
import {
  checkEnNoCjk,
  checkI18nParity,
  checkPanelInvariants,
  checkRpcSerialization,
} from "../guard.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const TOKENS_CSS = fs.readFileSync(path.join(REPO_ROOT, "panel/tokens.css"), "utf8");
const SYNC_SCRIPT = path.join(REPO_ROOT, "scripts/sync-kit.sh");
const SANITIZE_SCRIPT = path.join(REPO_ROOT, "scripts/check_sanitized.sh");

// ============================================================================
// Zero-Dependency Deterministic PRNG + Delta-Debugging Shrinker + Telemetry
// ============================================================================

class SeededRng {
  private state: number;
  readonly seed: number;

  constructor(seed: number) {
    this.seed = seed >>> 0;
    this.state = this.seed || 0x9e3779b9;
  }

  nextU32(): number {
    let x = (this.state += 0x6d2b79f5);
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return (x ^ (x >>> 14)) >>> 0;
  }

  int(min: number, maxInclusive: number): number {
    const span = maxInclusive - min + 1;
    return min + (this.nextU32() % span);
  }

  bool(prob = 0.5): boolean {
    return this.nextU32() / 0x1_0000_0000 < prob;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.nextU32() % items.length];
  }
}

interface PropertyReport<T> {
  property: string;
  seed: number;
  validSamples: number;
  discards: number;
  branchHits: Record<string, number>;
  shrunkCounterexample: T | null;
}

function shrinkArray<E>(arr: E[], fails: (candidate: E[]) => boolean): E[] {
  let best = arr.slice();
  // Binary / delta-debugging removal passes.
  let chunk = Math.max(1, Math.floor(best.length / 2));
  while (best.length > 1) {
    let shrunk = false;
    for (let i = 0; i < best.length; i += chunk) {
      const candidate = best.slice(0, i).concat(best.slice(i + chunk));
      if (candidate.length > 0 && fails(candidate)) {
        best = candidate;
        shrunk = true;
        break;
      }
    }
    if (!shrunk) {
      if (chunk === 1) break;
      chunk = Math.max(1, Math.floor(chunk / 2));
    }
  }
  return best;
}

function runProperty<T>(opts: {
  name: string;
  seed: number;
  cases: number;
  gen: (rng: SeededRng) => T;
  shrink?: (val: T, fails: (v: T) => boolean) => T;
  predicate: (val: T, hit: (branch: string) => void) => boolean | void;
}): PropertyReport<T> {
  const rng = new SeededRng(opts.seed);
  const branchHits: Record<string, number> = {};
  const hit = (b: string): void => {
    branchHits[b] = (branchHits[b] ?? 0) + 1;
  };
  let validSamples = 0;
  let discards = 0;
  const maxAttempts = opts.cases * 4;

  for (let attempt = 0; attempt < maxAttempts && validSamples < opts.cases; attempt += 1) {
    const val = opts.gen(rng);
    let ok = true;
    let errMsg = "";
    try {
      const res = opts.predicate(val, hit);
      if (res === false) {
        ok = false;
        errMsg = "predicate returned false";
      }
    } catch (err) {
      if (err instanceof Error && err.message === "__DISCARD__") {
        discards += 1;
        continue;
      }
      ok = false;
      errMsg = err instanceof Error ? err.message : String(err);
    }
    validSamples += 1;
    if (!ok) {
      const fails = (cand: T): boolean => {
        try {
          return opts.predicate(cand, () => {}) === false;
        } catch {
          return true;
        }
      };
      const shrunk = opts.shrink ? opts.shrink(val, fails) : val;
      const report: PropertyReport<T> = {
        property: opts.name,
        seed: opts.seed,
        validSamples,
        discards,
        branchHits,
        shrunkCounterexample: shrunk,
      };
      throw new Error(
        `PBT failure [${opts.name}] seed=${opts.seed}: ${errMsg}\nshrunk=${JSON.stringify(report)}`
      );
    }
  }

  const report: PropertyReport<T> = {
    property: opts.name,
    seed: opts.seed,
    validSamples,
    discards,
    branchHits,
    shrunkCounterexample: null,
  };
  console.log(`[TS_PBT_TELEMETRY] ${JSON.stringify(report)}`);
  return report;
}

async function runAsyncProperty<T>(opts: {
  name: string;
  seed: number;
  cases: number;
  gen: (rng: SeededRng) => T;
  predicate: (val: T, hit: (branch: string) => void) => Promise<void>;
}): Promise<PropertyReport<T>> {
  const rng = new SeededRng(opts.seed);
  const branchHits: Record<string, number> = {};
  const hit = (b: string): void => {
    branchHits[b] = (branchHits[b] ?? 0) + 1;
  };
  let validSamples = 0;
  for (let i = 0; i < opts.cases; i += 1) {
    const val = opts.gen(rng);
    validSamples += 1;
    try {
      await opts.predicate(val, hit);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const report: PropertyReport<T> = {
        property: opts.name,
        seed: opts.seed,
        validSamples,
        discards: 0,
        branchHits,
        shrunkCounterexample: val,
      };
      throw new Error(
        `PBT failure [${opts.name}] seed=${opts.seed}: ${msg}\nshrunk=${JSON.stringify(report)}`
      );
    }
  }
  const report: PropertyReport<T> = {
    property: opts.name,
    seed: opts.seed,
    validSamples,
    discards: 0,
    branchHits,
    shrunkCounterexample: null,
  };
  console.log(`[TS_PBT_TELEMETRY] ${JSON.stringify(report)}`);
  return report;
}

// ============================================================================
// Fake DOM / Window Harness for Production Replay & Bridge PBT
// ============================================================================

interface FakeParent {
  sent: Array<{ msg: Record<string, unknown>; origin: string }>;
  postMessage(msg: unknown, origin: string): void;
}

interface FakeWindow extends BridgeWindow {
  listeners: Map<string, Set<(ev: BridgeMessageEvent) => void>>;
  rafQueue: Array<() => void>;
  emit(ev: BridgeMessageEvent): void;
  emitLoad(): void;
  flushRaf(): void;
}

interface FakeDocument extends BridgeDocument {
  attrs: Map<string, string>;
  vars: Map<string, string>;
  hasBootFrame: boolean;
  metaContent: string;
  rectHeight: number;
  throwOnRect: boolean;
  appendedProbes: number;
  detachedProbes: number;
  rootStyle: {
    colorScheme: string;
    backgroundColor: string;
    height: string;
    minHeight: string;
    setProperty(k: string, v: string): void;
  };
  bodyStyle: {
    backgroundColor: string;
    height: string;
    minHeight: string;
  };
}

function createFakeHost(opts: {
  initialTheme?: DocumentTheme;
  hasBootFrame?: boolean;
  readyState?: string;
  throwOnGetComputedStyle?: boolean;
  computedColor?: string;
} = {}): { parent: FakeParent; win: FakeWindow; doc: FakeDocument } {
  const sent: Array<{ msg: Record<string, unknown>; origin: string }> = [];
  const parent: FakeParent = {
    sent,
    postMessage(msg: unknown, origin: string) {
      sent.push({ msg: msg as Record<string, unknown>, origin });
    },
  };

  const listeners = new Map<string, Set<(ev: BridgeMessageEvent) => void>>();
  const rafQueue: Array<() => void> = [];

  const attrs = new Map<string, string>([
    ["data-theme", opts.initialTheme ?? "dark"],
  ]);
  const vars = new Map<string, string>();
  let metaContent: string = opts.initialTheme ?? "dark";
  let hasBootFrame = opts.hasBootFrame ?? false;
  const rootStyle = {
    colorScheme: opts.initialTheme ?? "dark",
    backgroundColor: opts.initialTheme === "light" ? "#F8FAFD" : "#0B0D12",
    height: "",
    minHeight: "100%",
    setProperty(k: string, v: string) {
      vars.set(k, v);
    },
  };
  const bodyStyle = {
    backgroundColor: opts.initialTheme === "light" ? "#F8FAFD" : "#0B0D12",
    height: "",
    minHeight: "100%",
  };
  const styleEls = new Map<string, BridgeStyleElement>();

  const doc: FakeDocument = {
    readyState: opts.readyState ?? "complete",
    attrs,
    vars,
    get hasBootFrame() {
      return hasBootFrame;
    },
    set hasBootFrame(v: boolean) {
      hasBootFrame = v;
    },
    get metaContent() {
      return metaContent;
    },
    set metaContent(v: string) {
      metaContent = v;
    },
    rectHeight: 120,
    throwOnRect: false,
    appendedProbes: 0,
    detachedProbes: 0,
    rootStyle,
    bodyStyle,
    documentElement: {
      style: rootStyle,
      getAttribute: (name: string) => attrs.get(name) ?? null,
      setAttribute: (name: string, val: string) => {
        attrs.set(name, val);
      },
      getBoundingClientRect: () => {
        if (doc.throwOnRect) throw new Error("layout fault");
        return { height: doc.rectHeight, width: 320 };
      },
      appendChild: () => {
        doc.appendedProbes += 1;
      },
      removeChild: () => {
        doc.detachedProbes += 1;
      },
    },
    body: {
      style: bodyStyle,
      appendChild: () => {
        doc.appendedProbes += 1;
      },
      removeChild: () => {
        doc.detachedProbes += 1;
      },
    },
    head: {
      appendChild: (node: unknown) => {
        const el = node as BridgeStyleElement;
        if (el?.id) styleEls.set(el.id, el);
      },
    },
    querySelector: (selector: string) => {
      if (selector === 'meta[name="color-scheme"]') {
        return {
          getAttribute: (n: string) => (n === "content" ? metaContent : null),
          setAttribute: (n: string, v: string) => {
            if (n === "content") metaContent = v;
          },
        };
      }
      if (selector === ".boot-frame") {
        return hasBootFrame ? { getAttribute: () => null, setAttribute: () => {} } : null;
      }
      return null;
    },
    getElementById: (id: string) => styleEls.get(id) ?? null,
    createElement: (_tag: string): BridgeStyleElement => {
      const styleObj = {
        color: "",
        backgroundColor: "",
        display: "",
        setProperty(n: string, v: string) {
          if (n === "background-color") this.backgroundColor = v;
          if (n === "color") this.color = v;
        },
      };
      return {
        id: "",
        textContent: "",
        style: styleObj,
        remove() {
          doc.detachedProbes += 1;
        },
      };
    },
  };

  const win: FakeWindow = {
    parent,
    innerWidth: 340,
    listeners,
    rafQueue,
    requestAnimationFrame(cb: () => void) {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    getComputedStyle(_elt: unknown) {
      if (opts.throwOnGetComputedStyle) throw new Error("computed style fault");
      return {
        backgroundColor: opts.computedColor ?? "",
        color: opts.computedColor ?? "",
        getPropertyValue: (prop: string) => vars.get(prop) ?? "",
      };
    },
    addEventListener(type: "message" | "load", fn: (ev: BridgeMessageEvent) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: "message" | "load", fn: (ev: BridgeMessageEvent) => void) {
      listeners.get(type)?.delete(fn);
    },
    emit(ev: BridgeMessageEvent) {
      for (const fn of [...(listeners.get("message") ?? [])]) fn(ev);
    },
    emitLoad() {
      for (const fn of [...(listeners.get("load") ?? [])]) fn({});
    },
    flushRaf() {
      const q = rafQueue.splice(0, rafQueue.length);
      for (const cb of q) cb();
    },
  };
  doc.defaultView = win;
  return { parent, win, doc };
}

function flushMicrotasks(rounds = 8): Promise<void> {
  let p = Promise.resolve();
  for (let i = 0; i < rounds; i += 1) p = p.then(() => undefined);
  return p;
}

// ============================================================================
// Tier 2: I1 — Bounded Exhaustive BFS Model Checker for Bridge Epoch State Machine
//         + Dual Negative Self-Tests + Direct Production Entrypoint Replay
// ============================================================================

type BridgeEvent =
  | "connect"
  | "probe_reply"
  | "handshake_retry"
  | "host_ctx_delta"
  | "async_theme_suspend"
  | "async_theme_resume"
  | "onteardown_start"
  | "onteardown_resolve"
  | "close"
  | "reconnect";

interface BridgeModelState {
  tag: "idle" | "connecting" | "connected";
  closeEpoch: number;
  attemptEpoch: number;
  /** In-flight async theme/hostCtx callback tagged with its originating attemptEpoch. */
  asyncThemeEpoch: number | null;
  /** In-flight async onteardown handler tagged with its originating attemptEpoch. */
  teardownEpoch: number | null;
  /** Whether a host_ctx delta is queued behind asyncTheme. */
  queuedCtxEpoch: number | null;
}

interface BridgeModelFaults {
  brokenTeardownFence?: boolean;
  brokenHostCtxFence?: boolean;
}

interface BridgeTransitionEffect {
  next: BridgeModelState;
  leakedTeardownReply: boolean;
  leakedHostCtxDelivery: boolean;
}

function encodeBridgeState(s: BridgeModelState): string {
  return `${s.tag}|${s.closeEpoch}|${s.attemptEpoch}|${s.asyncThemeEpoch ?? "-"}|${s.teardownEpoch ?? "-"}|${s.queuedCtxEpoch ?? "-"}`;
}

function stepBridgeModel(
  s: BridgeModelState,
  ev: BridgeEvent,
  bounds: { maxCloseEpoch: number; maxAttemptEpoch: number },
  faults: BridgeModelFaults
): BridgeTransitionEffect | null {
  const next: BridgeModelState = { ...s };
  let leakedTeardownReply = false;
  let leakedHostCtxDelivery = false;

  switch (ev) {
    case "connect": {
      if (s.tag !== "idle") return null;
      next.tag = "connecting";
      return { next, leakedTeardownReply, leakedHostCtxDelivery };
    }
    case "reconnect": {
      if (s.tag !== "idle" || s.closeEpoch === 0) return null;
      next.tag = "connecting";
      return { next, leakedTeardownReply, leakedHostCtxDelivery };
    }
    case "probe_reply": {
      if (s.tag !== "connecting") return null;
      next.tag = "connected";
      return { next, leakedTeardownReply, leakedHostCtxDelivery };
    }
    case "handshake_retry": {
      if (s.tag !== "connecting" || s.attemptEpoch >= bounds.maxAttemptEpoch) return null;
      next.attemptEpoch += 1;
      // Retry resets active attempt queue; stale in-flight async tasks keep their old epoch.
      return { next, leakedTeardownReply, leakedHostCtxDelivery };
    }
    case "host_ctx_delta": {
      if (s.tag !== "connected") return null;
      if (s.asyncThemeEpoch !== null) {
        if (s.queuedCtxEpoch !== null) return null;
        next.queuedCtxEpoch = s.attemptEpoch;
      }
      return { next, leakedTeardownReply, leakedHostCtxDelivery };
    }
    case "async_theme_suspend": {
      if (s.tag !== "connected" || s.asyncThemeEpoch !== null) return null;
      next.asyncThemeEpoch = s.attemptEpoch;
      return { next, leakedTeardownReply, leakedHostCtxDelivery };
    }
    case "async_theme_resume": {
      if (s.asyncThemeEpoch === null) return null;
      const stale = s.asyncThemeEpoch !== s.attemptEpoch;
      if (stale && faults.brokenHostCtxFence) {
        leakedHostCtxDelivery = true;
      }
      next.asyncThemeEpoch = null;
      if (s.queuedCtxEpoch !== null) {
        if (s.queuedCtxEpoch !== s.attemptEpoch && faults.brokenHostCtxFence) {
          leakedHostCtxDelivery = true;
        }
        next.queuedCtxEpoch = null;
      }
      return { next, leakedTeardownReply, leakedHostCtxDelivery };
    }
    case "onteardown_start": {
      if (s.tag !== "connected" || s.teardownEpoch !== null) return null;
      next.teardownEpoch = s.attemptEpoch;
      return { next, leakedTeardownReply, leakedHostCtxDelivery };
    }
    case "onteardown_resolve": {
      if (s.teardownEpoch === null) return null;
      const stale = s.teardownEpoch !== s.attemptEpoch;
      if (stale && faults.brokenTeardownFence) {
        leakedTeardownReply = true;
      }
      next.teardownEpoch = null;
      return { next, leakedTeardownReply, leakedHostCtxDelivery };
    }
    case "close": {
      if (s.tag === "idle") return null;
      if (s.closeEpoch >= bounds.maxCloseEpoch || s.attemptEpoch >= bounds.maxAttemptEpoch) {
        return null;
      }
      next.tag = "idle";
      next.closeEpoch += 1;
      next.attemptEpoch += 1;
      // Note: already-suspended JS Promises (asyncThemeEpoch / teardownEpoch) remain
      // alive in the microtask queue carrying their captured old epoch until they resume!
      return { next, leakedTeardownReply, leakedHostCtxDelivery };
    }
  }
}

function runBridgeBfs(
  bounds: { maxCloseEpoch: number; maxAttemptEpoch: number; maxDepth: number },
  faults: BridgeModelFaults = {}
): {
  reachableStates: number;
  transitions: number;
  maxDepthReached: number;
  reconnectedGenerationsSeen: number;
  violation: { reason: string; trace: BridgeEvent[] } | null;
} {
  const events: readonly BridgeEvent[] = [
    "connect",
    "probe_reply",
    "handshake_retry",
    "host_ctx_delta",
    "async_theme_suspend",
    "async_theme_resume",
    "onteardown_start",
    "onteardown_resolve",
    "close",
    "reconnect",
  ];
  const init: BridgeModelState = {
    tag: "idle",
    closeEpoch: 0,
    attemptEpoch: 0,
    asyncThemeEpoch: null,
    teardownEpoch: null,
    queuedCtxEpoch: null,
  };
  const visited = new Set<string>([encodeBridgeState(init)]);
  const queue: Array<{ state: BridgeModelState; trace: BridgeEvent[] }> = [
    { state: init, trace: [] },
  ];
  let transitions = 0;
  let maxDepthReached = 0;
  let maxConnectedCloseEpoch = -1;

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.trace.length > maxDepthReached) maxDepthReached = cur.trace.length;
    if (cur.state.tag === "connected" && cur.state.closeEpoch > maxConnectedCloseEpoch) {
      maxConnectedCloseEpoch = cur.state.closeEpoch;
    }
    if (cur.trace.length >= bounds.maxDepth) continue;

    for (const ev of events) {
      const eff = stepBridgeModel(cur.state, ev, bounds, faults);
      if (!eff) continue;
      transitions += 1;
      const nextTrace = cur.trace.concat(ev);
      if (eff.leakedTeardownReply) {
        return {
          reachableStates: visited.size,
          transitions,
          maxDepthReached,
          reconnectedGenerationsSeen: maxConnectedCloseEpoch + 1,
          violation: { reason: "old-epoch onteardown reply leaked onto wire", trace: nextTrace },
        };
      }
      if (eff.leakedHostCtxDelivery) {
        return {
          reachableStates: visited.size,
          transitions,
          maxDepthReached,
          reconnectedGenerationsSeen: maxConnectedCloseEpoch + 1,
          violation: { reason: "old-epoch hostCtx/theme callback leaked", trace: nextTrace },
        };
      }
      const key = encodeBridgeState(eff.next);
      if (!visited.has(key)) {
        visited.add(key);
        queue.push({ state: eff.next, trace: nextTrace });
      }
    }
  }

  return {
    reachableStates: visited.size,
    transitions,
    maxDepthReached,
    reconnectedGenerationsSeen: maxConnectedCloseEpoch + 1,
    violation: null,
  };
}

describe("Batch 1 TS PBT, Bounded FSM Model Checking (I1), and Failure-Class Matrix", () => {
  it("verifies deterministic delta-debugging shrinker self-test", () => {
    let caught = false;
    try {
      runProperty<number[]>({
        name: "shrinker_self_test",
        seed: 42,
        cases: 32,
        gen: (rng) => Array.from({ length: rng.int(8, 30) }, () => rng.int(0, 100)),
        shrink: shrinkArray,
        predicate: (arr) => !arr.some((x) => x >= 70),
      });
    } catch (err) {
      caught = true;
      const text = String(err);
      const match = text.match(/shrunk=(\{.*\})$/s);
      assert.ok(match, "shrinker must emit JSON report");
      const parsed = JSON.parse(match[1]) as PropertyReport<number[]>;
      assert.ok(
        Array.isArray(parsed.shrunkCounterexample) && parsed.shrunkCounterexample.length === 1,
        `expected minimal 1-element counterexample, got ${JSON.stringify(parsed.shrunkCounterexample)}`
      );
      assert.ok(parsed.shrunkCounterexample[0] >= 70);
    }
    assert.equal(caught, true);
  });

  it("Tier 2 (I1): exhaustive bounded BFS over 2+ bridge epochs, dual negative self-tests, and production replay (FC-17, FC-18, FC-23, FC-24)", async () => {
    const bounds = { maxCloseEpoch: 2, maxAttemptEpoch: 3, maxDepth: 7 };
    const clean = runBridgeBfs(bounds);
    console.log(
      `[TS_MODEL_CHECK] ${JSON.stringify({
        invariant: "I1_BridgeEpochStateMachine",
        events: [
          "connect",
          "probe_reply",
          "handshake_retry",
          "host_ctx_delta",
          "async_theme_suspend",
          "async_theme_resume",
          "onteardown_start",
          "onteardown_resolve",
          "close",
          "reconnect",
        ],
        stateBounds: bounds,
        reachableStates: clean.reachableStates,
        transitions: clean.transitions,
        maxDepthReached: clean.maxDepthReached,
        reconnectedGenerationsSeen: clean.reconnectedGenerationsSeen,
        clockAndSchedulerAssumptions: [
          "Single-threaded JS event loop with interleaved microtasks for async onhostthemechanged & onteardown",
          "Timers modeled as non-deterministic retry/close interleavings",
          "Explicit closeEpoch & attemptEpoch monotonically increment on close() and retry",
        ],
      })}`
    );
    assert.equal(clean.violation, null);
    assert.ok(clean.reachableStates >= 80, `unexpectedly small state space: ${clean.reachableStates}`);
    assert.ok(clean.reconnectedGenerationsSeen >= 2, "must prove >= 2 live connected generations");

    // Negative self-test #1: broken onteardown epoch fence (FC-24).
    const brokenTd = runBridgeBfs(bounds, { brokenTeardownFence: true });
    assert.ok(brokenTd.violation, "BFS must catch broken onteardown epoch fence");
    assert.match(brokenTd.violation.reason, /onteardown/);
    assert.deepEqual(brokenTd.violation.trace, [
      "connect",
      "probe_reply",
      "onteardown_start",
      "close",
      "onteardown_resolve",
    ]);

    // Negative self-test #2: broken hostCtx/theme epoch fence (FC-17/FC-18).
    const brokenCtx = runBridgeBfs(bounds, { brokenHostCtxFence: true });
    assert.ok(brokenCtx.violation, "BFS must catch broken hostCtx epoch fence");
    assert.match(brokenCtx.violation.reason, /hostCtx/);

    console.log(
      `[TS_MODEL_NEGATIVE_SELF_TEST] ${JSON.stringify({
        invariant: "I1_BridgeEpochStateMachine",
        teardownCounterexample: brokenTd.violation.trace,
        hostCtxCounterexample: brokenCtx.violation.trace,
      })}`
    );

    // Production Replay #1 (FC-24): exact BFS counterexample + same-instance reconnect!
    {
      const { parent, win, doc } = createFakeHost();
      const app = App(
        { name: "replay-td", version: "1.0.0" },
        {},
        { window: win, document: doc, targetOrigin: "https://host.example" }
      );
      let resolveTd1!: (v: Record<string, unknown>) => void;
      let rejectTdErr!: (e: Error) => void;
      let tdCall = 0;
      app.onteardown = () => {
        tdCall += 1;
        if (tdCall === 1) return new Promise((r) => { resolveTd1 = r; });
        if (tdCall === 2) return new Promise((_, rej) => { rejectTdErr = rej; });
        return { clean: true, epoch: 2 };
      };

      // Epoch 0 connect
      const c1 = app.connect({ initProbeDelaysMs: [] });
      const initId1 = parent.sent[0].msg.id;
      win.emit({
        source: parent,
        origin: "https://host.example",
        data: { jsonrpc: "2.0", id: initId1, result: { protocolVersion: LATEST_PROTOCOL_VERSION } },
      });
      await c1;
      assert.equal(app.isConnected(), true);

      // Start two async teardown requests in epoch 0 (one will resolve, one will reject).
      win.emit({
        source: parent,
        origin: "https://host.example",
        data: { jsonrpc: "2.0", id: "td-old-ok", method: "ui/resource-teardown", params: {} },
      });
      win.emit({
        source: parent,
        origin: "https://host.example",
        data: { jsonrpc: "2.0", id: "td-old-err", method: "ui/resource-teardown", params: {} },
      });

      // Close & reconnect same App instance into Epoch 1.
      app.close();
      assert.equal(app.isConnected(), false);
      const sentBeforeReconnect = parent.sent.length;
      const c2 = app.connect({ initProbeDelaysMs: [] });
      const initId2 = parent.sent[sentBeforeReconnect].msg.id;
      win.emit({
        source: parent,
        origin: "https://host.example",
        data: { jsonrpc: "2.0", id: initId2, result: { protocolVersion: LATEST_PROTOCOL_VERSION } },
      });
      await c2;
      assert.equal(app.isConnected(), true);

      // Now settle BOTH stale epoch-0 teardown promises -> ZERO replies may appear on wire!
      resolveTd1({ stale: true });
      rejectTdErr(new Error("stale teardown error"));
      await flushMicrotasks();

      const staleReplies = parent.sent.filter(
        (s) => s.msg.id === "td-old-ok" || s.msg.id === "td-old-err"
      );
      assert.equal(
        staleReplies.length,
        0,
        `FC-24 violation: stale onteardown replies leaked on wire: ${JSON.stringify(staleReplies)}`
      );

      // Fresh epoch-1 teardown MUST still reply cleanly!
      win.emit({
        source: parent,
        origin: "https://host.example",
        data: { jsonrpc: "2.0", id: "td-new", method: "ui/resource-teardown", params: {} },
      });
      await flushMicrotasks();
      const freshReply = parent.sent.find((s) => s.msg.id === "td-new");
      assert.deepEqual(freshReply?.msg.result, { clean: true, epoch: 2 });
      app.close();
    }

    // Production Replay #2 (FC-17/FC-18): async theme suspend + queued delta + close + reconnect.
    {
      const { parent, win, doc } = createFakeHost();
      const app = App(
        { name: "replay-ctx", version: "1.0.0" },
        {},
        { window: win, document: doc, targetOrigin: "https://host.example" }
      );
      let resolveOldTheme!: () => void;
      let suspendedLight = false;
      const deliveredCtxs: Array<{ delta: Partial<HostContext>; merged: HostContext }> = [];
      app.onhostthemechanged = (theme) => {
        if (theme === "light" && !suspendedLight) {
          suspendedLight = true;
          return new Promise<void>((r) => {
            resolveOldTheme = r;
          });
        }
      };
      app.onhostcontextchanged = (delta, merged) => {
        deliveredCtxs.push({ delta, merged });
      };

      const c1 = app.connect({ initProbeDelaysMs: [] });
      win.emit({
        source: parent,
        origin: "https://host.example",
        data: {
          jsonrpc: "2.0",
          id: parent.sent[0].msg.id,
          result: { protocolVersion: LATEST_PROTOCOL_VERSION, hostContext: { theme: "dark" } },
        },
      });
      await c1;

      // Trigger theme change (suspends in async onhostthemechanged) + queued disjoint delta.
      win.emit({
        source: parent,
        origin: "https://host.example",
        data: {
          jsonrpc: "2.0",
          method: "ui/notifications/host-context-changed",
          params: { theme: "light" },
        },
      });
      win.emit({
        source: parent,
        origin: "https://host.example",
        data: {
          jsonrpc: "2.0",
          method: "ui/notifications/host-context-changed",
          params: { containerDimensions: { width: 512 } },
        },
      });

      // Close & immediately reconnect into Epoch 1 before old theme promise settles.
      app.close();
      const sentIdx = parent.sent.length;
      const c2 = app.connect({ initProbeDelaysMs: [] });
      win.emit({
        source: parent,
        origin: "https://host.example",
        data: {
          jsonrpc: "2.0",
          id: parent.sent[sentIdx].msg.id,
          result: { protocolVersion: LATEST_PROTOCOL_VERSION, hostContext: { theme: "dark" } },
        },
      });
      await c2;

      // Resolve old epoch-0 theme promise -> ZERO stale context deliveries!
      resolveOldTheme();
      await flushMicrotasks();
      assert.equal(deliveredCtxs.length, 0, "stale epoch-0 hostCtx callbacks leaked");

      // New epoch-1 delta delivers cleanly and synchronously (hostCtxChain not poisoned).
      win.emit({
        source: parent,
        origin: "https://host.example",
        data: {
          jsonrpc: "2.0",
          method: "ui/notifications/host-context-changed",
          params: { containerDimensions: { width: 777 } },
        },
      });
      assert.equal(deliveredCtxs.length, 1);
      assert.equal(deliveredCtxs[0].merged.containerDimensions?.width, 777);
      app.close();
    }

    // Production Replay #3 (FC-23): dropped pre-load probe + late id:1 reply + close listener cleanup.
    {
      const { parent, win, doc } = createFakeHost({ readyState: "loading" });
      const app = App(
        { name: "replay-probe", version: "1.0.0" },
        {},
        { window: win, document: doc, targetOrigin: "https://host.example" }
      );
      const conn = app.connect({ timeoutMs: 2_000, initProbeDelaysMs: [15, 45] });
      assert.equal(parent.sent.length, 1);
      const firstId = parent.sent[0].msg.id;
      assert.equal(win.listeners.get("load")?.size ?? 0, 1);

      // Fire load event & wait for second probe, then answer with LATE firstId!
      win.emitLoad();
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(parent.sent.length >= 2, "must emit recovery probe before timeoutMs");

      win.emit({
        source: parent,
        origin: "https://host.example",
        data: { jsonrpc: "2.0", id: firstId, result: { protocolVersion: LATEST_PROTOCOL_VERSION } },
      });
      await conn;
      assert.equal(app.isConnected(), true);
      assert.equal(win.listeners.get("load")?.size ?? 0, 0, "load listener must be cleaned up");

      // Duplicate reply for second probe must be ignored harmlessly.
      const secondId = parent.sent[1].msg.id;
      const beforeDup = parent.sent.length;
      win.emit({
        source: parent,
        origin: "https://host.example",
        data: { jsonrpc: "2.0", id: secondId, result: { protocolVersion: LATEST_PROTOCOL_VERSION } },
      });
      assert.equal(parent.sent.length, beforeDup);
      app.close();
    }

    // Production Replay #3b (FC-23 async-host when readyState === "complete"):
    // Without a load event, initProbeDelaysMs MUST emit recovery probes before timeoutMs.
    {
      const { parent, win, doc } = createFakeHost({ readyState: "complete" });
      const app = App(
        { name: "replay-probe-complete", version: "1.0.0" },
        {},
        { window: win, document: doc, targetOrigin: "https://host.example" }
      );
      const conn = app.connect({ timeoutMs: 2_000, initProbeDelaysMs: [15, 40] });
      assert.equal(parent.sent.length, 1);
      await new Promise((r) => setTimeout(r, 35));
      assert.ok(
        parent.sent.length >= 2,
        "FC-23: async-host probe timer must fire even when readyState === 'complete'"
      );
      const retryId = parent.sent[1].msg.id;
      win.emit({
        source: parent,
        origin: "https://host.example",
        data: { jsonrpc: "2.0", id: retryId, result: { protocolVersion: LATEST_PROTOCOL_VERSION } },
      });
      await conn;
      assert.equal(app.isConnected(), true);
      app.close();
    }
  });

  it("Tier 3 (FC-05, FC-11, FC-12, FC-13, FC-15, FC-16, FC-19): bridge color/alpha, origin/source, hostCtx merge, theme rAF, and inline auto-resize PBT", async () => {
    // 1) Color/alpha >= 0.9 guard + parseColorLum probe detach guarantee (260 samples).
    runProperty({
      name: "FC11_FC13_bridge_color_alpha_and_probe_detach",
      seed: 0x110013,
      cases: 260,
      gen: (rng) => {
        const mode = rng.int(0, 7);
        const r = rng.int(0, 255);
        const g = rng.int(0, 255);
        const b = rng.int(0, 255);
        if (mode === 0) {
          const a = rng.int(0, 89) / 100;
          return { css: `rgba(${r}, ${g}, ${b}, ${a.toFixed(2)})`, expectApplied: false, kind: "low_alpha_rgba" };
        }
        if (mode === 1) {
          const a = rng.int(90, 100) / 100;
          return { css: `rgba(${r}, ${g}, ${b}, ${a.toFixed(2)})`, expectApplied: true, kind: "opaque_rgba" };
        }
        if (mode === 2) {
          const h = (n: number) => n.toString(16).padStart(2, "0");
          const aByte = rng.int(0, 228); // < 0.895
          return { css: `#${h(r)}${h(g)}${h(b)}${h(aByte)}`, expectApplied: false, kind: "low_alpha_hex8" };
        }
        if (mode === 3) {
          const h = (n: number) => n.toString(16).padStart(2, "0");
          return { css: `#${h(r)}${h(g)}${h(b)}`, expectApplied: true, kind: "opaque_hex6" };
        }
        if (mode === 4) {
          return { css: rng.pick(["transparent", "none", "unset", "initial", "not-a-color", "url(x)"]), expectApplied: false, kind: "rejected_keyword" };
        }
        if (mode === 5) {
          return { css: `oklch(0.6 0.1 240 / 0.5)`, expectApplied: false, kind: "non_rgb_no_lum" };
        }
        if (mode === 6) {
          return { css: `rgb(${r} ${g} ${b} / ${rng.int(90, 100)}%)`, expectApplied: true, kind: "modern_rgb_pct" };
        }
        return { css: `hsl(220 80% 50% / 0.95)`, expectApplied: false, kind: "hsl_no_direct_lum" };
      },
      predicate: (sample, hit) => {
        hit(sample.kind);
        const { doc, win } = createFakeHost({ throwOnGetComputedStyle: true });
        applyHostStyleVariables({ "--color-background-primary": sample.css, "--accent": "#6895FF" }, doc.documentElement);
        assert.equal(doc.vars.has("--color-background-primary"), sample.expectApplied);
        assert.equal(doc.vars.get("--accent"), "#6895FF");

        // parseColorLum MUST always detach mounted DOM probe even when getComputedStyle throws
        // (test with removeChild omitted so probe.remove() is verified directly).
        const origRemoveChild = doc.body!.removeChild;
        delete doc.body!.removeChild;
        try {
          parseColorLum("rebeccapurple", doc, win);
        } finally {
          doc.body!.removeChild = origRemoveChild;
        }
        assert.equal(doc.appendedProbes, doc.detachedProbes);
      },
    });

    // 2) ev.source & ev.origin spoofing closure (260 samples).
    await runAsyncProperty({
      name: "FC05_FC11_bridge_source_and_origin_lock",
      seed: 0x051100,
      cases: 260,
      gen: (rng) => ({
        spoofSource: rng.bool(0.45),
        origin: rng.pick(["https://trusted.example", "https://evil.example", "null", ""]),
        jsonrpc: rng.pick(["2.0", "1.0", ""]),
      }),
      predicate: async (s, hit) => {
        const { parent, win, doc } = createFakeHost();
        const app = App(
          { name: "origin-pbt", version: "1.0.0" },
          {},
          { window: win, document: doc, targetOrigin: "*" }
        );
        let ctxHits = 0;
        app.onhostcontextchanged = () => { ctxHits += 1; };
        const conn = app.connect({ initProbeDelaysMs: [] });
        const initId = parent.sent[0].msg.id;
        // Lock origin via legitimate init reply from trusted origin.
        win.emit({
          source: parent,
          origin: "https://trusted.example",
          data: { jsonrpc: "2.0", id: initId, result: { protocolVersion: LATEST_PROTOCOL_VERSION } },
        });
        await conn;

        const fakeOtherSource = { postMessage() {} };
        win.emit({
          source: s.spoofSource ? fakeOtherSource : parent,
          origin: s.origin,
          data: {
            jsonrpc: s.jsonrpc,
            method: "ui/notifications/host-context-changed",
            params: { theme: "light" },
          },
        });
        const shouldAccept = !s.spoofSource && s.origin === "https://trusted.example" && s.jsonrpc === "2.0";
        hit(shouldAccept ? "accepted_valid" : "rejected_spoof");
        assert.equal(ctxHits, shouldAccept ? 1 : 0);
        app.close();
      },
    });

    // 3) HostContext delta merge snapshots (FC-15 A5/A7), theme:"system" fallback (FC-16),
    //    3-mode ThemePreference (FC-13), and deferred rAF light switch with stale guard (FC-12).
    await runAsyncProperty({
      name: "FC12_FC13_FC15_FC16_bridge_context_merge_and_theme_raf",
      seed: 0x12131516,
      cases: 256,
      gen: (rng) => ({
        pref: rng.pick<ThemePreference>(["system", "light", "dark"]),
        initScheme: rng.pick<DocumentTheme>(["dark", "light"]),
        flipBackToDark: rng.bool(0.5),
        hasBootFrame: rng.bool(0.6),
        width1: rng.int(300, 900),
        width2: rng.int(300, 900),
        accent1: rng.pick(["#6895FF", "#2952CC"]),
        accent2: rng.pick(["#34D399", "#059669"]),
      }),
      predicate: async (c, hit) => {
        const { parent, win, doc } = createFakeHost({
          initialTheme: "dark",
          hasBootFrame: c.hasBootFrame,
        });
        const app = App(
          { name: "ctx-pbt", version: "1.0.0" },
          {},
          { window: win, document: doc, targetOrigin: "https://host.example", themePreference: c.pref }
        );
        const snapshots: HostContext[] = [];
        app.onhostcontextchanged = (_delta, merged) => {
          snapshots.push(merged);
        };

        const conn = app.connect({ initProbeDelaysMs: [] });
        win.emit({
          source: parent,
          origin: "https://host.example",
          data: {
            jsonrpc: "2.0",
            id: parent.sent[0].msg.id,
            result: {
              protocolVersion: LATEST_PROTOCOL_VERSION,
              hostContext: {
                colorScheme: c.initScheme,
                styles: { variables: { "--a": c.accent1 } },
              },
            },
          },
        });
        await conn;

        // Delta 1: unrelated width + extra style var (must preserve colorScheme & --a).
        win.emit({
          source: parent,
          origin: "https://host.example",
          data: {
            jsonrpc: "2.0",
            method: "ui/notifications/host-context-changed",
            params: {
              containerDimensions: { width: c.width1 },
              styles: { variables: { "--b": c.accent2 } },
            },
          },
        });
        // Delta 2: explicit opposite theme, followed by theme="system" which MUST resolve
        // back to merged colorScheme rather than sticking on stale resolvedHostTheme (FC-16).
        const oppositeTheme: DocumentTheme = c.initScheme === "dark" ? "light" : "dark";
        win.emit({
          source: parent,
          origin: "https://host.example",
          data: {
            jsonrpc: "2.0",
            method: "ui/notifications/host-context-changed",
            params: { theme: oppositeTheme },
          },
        });
        assert.equal(app.getResolvedHostTheme(), oppositeTheme);
        win.emit({
          source: parent,
          origin: "https://host.example",
          data: {
            jsonrpc: "2.0",
            method: "ui/notifications/host-context-changed",
            params: { theme: "system", containerDimensions: { width: c.width2 } },
          },
        });

        assert.equal(snapshots.length, 3);
        // Snapshot 0 must NOT be mutated by later deltas (A7).
        assert.equal(snapshots[0].containerDimensions?.width, c.width1);
        assert.equal(snapshots[0].colorScheme, c.initScheme);
        assert.equal(snapshots[0].styles?.variables?.["--a"], c.accent1);
        assert.equal(snapshots[0].styles?.variables?.["--b"], c.accent2);
        assert.equal(snapshots[2].containerDimensions?.width, c.width2);
        assert.equal(app.getResolvedHostTheme(), c.initScheme);

        // FC-12 deferred rAF light switch + stale rAF cancellation.
        applyDocumentTheme("dark", doc, win);
        applyDocumentTheme("light", doc, win);
        if (c.hasBootFrame) {
          hit("boot_frame_deferred_raf");
          assert.equal(doc.attrs.get("data-theme"), "dark", "light must defer while .boot-frame exists");
          if (c.flipBackToDark) {
            applyDocumentTheme("dark", doc, win);
            win.flushRaf();
            assert.equal(doc.attrs.get("data-theme"), "dark", "stale light rAF must not override dark");
            hit("stale_raf_dropped");
          } else {
            win.flushRaf();
            assert.equal(doc.attrs.get("data-theme"), "light");
            hit("deferred_light_committed");
          }
        } else {
          hit("no_boot_frame_immediate");
          assert.equal(doc.attrs.get("data-theme"), "light");
        }
        app.close();
      },
    });

    // 4) Inline auto-resize min-height zeroing & restore even on exception; side-pane silence (FC-19).
    await runAsyncProperty({
      name: "FC19_bridge_inline_autoresize_restore_and_side_pane_silence",
      seed: 0x191919,
      cases: 128,
      gen: (rng) => ({
        isInline: rng.bool(0.65),
        throwOnRect: rng.bool(0.35),
        initRootMinH: rng.pick(["100%", "50vh", ""]),
        initBodyMinH: rng.pick(["100%", "200px", ""]),
        rectHeight: rng.int(60, 420),
      }),
      predicate: async (c, hit) => {
        const { parent, win, doc } = createFakeHost();
        doc.rootStyle.minHeight = c.initRootMinH;
        doc.bodyStyle.minHeight = c.initBodyMinH;
        doc.rectHeight = c.rectHeight;
        doc.throwOnRect = c.throwOnRect;

        class FakeRO {
          cb: () => void;
          constructor(cb: () => void) { this.cb = cb; }
          observe() {}
          disconnect() {}
        }

        const app = App(
          { name: "resize-pbt", version: "1.0.0" },
          {},
          {
            window: win,
            document: doc,
            targetOrigin: "https://host.example",
            autoResize: true,
            ResizeObserver: FakeRO,
          }
        );
        const conn = app.connect({ initProbeDelaysMs: [] });
        win.emit({
          source: parent,
          origin: "https://host.example",
          data: {
            jsonrpc: "2.0",
            id: parent.sent[0].msg.id,
            result: {
              protocolVersion: LATEST_PROTOCOL_VERSION,
              hostContext: {
                containerDimensions: c.isInline ? { maxHeight: 500 } : { maxHeight: null },
              },
            },
          },
        });
        await conn;
        try {
          win.flushRaf();
        } catch {
          // Expected when doc.throwOnRect is true.
        }
        // Inline styles MUST be restored in finally even if getBoundingClientRect throws!
        assert.equal(doc.rootStyle.minHeight, c.initRootMinH);
        assert.equal(doc.bodyStyle.minHeight, c.initBodyMinH);
        const sizeMsgs = parent.sent.filter(
          (s) => s.msg.method === "ui/notifications/size-changed"
        );
        if (!c.isInline) {
          hit("side_pane_zero_size_changed");
          assert.equal(sizeMsgs.length, 0);
        } else if (c.throwOnRect) {
          hit("inline_throw_styles_restored");
          assert.equal(sizeMsgs.length, 0);
        } else {
          hit("inline_emitted_size_changed");
          assert.equal(sizeMsgs.length, 1);
          assert.equal((sizeMsgs[0].msg.params as { height: number }).height, c.rectHeight);
        }
        app.close();
      },
    });
  });

  it("Tier 3 (FC-06, FC-12, FC-14, FC-21): guard.ts HTML/CSS/Module/LightSSR, checkRpcSerialization, and i18n PBT", () => {
    // 1) HTML/CSS/CSP/XSS/BootFrame/LightSSR/Module syntax PBT (128 samples).
    const makeCanonicalHtml = (opts: {
      theme: DocumentTheme;
      commentDecoy?: string;
      extraHead?: string;
      extraStyle?: string;
      bootTag?: string;
      scriptType?: string;
      scriptBody?: string;
      stripCsp?: boolean;
      stripInlineLock?: boolean;
    }): string => {
      const bg = opts.theme === "light" ? "#F8FAFD" : "#0B0D12";
      const htmlStyle = opts.stripInlineLock
        ? ""
        : ` style="background:${bg};color-scheme:${opts.theme}"`;
      const bodyStyle = opts.stripInlineLock ? "" : ` style="background:${bg}"`;
      const csp = opts.stripCsp
        ? ""
        : `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">`;
      const scriptAttr = opts.scriptType ? ` type="${opts.scriptType}"` : "";
      return [
        `<!doctype html><html lang="en" data-theme="${opts.theme}"${htmlStyle}><head>`,
        `<meta charset="utf-8"><meta name="color-scheme" content="${opts.theme}">`,
        csp,
        opts.extraHead ?? "",
        `<style>${TOKENS_CSS}</style>`,
        `<style>html,body{background:${bg}} ${opts.extraStyle ?? ""}</style>`,
        `</head><body${bodyStyle}>`,
        opts.commentDecoy ? `<!-- ${opts.commentDecoy} -->` : "",
        `<div id="app">${opts.bootTag ?? '<div class="boot-frame">Loading</div>'}</div>`,
        `<script${scriptAttr}>${opts.scriptBody ?? "const ready = 1;"}</script>`,
        `</body></html>`,
      ].join("\n");
    };

    runProperty({
      name: "FC06_FC12_FC14_guard_html_invariants",
      seed: 0x061214,
      cases: 128,
      gen: (rng) => ({
        theme: rng.pick<DocumentTheme>(["dark", "light"]),
        violation: rng.pick([
          "clean",
          "clean_with_comment_decoy",
          "clean_with_css_comment",
          "webkit_keyframes_opacity_zero",
          "missing_csp",
          "commented_out_csp_rejected",
          "missing_light_ssr_lock",
          "external_url_secret",
          "dom_xss_sink",
          "boot_frame_prefix_fake",
          "root_bg_var_override",
          "classic_syntax_err",
          "module_syntax_err",
        ] as const),
      }),
      predicate: (c, hit) => {
        hit(c.violation);
        let html = makeCanonicalHtml({ theme: c.theme });
        let expectOk = true;
        let expectPattern: RegExp | null = null;

        switch (c.violation) {
          case "clean":
            break;
          case "clean_with_comment_decoy":
            html = makeCanonicalHtml({
              theme: c.theme,
              commentDecoy: '<style>body{background:var(--color-background-primary)}</style><script>broken(</script>',
            });
            break;
          case "clean_with_css_comment":
            html = makeCanonicalHtml({
              theme: c.theme,
              extraStyle: "/* @keyframes fake { 0% { opacity: 0 } } */ .ok { opacity: 1; }",
            });
            break;
          case "webkit_keyframes_opacity_zero":
            html = makeCanonicalHtml({
              theme: c.theme,
              extraStyle: "@-webkit-keyframes pulse { 0% { opacity: 0 } 100% { opacity: 1 } }",
            });
            expectOk = false;
            expectPattern = /opacity:0|keyframes/i;
            break;
          case "missing_csp":
            html = makeCanonicalHtml({ theme: c.theme, stripCsp: true });
            expectOk = false;
            expectPattern = /CSP/i;
            break;
          case "commented_out_csp_rejected":
            html = makeCanonicalHtml({
              theme: c.theme,
              stripCsp: true,
              extraHead: `<!-- <meta http-equiv="Content-Security-Policy" content="default-src 'none'"> -->`,
            });
            expectOk = false;
            expectPattern = /CSP/i;
            break;
          case "missing_light_ssr_lock":
            html = makeCanonicalHtml({ theme: "light", stripInlineLock: true });
            expectOk = false;
            expectPattern = /light SSR inline lock/i;
            break;
          case "external_url_secret":
            html = makeCanonicalHtml({
              theme: c.theme,
              extraHead: '<link rel="stylesheet" href="https://cdn.evil.test/s.css?token=SECRET_XYZ_999">',
            });
            expectOk = false;
            expectPattern = /external/i;
            break;
          case "dom_xss_sink":
            html = makeCanonicalHtml({
              theme: c.theme,
              scriptBody: "document.body.innerHTML = userInput;",
            });
            expectOk = false;
            expectPattern = /innerHTML|sink/i;
            break;
          case "boot_frame_prefix_fake":
            html = makeCanonicalHtml({
              theme: c.theme,
              bootTag: '<div class="boot-frame-fake">Loading</div>',
            });
            expectOk = false;
            expectPattern = /boot-frame/i;
            break;
          case "root_bg_var_override":
            html = makeCanonicalHtml({
              theme: c.theme,
              extraStyle: "body { background: var(--color-background-primary); }",
            });
            expectOk = false;
            expectPattern = /--color-background-primary/i;
            break;
          case "classic_syntax_err":
            html = makeCanonicalHtml({ theme: c.theme, scriptBody: "function broken( { return 1; }" });
            expectOk = false;
            expectPattern = /syntax/i;
            break;
          case "module_syntax_err":
            html = makeCanonicalHtml({
              theme: c.theme,
              scriptType: "module",
              scriptBody: "export const x = ;",
            });
            expectOk = false;
            expectPattern = /syntax/i;
            break;
        }

        const res = checkPanelInvariants(html, {});
        assert.equal(res.ok, expectOk, `violation=${c.violation} errors=${JSON.stringify(res.errors)}`);
        if (!expectOk && expectPattern) {
          const joined = res.errors.join("\n");
          assert.match(joined, expectPattern);
          if (c.violation === "external_url_secret") {
            assert.ok(!joined.includes("SECRET_XYZ_999"), "secret query param must be redacted");
          }
        }
      },
    });

    // 2) checkRpcSerialization PBT (200 samples covering FC-21 lexical masking, aliases, shadowing, CR, <!--).
    runProperty({
      name: "FC21_guard_check_rpc_serialization",
      seed: 0x212121,
      cases: 200,
      gen: (rng) => ({
        combinator: rng.pick(["Promise.all", "Promise.allSettled"] as const),
        eol: rng.pick(["\n", "\r\n", "\r"] as const),
        caseKind: rng.pick([
          "direct_parallel_burst",
          "aliased_parallel_burst",
          "shadowed_alias_clean",
          "inline_await_clean",
          "comment_string_decoy_clean",
          "html_comment_before_burst",
          "nested_combinator_burst",
        ] as const),
      }),
      predicate: (c, hit) => {
        hit(c.caseKind);
        let lines: string[] = [];
        let expectOk = true;
        switch (c.caseKind) {
          case "direct_parallel_burst":
            lines = [
              "async function f() {",
              `  await ${c.combinator}([callTool("a"), callTool("b")]);`,
              "}",
            ];
            expectOk = false;
            break;
          case "aliased_parallel_burst":
            lines = [
              "async function f() {",
              '  const p1 = callTool("a");',
              '  const p2 = callTool("b");',
              `  await ${c.combinator}([p1, p2]);`,
              "}",
            ];
            expectOk = false;
            break;
          case "shadowed_alias_clean":
            lines = [
              "async function f() {",
              '  const p1 = callTool("a");',
              "  await p1;",
              "  {",
              "    const p1 = Promise.resolve(1);",
              "    const p2 = Promise.resolve(2);",
              `    await ${c.combinator}([p1, p2]);`,
              "  }",
              "}",
            ];
            expectOk = true;
            break;
          case "inline_await_clean":
            lines = [
              "async function f() {",
              '  const a = await callTool("a");',
              '  const b = await callTool("b");',
              `  await ${c.combinator}([Promise.resolve(a), Promise.resolve(b)]);`,
              "}",
            ];
            expectOk = true;
            break;
          case "comment_string_decoy_clean":
            lines = [
              `// ${c.combinator}([callTool("a"), callTool("b")])`,
              `const s = '${c.combinator}([callTool("a"), callTool("b")])';`,
              `const t = \`${c.combinator}([callTool("a"), callTool("b")])\`;`,
              "const re = /Promise\\.all\\(\\[callTool\\(/;",
            ];
            expectOk = true;
            break;
          case "html_comment_before_burst":
            lines = [
              'const marker = "<!--";',
              "async function f() {",
              `  await ${c.combinator}([callTool("a"), callTool("b")]);`,
              "}",
            ];
            expectOk = false;
            break;
          case "nested_combinator_burst":
            lines = [
              "async function f() {",
              `  await Promise.all([Promise.resolve(1), ${c.combinator}([callTool("a"), callTool("b")])]);`,
              "}",
            ];
            expectOk = false;
            break;
        }
        const src = lines.join(c.eol);
        const res = checkRpcSerialization(src, { fileName: "pbt.ts" });
        assert.equal(res.ok, expectOk, `case=${c.caseKind} violations=${JSON.stringify(res.violations)}`);
      },
    });

    // 3) i18n parity & EN no-CJK PBT (128 samples).
    runProperty({
      name: "FC06_guard_i18n_parity_and_en_no_cjk",
      seed: 0x181818,
      cases: 128,
      gen: (rng) => ({
        defect: rng.pick(["clean", "missing_zh_key", "placeholder_mismatch", "stray_cjk_en"] as const),
        keyCount: rng.int(4, 24),
      }),
      predicate: (c, hit) => {
        hit(c.defect);
        const en: Record<string, string> = {};
        const zh: Record<string, string> = {};
        for (let i = 0; i < c.keyCount; i += 1) {
          en[`k_${i}`] = `Item {count} ready (${i})`;
          zh[`k_${i}`] = `项目 {count} 就绪 (${i})`;
        }
        if (c.defect === "missing_zh_key") delete zh.k_0;
        if (c.defect === "placeholder_mismatch") zh.k_0 = "项目 {other} 就绪";
        if (c.defect === "stray_cjk_en") en.k_0 = "Item {count} 中文";

        const parity = checkI18nParity(en, zh);
        const noCjk = checkEnNoCjk(en);
        if (c.defect === "clean") {
          assert.equal(parity.ok, true);
          assert.equal(noCjk.ok, true);
        } else if (c.defect === "stray_cjk_en") {
          assert.equal(parity.ok, true);
          assert.equal(noCjk.ok, false);
        } else {
          assert.equal(parity.ok, false);
        }
      },
    });
  });

  it("Tier 3 (FC-01, FC-07, FC-20, FC-22): sync-kit.sh traversal/symlink/case/drift & check_sanitized.sh PBT", () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "agy-kit-pbt-sh-"));
    try {
      // 1) Malicious paths via .agy-kit-sync.json & --map MUST be rejected by sync-kit.sh (FC-01).
      const badPaths = [
        "../outside.ts",
        "/tmp/abs-target.ts",
        ".git/hooks/pre-commit",
        "panel/../../escape.ts",
        "panel/./dot-seg.ts",
        "panel//empty-seg.ts",
        ".agy-kit-sync.json",
      ];
      for (const badPath of badPaths) {
        const repoDir = path.join(tmpBase, `bad-${badPaths.indexOf(badPath)}`);
        fs.mkdirSync(repoDir, { recursive: true });
        fs.writeFileSync(
          path.join(repoDir, ".agy-kit-sync.json"),
          JSON.stringify({
            schemaVersion: 1,
            kit: "agy-mcp-kit",
            kitVersion: "0.5.1",
            files: { [badPath]: { source: "panel/bridge.ts" } },
          })
        );
        const resMeta = spawnSync("bash", [SYNC_SCRIPT, repoDir], { encoding: "utf8" });
        assert.notEqual(resMeta.status, 0, `sync-kit.sh must reject unsafe manifest path: ${badPath}`);

        const mapDir = path.join(tmpBase, `bad-map-${badPaths.indexOf(badPath)}`);
        fs.mkdirSync(mapDir, { recursive: true });
        const resMap = spawnSync(
          "bash",
          [SYNC_SCRIPT, "--map", `panel/bridge.ts=${badPath}`, mapDir],
          { encoding: "utf8" }
        );
        assert.notEqual(resMap.status, 0, `sync-kit.sh must reject unsafe --map path: ${badPath}`);
      }

      // 1b) APFS case-colliding destinations MUST be rejected (FC-01).
      const caseDir = path.join(tmpBase, "case-collide");
      fs.mkdirSync(caseDir, { recursive: true });
      const caseRes = spawnSync(
        "bash",
        [
          SYNC_SCRIPT,
          "--files",
          "panel/bridge.ts,panel/guard.ts",
          "--map",
          "panel/bridge.ts=panel/kit/file.ts",
          "--map",
          "panel/guard.ts=panel/kit/File.ts",
          caseDir,
        ],
        { encoding: "utf8" }
      );
      assert.notEqual(caseRes.status, 0, "sync-kit.sh must reject case-colliding destinations");

      // 2) Symlink destination MUST be rejected (FC-01).
      const symRepo = path.join(tmpBase, "sym-repo");
      fs.mkdirSync(path.join(symRepo, "panel/kit"), { recursive: true });
      const outside = path.join(tmpBase, "outside-secret.txt");
      fs.writeFileSync(outside, "do-not-overwrite");
      fs.symlinkSync(outside, path.join(symRepo, "panel/kit/bridge.ts"));
      const symRes = spawnSync("bash", [SYNC_SCRIPT, "--panel", symRepo], { encoding: "utf8" });
      assert.notEqual(symRes.status, 0, "sync-kit.sh must reject symlink destination");
      assert.equal(fs.readFileSync(outside, "utf8"), "do-not-overwrite");

      // 3) Plain copy without sha256 + strip legacy sha256 (FC-20) + same-len byte drift detection (FC-22).
      const okRepo = path.join(tmpBase, "ok-repo");
      fs.mkdirSync(okRepo, { recursive: true });
      fs.writeFileSync(
        path.join(okRepo, ".agy-kit-sync.json"),
        JSON.stringify({
          schemaVersion: 1,
          kit: "agy-mcp-kit",
          kitVersion: "0.4.0",
          sha256: "legacy-digest-should-be-stripped",
          files: { "panel/kit/tokens.css": { source: "panel/tokens.css", sha256: "deadbeef" } },
        })
      );
      execFileSync("bash", [SYNC_SCRIPT, "--panel", okRepo], { encoding: "utf8" });
      const manifestRaw = fs.readFileSync(path.join(okRepo, ".agy-kit-sync.json"), "utf8");
      assert.ok(!manifestRaw.includes("sha256"), "FC-20: sync-kit must strip/omit sha256 fields");

      // Clean --check passes.
      const chkOk = spawnSync("bash", [SYNC_SCRIPT, "--check", okRepo], { encoding: "utf8" });
      assert.equal(chkOk.status, 0, `clean --check failed: ${chkOk.stderr}`);

      // Same-length 1-byte mutation MUST be caught by --check (FC-22) without mutating file!
      const destTokens = path.join(okRepo, "panel/kit/tokens.css");
      const origTokens = fs.readFileSync(destTokens, "utf8");
      const mutated = origTokens.replace("Lucid", "Xucid");
      assert.equal(mutated.length, origTokens.length);
      fs.writeFileSync(destTokens, mutated);
      const chkDrift = spawnSync("bash", [SYNC_SCRIPT, "--check", okRepo], { encoding: "utf8" });
      assert.notEqual(chkDrift.status, 0, "FC-22: --check must catch same-length byte drift");
      assert.equal(fs.readFileSync(destTokens, "utf8"), mutated, "--check must be non-mutating");

      // 4) check_sanitized.sh scans staged index + handles colon filenames + redacts secrets (FC-07).
      const sanRepo = path.join(tmpBase, "san-repo");
      fs.mkdirSync(path.join(sanRepo, ".github"), { recursive: true });
      fs.copyFileSync(
        path.join(REPO_ROOT, ".github/sanitize-patterns.txt"),
        path.join(sanRepo, ".github/sanitize-patterns.txt")
      );
      execFileSync("git", ["init", "-q"], { cwd: sanRepo });
      const colonFile = path.join(sanRepo, "file:with:colon.txt");
      const fakeTok = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
      fs.writeFileSync(colonFile, `token=${fakeTok}\n`);
      execFileSync("git", ["add", "file:with:colon.txt", ".github/sanitize-patterns.txt"], {
        cwd: sanRepo,
      });
      // Overwrite worktree with clean text so ONLY staged index contains the secret!
      fs.writeFileSync(colonFile, "clean worktree\n");
      const sanRes = spawnSync("bash", [SANITIZE_SCRIPT], { cwd: sanRepo, encoding: "utf8" });
      assert.equal(sanRes.status, 1, `FC-07: check_sanitized.sh must exit 1 on staged secret, got ${sanRes.status}: ${sanRes.stderr}`);
      const sanOut = `${sanRes.stdout}\n${sanRes.stderr}`;
      assert.ok(sanOut.includes("file:with:colon.txt:1"), `FC-07: expected colon filename:line in output: ${sanOut}`);
      assert.ok(!sanOut.includes(fakeTok), "FC-07: check_sanitized.sh must redact raw secret");
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("Audit edge-case regressions: bare '<', unclosed rawtext, nested/@layer CSS, long URLs, re-entrant hostCtx FIFO, and sync close/connect inside postMessage", async () => {
    const baseDark = (bodyExtra: string, headExtra = "", styleExtra = "", scriptBody = "const ok = 1;"): string =>
      [
        '<!doctype html><html lang="en" data-theme="dark" style="background:#0B0D12;color-scheme:dark"><head>',
        '<meta charset="utf-8"><meta name="color-scheme" content="dark">',
        headExtra === "__NO_CSP__"
          ? ""
          : `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">${headExtra}`,
        `<style>${TOKENS_CSS}</style>`,
        `<style>html,body{background:#0B0D12} ${styleExtra}</style>`,
        '</head><body style="background:#0B0D12">',
        bodyExtra,
        `<script>${scriptBody}</script>`,
        "</body></html>",
      ].join("\n");

    // P1-1a: bare '<' inside .boot-frame text MUST NOT break #app depth tracking.
    const bareLtValid = checkPanelInvariants(
      baseDark('<div id="app"><div class="boot-frame">RTT < 5ms</div></div>')
    );
    assert.equal(bareLtValid.ok, true, `bare '<' false positive: ${JSON.stringify(bareLtValid.errors)}`);

    // P1-1b: bare '<' before second <script> MUST NOT hide multi-script / src / syntax error.
    const bareLtBypass = checkPanelInvariants(
      baseDark('<div id="app"><div class="boot-frame">Loading</div></div> 1 < 2 <script src="evil.js">SYNTAX_ERR(((</script>')
    );
    assert.equal(bareLtBypass.ok, false);
    assert.match(bareLtBypass.errors.join("\n"), /expected exactly 1 inline <script>/i);

    // P1-1c: bare '<' before </head> MUST NOT let <body> CSP pass as <head> CSP.
    const bareLtHead = checkPanelInvariants(
      [
        '<!doctype html><html lang="en" data-theme="dark" style="background:#0B0D12;color-scheme:dark"><head>',
        '<meta charset="utf-8"><meta name="color-scheme" content="dark">',
        `<style>${TOKENS_CSS}</style> < </head><body style="background:#0B0D12">`,
        `<meta http-equiv="Content-Security-Policy" content="default-src 'none'">`,
        '<div id="app"><div class="boot-frame">Loading</div></div><script>const ok = 1;</script></body></html>',
      ].join("\n")
    );
    assert.equal(bareLtHead.ok, false);
    assert.match(bareLtHead.errors.join("\n"), /missing <head> CSP/i);

    // P1-1d: unclosed <style> and unclosed <script> at EOF MUST be captured & rejected.
    const unclosedStyle = checkPanelInvariants(
      baseDark('<div id="app"><div class="boot-frame">Loading</div></div>') +
        "\n<style>body{background:var(--color-background-primary)}"
    );
    assert.equal(unclosedStyle.ok, false);
    assert.match(unclosedStyle.errors.join("\n"), /unclosed <style>/i);
    assert.match(unclosedStyle.errors.join("\n"), /--color-background-primary/i);

    const unclosedScript = checkPanelInvariants(
      [
        '<!doctype html><html lang="en" data-theme="dark" style="background:#0B0D12;color-scheme:dark"><head>',
        '<meta charset="utf-8"><meta name="color-scheme" content="dark">',
        `<meta http-equiv="Content-Security-Policy" content="default-src 'none'">`,
        `<style>${TOKENS_CSS}</style></head><body style="background:#0B0D12">`,
        '<div id="app"><div class="boot-frame">Loading</div></div><script>function broken( {',
      ].join("\n")
    );
    assert.equal(unclosedScript.ok, false);
    assert.match(unclosedScript.errors.join("\n"), /unclosed <script>/i);
    assert.match(unclosedScript.errors.join("\n"), /syntax/i);

    // P1-2a/b/c: ';'-terminated at-rules and nested @media/@supports @keyframes opacity:0.
    const layerKf = checkPanelInvariants(
      baseDark(
        '<div id="app"><div class="boot-frame">Loading</div></div>',
        "",
        "@layer anim; @keyframes fadeIn { 0% { opacity: 0; } 100% { opacity: 1; } }"
      )
    );
    assert.equal(layerKf.ok, false);
    assert.match(layerKf.errors.join("\n"), /opacity:0/i);

    const layerRoot = checkPanelInvariants(
      [
        '<!doctype html><html lang="en" data-theme="dark" style="background:#0B0D12;color-scheme:dark"><head>',
        '<meta charset="utf-8"><meta name="color-scheme" content="dark">',
        `<meta http-equiv="Content-Security-Policy" content="default-src 'none'">`,
        `<style>@layer tokens; ${TOKENS_CSS}</style></head><body style="background:#0B0D12">`,
        '<div id="app"><div class="boot-frame">Loading</div></div><script>const ok = 1;</script></body></html>',
      ].join("\n")
    );
    assert.equal(layerRoot.ok, true, `@layer tokens; :root false positive: ${JSON.stringify(layerRoot.errors)}`);

    const mediaKf = checkPanelInvariants(
      baseDark(
        '<div id="app"><div class="boot-frame">Loading</div></div>',
        "",
        "@media (min-width: 1px) { @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } } }"
      )
    );
    assert.equal(mediaKf.ok, false);
    assert.match(mediaKf.errors.join("\n"), /opacity:0/i);

    // P2-1: long (>260 char) protocol-relative URL string in <script>.
    const longProtoRel = checkPanelInvariants(
      baseDark(
        '<div id="app"><div class="boot-frame">Loading</div></div>',
        "",
        "",
        `const u = "//cdn.example.com/${"a".repeat(300)}";`
      )
    );
    assert.equal(longProtoRel.ok, false);
    assert.match(longProtoRel.errors.join("\n"), /protocol-relative/i);

    // P1-3a: re-entrant host-context-changed inside async onhostthemechanged MUST preserve FIFO & chain.
    {
      const { parent, win, doc } = createFakeHost();
      const app = App(
        { name: "reentrant-fifo", version: "1.0.0" },
        {},
        { window: win, document: doc, targetOrigin: "https://host.example" }
      );
      const trace: string[] = [];
      let releaseTheme!: () => void;
      app.onhostthemechanged = (theme) => {
        if (theme !== "light") return;
        trace.push("theme:light:start");
        // Re-entrantly dispatch Event 2 synchronously while Event 1 is in its sync prefix!
        win.emit({
          source: parent,
          origin: "https://host.example",
          data: {
            jsonrpc: "2.0",
            method: "ui/notifications/host-context-changed",
            params: { a: 2 },
          },
        });
        return new Promise<void>((r) => {
          releaseTheme = () => {
            trace.push("theme:light:end");
            r();
          };
        });
      };
      app.onhostcontextchanged = (delta, merged) => {
        trace.push(`ctx:a=${String((delta as { a?: number }).a)}:merged=${String((merged as { a?: number }).a)}`);
      };

      const conn = app.connect({ initProbeDelaysMs: [] });
      win.emit({
        source: parent,
        origin: "https://host.example",
        data: {
          jsonrpc: "2.0",
          id: parent.sent[0].msg.id,
          result: { protocolVersion: LATEST_PROTOCOL_VERSION, hostContext: { theme: "dark" } },
        },
      });
      await conn;

      win.emit({
        source: parent,
        origin: "https://host.example",
        data: {
          jsonrpc: "2.0",
          method: "ui/notifications/host-context-changed",
          params: { theme: "light", a: 1 },
        },
      });
      // Before releaseTheme resolves, neither Event 1 nor re-entrant Event 2 may deliver onhostcontextchanged!
      await flushMicrotasks();
      assert.deepEqual(trace, ["theme:light:start"]);

      // Also queue Event 3 while Event 1 is still pending to verify chain continuity.
      win.emit({
        source: parent,
        origin: "https://host.example",
        data: {
          jsonrpc: "2.0",
          method: "ui/notifications/host-context-changed",
          params: { a: 3 },
        },
      });

      releaseTheme();
      await flushMicrotasks(12);
      assert.deepEqual(trace, [
        "theme:light:start",
        "theme:light:end",
        "ctx:a=1:merged=1",
        "ctx:a=3:merged=3",
      ]);
      app.close();
    }

    // P1-3b: synchronous close() & re-entrant connect() inside target.postMessage MUST NOT roll back closeEpoch.
    {
      const { win, doc } = createFakeHost();
      let postCount = 0;
      let app!: ReturnType<typeof App>;
      const closingTarget = {
        postMessage(_msg: unknown, _origin: string) {
          postCount += 1;
          app.close();
        },
      };
      app = App(
        { name: "sync-close-post", version: "1.0.0" },
        {},
        { window: win, document: doc, target: closingTarget, targetOrigin: "https://host.example" }
      );
      await assert.rejects(
        () => app.connect({ retries: 2, retryDelayMs: 5, initProbeDelaysMs: [] }),
        /Closed/
      );
      assert.equal(postCount, 1, "sync close() inside postMessage must not retry");
      assert.equal(app.isConnected(), false);

      // Re-entrant connect() inside postMessage MUST coalesce to the same promise.
      let reentrantPromise: Promise<void> | null = null;
      let outerPromise: Promise<void> | null = null;
      let entered = false;
      const coalesceTarget = {
        postMessage(msg: unknown, _origin: string) {
          if (!entered) {
            entered = true;
            reentrantPromise = app2.connect({ initProbeDelaysMs: [] });
          }
          const id = (msg as { id?: number }).id;
          if (id !== undefined) {
            queueMicrotask(() => {
              win.emit({
                source: coalesceTarget,
                origin: "https://host.example",
                data: { jsonrpc: "2.0", id, result: { protocolVersion: LATEST_PROTOCOL_VERSION } },
              });
            });
          }
        },
      };
      const app2 = App(
        { name: "reentrant-connect", version: "1.0.0" },
        {},
        { window: win, document: doc, target: coalesceTarget, targetOrigin: "https://host.example" }
      );
      outerPromise = app2.connect({ initProbeDelaysMs: [] });
      assert.strictEqual(reentrantPromise, outerPromise, "re-entrant connect() inside postMessage must coalesce");
      await outerPromise;
      assert.equal(app2.isConnected(), true);
      app2.close();
    }

    // Review regressions: omitted </head> before <body> CSP, multiline RPC alias,
    // single-RPC nested combinator propagation, and initialized postMessage retry coalescing.
    {
      const noCloseHead = checkPanelInvariants(
        [
          '<!doctype html><html lang="en" data-theme="dark" style="background:#0B0D12;color-scheme:dark"><head>',
          '<meta charset="utf-8"><meta name="color-scheme" content="dark">',
          `<style>${TOKENS_CSS}</style><body style="background:#0B0D12">`,
          `<meta http-equiv="Content-Security-Policy" content="default-src 'none'">`,
          '<div id="app"><div class="boot-frame">Loading</div></div><script>const ok = 1;</script></body></html>',
        ].join("\n")
      );
      assert.equal(noCloseHead.ok, false);
      assert.match(noCloseHead.errors.join("\n"), /missing <head> CSP/i);

      const multiLineAlias = checkRpcSerialization(
        `async function f() {\n  const pending =\n    app.callTool("a");\n  await Promise.all([pending, app.callTool("b")]);\n}`
      );
      assert.equal(multiLineAlias.ok, false);

      const nestedSingleRpc = checkRpcSerialization(
        `async function f() {\n  await Promise.all([Promise.all([app.callTool("a")]), app.callTool("b")]);\n}`
      );
      assert.equal(nestedSingleRpc.ok, false);

      // Retry coalescing when ui/notifications/initialized throws on attempt 0.
      const { win, doc } = createFakeHost();
      let initNotifAttempts = 0;
      const flakyTarget = {
        postMessage(msg: unknown, _origin: string) {
          const m = msg as { id?: number; method?: string };
          if (m.method === "ui/initialize" && m.id !== undefined) {
            queueMicrotask(() => {
              win.emit({
                source: flakyTarget,
                origin: "https://host.example",
                data: { jsonrpc: "2.0", id: m.id, result: { protocolVersion: LATEST_PROTOCOL_VERSION } },
              });
            });
          } else if (m.method === "ui/notifications/initialized") {
            initNotifAttempts += 1;
            if (initNotifAttempts === 1) throw new Error("transient initialized failure");
          }
        },
      };
      const flakyApp = App(
        { name: "retry-init-notif", version: "1.0.0" },
        {},
        { window: win, document: doc, target: flakyTarget, targetOrigin: "https://host.example" }
      );
      const p1 = flakyApp.connect({ retries: 1, retryDelayMs: 25, initProbeDelaysMs: [] });
      await new Promise((r) => setTimeout(r, 8));
      // During backoff after attempt 0 failed on initialized notification, connect() MUST coalesce to p1!
      const p2 = flakyApp.connect({ retries: 1, retryDelayMs: 25, initProbeDelaysMs: [] });
      assert.strictEqual(p1, p2);
      await p1;
      assert.equal(flakyApp.isConnected(), true);
      assert.equal(initNotifAttempts, 2);
      flakyApp.close();
    }
  });
});
