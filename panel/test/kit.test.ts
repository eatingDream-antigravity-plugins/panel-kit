import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  App,
  LATEST_PROTOCOL_VERSION,
  applyDocumentTheme,
  applyHostContext,
  applyHostStyleVariables,
  measureNetRttMs,
  parseColorLum,
  resolveHostTheme,
} from "../bridge.ts";
import type {
  BridgeDocLike,
  BridgeMessageEvent,
  BridgeStyleElement,
  BridgeStyleTarget,
  BridgeTargetWindow,
  BridgeWindow,
  DocumentTheme,
  ThemePreference,
} from "../bridge.ts";
import {
  DARK_ACCENT_HEX,
  DARK_BG_HEX,
  DARK_OK_HEX,
  DEFAULT_MAX_BYTES,
  FAMILY_TOKENS,
  HARD_MAX_BYTES,
  LIGHT_ACCENT_HEX,
  LIGHT_BG_HEX,
  LIGHT_OK_HEX,
  WARN_BYTES,
  assertEnNoCjk,
  assertI18nParity,
  assertPanelInvariants,
  assertRpcSerialization,
  checkEnNoCjk,
  checkI18nParity,
  checkPanelInvariants,
  checkRpcSerialization,
} from "../guard.ts";
import type { I18nMap, PanelGuardOptions } from "../guard.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const TOKENS_CSS = fs.readFileSync(path.join(REPO_ROOT, "panel", "tokens.css"), "utf8");

interface SentMessage {
  msg: Record<string, unknown>;
  origin: string;
}

interface FakeWin extends BridgeWindow {
  emit(type: string, ev: BridgeMessageEvent): void;
}

function makeFakeEnv(): {
  win: FakeWin;
  doc: BridgeDocLike;
  parent: BridgeTargetWindow;
  sentToParent: SentMessage[];
  attrs: Map<string, string>;
  styleProps: Map<string, string>;
  metaAttrs: Map<string, string>;
} {
  const winListeners = new Map<string, Array<(ev: BridgeMessageEvent) => void>>();
  const attrs = new Map<string, string>();
  const styleProps = new Map<string, string>();
  const metaAttrs = new Map<string, string>([["content", "dark"]]);
  const sentToParent: SentMessage[] = [];
  const headChildren: BridgeStyleElement[] = [];

  const doc: BridgeDocLike = {
    documentElement: {
      style: {
        colorScheme: "dark",
        backgroundColor: "#0B0D12",
        height: "",
        setProperty: (k: string, v: string) => {
          styleProps.set(k, v);
        },
      },
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => {
        attrs.set(k, String(v));
      },
      getBoundingClientRect: () => ({ width: 380, height: 420 }),
    },
    body: { style: { backgroundColor: "#0B0D12" } },
    head: {
      appendChild(el: never) {
        headChildren.push(el);
      },
    },
    querySelector: (sel: string) =>
      sel.includes('meta[name="color-scheme"]')
        ? {
            getAttribute: (k: string) => metaAttrs.get(k) ?? null,
            setAttribute: (k: string, v: string) => {
              metaAttrs.set(k, String(v));
            },
          }
        : null,
    getElementById: () => null,
    createElement: (_tag: string): BridgeStyleElement => ({ id: "", textContent: "" }),
  };

  const parent: BridgeTargetWindow = {
    postMessage(msg: unknown, origin: string) {
      sentToParent.push({ msg: msg as Record<string, unknown>, origin });
    },
  };

  const win: FakeWin = {
    parent,
    innerWidth: 380,
    requestAnimationFrame: (fn: () => void) => fn(),
    addEventListener(type: string, fn: (ev: BridgeMessageEvent) => void) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener(type: string, fn: (ev: BridgeMessageEvent) => void) {
      winListeners.set(
        type,
        (winListeners.get(type) || []).filter((f) => f !== fn)
      );
    },
    emit(type: string, ev: BridgeMessageEvent) {
      for (const fn of [...(winListeners.get(type) || [])]) fn(ev);
    },
  };

  return { win, doc, parent, sentToParent, attrs, styleProps, metaAttrs };
}

interface PanelHtmlOverrides {
  css?: string;
  htmlTag?: string;
  metaTag?: string;
  cspTag?: string;
  bodyTag?: string;
  appMarkup?: string;
  scriptBlock?: string;
}

function buildValidPanelHtml(overrides: PanelHtmlOverrides = {}): string {
  const css = overrides.css ?? TOKENS_CSS;
  const htmlTag = overrides.htmlTag ?? '<html lang="en" style="background:#0B0D12;color-scheme:dark">';
  const metaTag = overrides.metaTag ?? '<meta name="color-scheme" content="dark">';
  const cspTag =
    overrides.cspTag ??
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">`;
  const bodyTag = overrides.bodyTag ?? '<body style="background:#0B0D12">';
  const appMarkup =
    overrides.appMarkup ??
    '<div id="app"><div class="boot-frame"><div class="boot-bar"><span class="boot-dot"></span>Panel Kit</div></div></div>';
  const scriptBlock = overrides.scriptBlock ?? "<script>/*__BOOT__*/const ok=1;</script>";
  return `<!doctype html>${htmlTag}<head>${metaTag}${cspTag}<style>${css}</style></head>${bodyTag}${appMarkup}${scriptBlock}</body></html>`;
}

describe("agy-mcp-kit Panel Bridge (SEP-1865)", () => {
  it("validates ev.source strictly, supports coalesced/retried ui/initialize, detects serverTools, and measures RTT", async () => {
    const env = makeFakeEnv();
    const sentMsgs: Array<{ method?: string; id?: number }> = [];
    let clockMs = 1000;
    let initAttempts = 0;

    const parent: BridgeTargetWindow = {
      postMessage(rawMsg: unknown) {
        const msg = rawMsg as { method?: string; id?: number };
        sentMsgs.push(msg);
        if (msg.method === "ui/initialize") {
          initAttempts += 1;
          if (initAttempts === 1) {
            // First attempt fails with wrong protocol version -> retry must recover
            setImmediate(() =>
              env.win.emit("message", {
                source: parent,
                data: { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2020-01-01" } },
              })
            );
            return;
          }
          // Send a spoofed message from an untrusted window first — MUST be ignored
          setImmediate(() => {
            env.win.emit("message", {
              source: { untrusted: true },
              data: {
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: LATEST_PROTOCOL_VERSION,
                  hostCapabilities: {},
                  hostContext: { theme: "light" },
                },
              },
            });
            // Then send authentic parent response
            env.win.emit("message", {
              source: parent,
              data: {
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: LATEST_PROTOCOL_VERSION,
                  hostCapabilities: { serverTools: {} },
                  hostContext: { theme: "dark", styles: { variables: { "--color-background-primary": "#0B0D12" } } },
                },
              },
            });
          });
        } else if (msg.method === "tools/call") {
          setImmediate(() => {
            clockMs += 58;
            env.win.emit("message", {
              source: parent,
              data: {
                jsonrpc: "2.0",
                id: msg.id,
                result: { structuredContent: { ok: true, serverMs: 12 } },
              },
            });
          });
        }
      },
    };
    env.win.parent = parent;

    const app = App(
      { name: "kit-panel", version: "0.1.0" },
      {},
      { window: env.win, document: env.doc, perfNow: () => clockMs }
    );

    // Concurrent connect() calls coalesce into a single in-flight handshake attempt with retry
    const p1 = app.connect({ retries: 1, retryDelayMs: 5 });
    const p2 = app.connect({ retries: 1, retryDelayMs: 5 });
    assert.equal(p1, p2);
    await p1;

    assert.equal(initAttempts, 2);
    assert.equal(app.isConnected(), true);
    assert.equal(app.hasServerTools(), true);
    assert.equal(env.attrs.get("data-theme"), "dark");

    // Zero size-changed RPC spam in side panes
    assert.equal(
      sentMsgs.some((m) => m.method === "ui/notifications/size-changed"),
      false,
      "side panes must emit zero size-changed notifications"
    );

    // RTT measurement = totalMs (58) - serverMs (12) = 46ms
    const metrics = await app.callServerToolWithMetrics({ name: "demo_poll", arguments: {} });
    assert.equal(metrics.totalMs, 58);
    assert.equal(metrics.serverMs, 12);
    assert.equal(metrics.netRttMs, 46);
    assert.equal(app.getLastRttMs(), 46);
    assert.equal(measureNetRttMs(10, 25), 0);

    // Live hostContext theme sync via onhostcontextchanged (ignores untrusted source!)
    let ctxEvents = 0;
    app.onhostcontextchanged = () => {
      ctxEvents += 1;
    };
    env.win.emit("message", {
      source: env.win, // self-window spoofing MUST be rejected
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "light" },
      },
    });
    assert.equal(ctxEvents, 0);
    assert.equal(env.attrs.get("data-theme"), "dark");

    env.win.emit("message", {
      source: parent,
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "light" },
      },
    });
    assert.equal(ctxEvents, 1);
    assert.equal(env.attrs.get("data-theme"), "light");
    assert.equal(env.metaAttrs.get("content"), "light");

    app.close();
    assert.equal(app.isConnected(), false);
    assert.equal(app.hasServerTools(), false);
  });

  it("detects missing serverTools capability and enforces alpha >= 0.9 guard on --color-background-primary", async () => {
    const env = makeFakeEnv();
    const parent: BridgeTargetWindow = {
      postMessage(rawMsg: unknown) {
        const msg = rawMsg as { method?: string; id?: number };
        if (msg.method === "ui/initialize") {
          setImmediate(() =>
            env.win.emit("message", {
              source: parent,
              data: {
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: LATEST_PROTOCOL_VERSION,
                  hostCapabilities: {},
                  hostContext: { styles: { variables: { "--color-background-primary": "#F8FAFD" } } },
                },
              },
            })
          );
        }
      },
    };
    env.win.parent = parent;

    const app = App({ name: "no-tools", version: "0.1.0" }, {}, { window: env.win, document: env.doc });
    await app.connect();
    assert.equal(app.hasServerTools(), false);
    assert.equal(env.attrs.get("data-theme"), "light"); // inferred from luminance > 0.45

    // Alpha < 0.9 guard
    const props = new Map<string, string>();
    const fakeEl: BridgeStyleTarget = {
      style: {
        setProperty: (k: string, v: string) => {
          props.set(k, v);
        },
      },
    };
    for (const bad of ["transparent", "rgba(0,0,0,0)", "rgba(255,255,255,0.89)", "#0B0D1280", "#fff0"]) {
      applyHostStyleVariables({ "--color-background-primary": bad }, fakeEl);
      assert.equal(props.has("--color-background-primary"), false, `should reject ${bad}`);
    }
    applyHostStyleVariables({ "--color-background-primary": "rgba(11, 13, 18, 0.95)" }, fakeEl);
    assert.equal(props.get("--color-background-primary"), "rgba(11, 13, 18, 0.95)");

    assert.equal(parseColorLum("transparent"), null);
    assert.ok((parseColorLum("#0B0D12") ?? 1) < 0.2);
    assert.ok((parseColorLum("#F8FAFD") ?? 0) > 0.9);
    assert.equal(applyHostContext({ theme: "dark" }, env.doc), "dark");

    // Calling callServerTool without serverTools capability must reject cleanly
    await assert.rejects(
      () => app.callServerTool({ name: "demo", arguments: {} }),
      /serverTools/
    );
    app.close();
    // Calling callServerTool after close() must reject as disconnected
    await assert.rejects(
      () => app.callServerTool({ name: "demo", arguments: {} }),
      /not connected/
    );
  });

  it("cancels in-flight connect() retries on close(), pins targetOrigin, and scopes progress timers by token", async () => {
    const env = makeFakeEnv();
    let attempts = 0;
    const parent: BridgeTargetWindow = {
      postMessage(rawMsg: unknown, origin: string) {
        const msg = rawMsg as { method?: string; id?: number };
        env.sentToParent.push({ msg: msg as Record<string, unknown>, origin });
        if (msg.method === "ui/initialize") {
          attempts += 1;
          setTimeout(() => {
            env.win.emit("message", {
              source: parent,
              origin: "https://trusted.host",
              data: {
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: "2020-01-01",
                  hostCapabilities: { serverTools: {} },
                },
              },
            });
          }, 5);
        }
      },
    };
    env.win.parent = parent;

    const app = App(
      { name: "cancel-test", version: "0.1.0" },
      {},
      { window: env.win, document: env.doc, targetOrigin: "https://trusted.host" }
    );
    const conn = app.connect({ retries: 3, retryDelayMs: 25, timeoutMs: 500 });
    // Close during the first handshake attempt -> must cancel retries and never become connected
    app.close();
    await assert.rejects(() => conn, /Closed/);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(attempts, 1);
    assert.equal(app.isConnected(), false);
    assert.equal(app.getHostContext(), null);
    assert.equal(env.sentToParent[0].origin, "https://trusted.host");

    // Progress notification for token A must NOT keep token B alive forever
    const env2 = makeFakeEnv();
    const parent2: BridgeTargetWindow = {
      postMessage(rawMsg: unknown) {
        const msg = rawMsg as { method?: string; id?: number };
        if (msg.method === "ui/initialize") {
          setImmediate(() =>
            env2.win.emit("message", {
              source: parent2,
              origin: "https://trusted.host",
              data: {
                jsonrpc: "2.0",
                id: msg.id,
                result: { protocolVersion: LATEST_PROTOCOL_VERSION, hostCapabilities: { serverTools: {} } },
              },
            })
          );
        }
      },
    };
    env2.win.parent = parent2;
    const app2 = App(
      { name: "prog-test", version: "0.1.0" },
      {},
      { window: env2.win, document: env2.doc, targetOrigin: "https://trusted.host" }
    );
    await app2.connect();
    const slowReq = app2.request("tools/call", { name: "b", _meta: { progressToken: "tok-B" } }, { timeoutMs: 35 });
    const interval = setInterval(() => {
      env2.win.emit("message", {
        source: parent2,
        origin: "https://trusted.host",
        data: { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "tok-A", progress: 1 } },
      });
    }, 10);
    await assert.rejects(() => slowReq, /Timeout: tools\/call/);
    clearInterval(interval);
    app2.close();
  });

  it("hardens color/alpha parsing, cancels retry sleep immediately on close(), locks ev.origin, deep-merges styles, and guards request()/callbacks", async () => {
    // 1. Fail-closed color/alpha parsing (no bypasses on none/scientific/var/dots)
    const props = new Map<string, string>();
    const fakeEl: BridgeStyleTarget = {
      style: {
        setProperty: (k: string, v: string) => {
          props.set(k, v);
        },
      },
    };
    for (const bad of [
      "oklch(0.2 0 0 / none)",
      "hsl(0 0% 0% / 5e-2)",
      "color(srgb 0 0 0 / var(--zero))",
      "rgb(. . .)",
      "rgba(0, 0, 0, .)",
      "hsl(0, 0%, 0%, none)",
      "oklch(0.2 0 0 / 0.5",
    ]) {
      applyHostStyleVariables({ "--color-background-primary": bad }, fakeEl);
      assert.equal(props.has("--color-background-primary"), false, `should reject ${bad}`);
    }
    assert.equal(parseColorLum("rgb(. . .)"), null);
    assert.equal(parseColorLum("rgb(10, 20, 30)"), (0.2126 * 10 + 0.7152 * 20 + 0.0722 * 30) / 255);
    for (const nonRgb of ["oklch(0.2 0 0 / 0.95)", "oklch(1 0 0)", "hsl(0, 0%, 100%)", "lab(100% 0 0)"]) {
      applyHostStyleVariables({ "--color-background-primary": nonRgb }, fakeEl);
      assert.equal(
        props.has("--color-background-primary"),
        false,
        `should reject lum:null color ${nonRgb}`
      );
    }
    applyHostStyleVariables({ "--color-background-primary": "#0B0D12" }, fakeEl);
    assert.equal(props.get("--color-background-primary"), "#0B0D12");

    // 1b. applyDocumentTheme uses literal #0B0D12/#F8FAFD (never var(--color-background-primary,...))
    // and defers "light" via requestAnimationFrame (or setTimeout fallback) while .boot-frame is mounted
    const rafQueue: Array<() => void> = [];
    let bootMounted = true;
    const bootEnv = makeFakeEnv();
    const origQuery = bootEnv.doc.querySelector!;
    bootEnv.doc.querySelector = (sel: string) => {
      if (sel === ".boot-frame") {
        return bootMounted
          ? { getAttribute: () => "boot-frame", setAttribute: () => {} }
          : null;
      }
      return origQuery(sel);
    };
    bootEnv.win.requestAnimationFrame = (cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };

    applyDocumentTheme("light", bootEnv.doc, bootEnv.win);
    assert.equal(
      bootEnv.attrs.get("data-theme"),
      undefined,
      "unmounted .boot-frame must stay dark on Frame 0 until rAF"
    );
    assert.equal(bootEnv.doc.documentElement?.style?.backgroundColor, "#0B0D12");
    assert.equal(bootEnv.doc.body?.style?.backgroundColor, "#0B0D12");
    assert.equal(rafQueue.length, 1);

    // Simulate app mounting UI and flushing rAF -> switches cleanly to literal #F8FAFD
    bootMounted = false;
    rafQueue.shift()!();
    assert.equal(bootEnv.attrs.get("data-theme"), "light");
    assert.equal(bootEnv.doc.documentElement?.style?.backgroundColor, "#F8FAFD");
    assert.equal(bootEnv.doc.body?.style?.backgroundColor, "#F8FAFD");
    assert.equal(bootEnv.metaAttrs.get("content"), "light");

    // If dark arrives while a deferred light rAF is pending, stale light rAF must not clobber dark
    bootMounted = true;
    applyDocumentTheme("dark", bootEnv.doc, bootEnv.win);
    assert.equal(bootEnv.doc.documentElement?.style?.backgroundColor, "#0B0D12");
    applyDocumentTheme("light", bootEnv.doc, bootEnv.win);
    assert.equal(rafQueue.length, 1);
    applyDocumentTheme("dark", bootEnv.doc, bootEnv.win);
    rafQueue.shift()!();
    assert.equal(bootEnv.attrs.get("data-theme"), "dark");
    assert.equal(bootEnv.doc.documentElement?.style?.backgroundColor, "#0B0D12");

    // setTimeout(..., 0) fallback when requestAnimationFrame is unavailable
    const noRafEnv = makeFakeEnv();
    const noRafOrigQuery = noRafEnv.doc.querySelector!;
    noRafEnv.doc.querySelector = (sel: string) =>
      sel === ".boot-frame"
        ? { getAttribute: () => "boot-frame", setAttribute: () => {} }
        : noRafOrigQuery(sel);
    applyDocumentTheme("light", noRafEnv.doc, null);
    assert.equal(noRafEnv.attrs.get("data-theme"), undefined);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(noRafEnv.attrs.get("data-theme"), "light");
    assert.equal(noRafEnv.doc.documentElement?.style?.backgroundColor, "#F8FAFD");

    // 2. close() during retryDelayMs sleep cancels timer immediately (< 50ms for 600ms delay)
    const env = makeFakeEnv();
    const parent: BridgeTargetWindow = {
      postMessage(rawMsg: unknown, origin: string) {
        const msg = rawMsg as { method?: string; id?: number };
        env.sentToParent.push({ msg: msg as Record<string, unknown>, origin });
        if (msg.method === "ui/initialize") {
          setImmediate(() =>
            env.win.emit("message", {
              source: parent,
              origin: "https://host.example",
              data: { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2020-01-01" } },
            })
          );
        }
      },
    };
    env.win.parent = parent;
    const app = App({ name: "retry-sleep", version: "0.2.1" }, {}, { window: env.win, document: env.doc });

    // request() before connect() rejects immediately
    await assert.rejects(() => app.request("tools/call", { name: "x" }), /not connected/);

    const connP = app.connect({ retries: 2, retryDelayMs: 600, timeoutMs: Number.NaN });
    await new Promise((r) => setTimeout(r, 15));
    const t0 = Date.now();
    app.close();
    await assert.rejects(() => connP, /Closed/);
    assert.ok(Date.now() - t0 < 150, "close() must cancel retry sleep timer immediately");

    // 3. Post-init origin locking + deep-merged hostCtx.styles.{variables,css} + throwing callback isolation
    const env2 = makeFakeEnv();
    const parent2: BridgeTargetWindow = {
      postMessage(rawMsg: unknown, origin: string) {
        const msg = rawMsg as { method?: string; id?: number };
        env2.sentToParent.push({ msg: msg as Record<string, unknown>, origin });
        if (msg.method === "ui/initialize") {
          setImmediate(() =>
            env2.win.emit("message", {
              source: parent2,
              origin: "https://locked-host.example",
              data: {
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: LATEST_PROTOCOL_VERSION,
                  hostCapabilities: { serverTools: {} },
                  hostContext: {
                    theme: "dark",
                    styles: {
                      variables: { "--color-background-primary": "#0B0D12", "--keep-var": "1" },
                      css: { fonts: "@font-face { font-family: A; }" },
                    },
                  },
                },
              },
            })
          );
        }
      },
    };
    env2.win.parent = parent2;
    const app2 = App({ name: "origin-lock", version: "0.2.1" }, {}, { window: env2.win, document: env2.doc });
    await app2.connect();

    // Post-init notifications use locked origin instead of "*"
    const initNotif = env2.sentToParent.find((m) => m.msg.method === "ui/notifications/initialized");
    assert.equal(initNotif?.origin, "https://locked-host.example");

    // Spoofed origin after lock is ignored even with matching source
    env2.win.emit("message", {
      source: parent2,
      origin: "https://evil.example",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "light" },
      },
    });
    assert.equal(app2.getHostContext()?.theme, "dark");

    // Deep-merge preserves existing styles.variables and styles.css.fonts, and throwing callback does not reject
    app2.onhostcontextchanged = () => {
      throw new Error("boom in user callback");
    };
    env2.win.emit("message", {
      source: parent2,
      origin: "https://locked-host.example",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { styles: { variables: { "--new-var": "2" }, css: { extra: "body{}" } } },
      },
    });
    await new Promise((r) => setImmediate(r));
    const merged = app2.getHostContext();
    assert.equal(merged?.styles?.variables?.["--keep-var"], "1");
    assert.equal(merged?.styles?.variables?.["--new-var"], "2");
    assert.equal(merged?.styles?.css?.fonts, "@font-face { font-family: A; }");
    assert.equal(merged?.styles?.css?.extra, "body{}");
    app2.close();
  });

  it("supports 3-mode ThemePreference (system/light/dark), onhostthemechanged, DOM parseColorLum fallback, and zero-mutation SSR no-op", async () => {
    // 1. DOM getComputedStyle fallback in parseColorLum (oklch, lab, hsl, color(srgb ...), light-dark(...))
    //    plus host theme resolution across colorScheme, appearance, and --vscode-editor-background
    assert.ok((parseColorLum("color(srgb 0.9725 0.9804 0.9922)") ?? 0) > 0.9);
    assert.ok((parseColorLum("color(srgb 0.0431 0.0510 0.0706 / 95%)") ?? 1) < 0.1);
    assert.equal(parseColorLum("color(srgb 1 1 1 / 0.2)"), null);
    assert.equal(parseColorLum("currentColor"), null);
    assert.equal(parseColorLum("inherit"), null);

    const probeEnv = makeFakeEnv();
    let mountedProbes = 0;
    const computedMap: Record<string, string> = {
      "oklch(0.98 0.01 250)": "color(srgb 0.9725 0.9804 0.9922)",
      "lab(8% 0 -4)": "rgb(15, 18, 26)",
      "hsl(220 30% 98%)": "rgb(248, 250, 253)",
      "light-dark(#f8fafd, #0b0d12)": "rgb(248, 250, 253)",
      "var(--undefined-token)": "rgba(0, 0, 0, 0)",
    };
    probeEnv.doc.body!.appendChild = () => {
      mountedProbes += 1;
    };
    probeEnv.doc.body!.removeChild = () => {
      mountedProbes -= 1;
    };
    probeEnv.doc.createElement = () => {
      const styleState = {
        color: "",
        backgroundColor: "",
        display: "",
        setProperty(name: string, value: string) {
          if (value === "not-a-valid-color") return;
          if (name === "background-color") styleState.backgroundColor = value;
          if (name === "color") styleState.color = value;
        },
      };
      return { id: "", textContent: "", style: styleState };
    };
    probeEnv.win.getComputedStyle = (el: unknown) => {
      const probe = el as BridgeStyleElement;
      const key = probe.style?.backgroundColor || probe.style?.color || "";
      return {
        backgroundColor: computedMap[key] ?? "rgba(0, 0, 0, 0)",
        getPropertyValue: (prop: string) =>
          prop === "--vscode-editor-background" ? "oklch(0.98 0.01 250)" : "",
      };
    };

    assert.ok((parseColorLum("oklch(0.98 0.01 250)", probeEnv.doc, probeEnv.win) ?? 0) > 0.9);
    assert.ok((parseColorLum("lab(8% 0 -4)", probeEnv.doc, probeEnv.win) ?? 1) < 0.1);
    assert.ok((parseColorLum("hsl(220 30% 98%)", probeEnv.doc, probeEnv.win) ?? 0) > 0.9);
    assert.ok((parseColorLum("light-dark(#f8fafd, #0b0d12)", probeEnv.doc, probeEnv.win) ?? 0) > 0.9);
    assert.equal(parseColorLum("var(--undefined-token)", probeEnv.doc, probeEnv.win), null);
    assert.equal(parseColorLum("not-a-valid-color", probeEnv.doc, probeEnv.win), null);
    assert.equal(mountedProbes, 0, "temporary probe element must always be detached");

    assert.equal(resolveHostTheme({ colorScheme: "vscode-light" }, probeEnv.doc, probeEnv.win), "light");
    assert.equal(resolveHostTheme({ appearance: " solarized-dark " }, probeEnv.doc, probeEnv.win), "dark");
    // Ambiguous CSS dual keyword "light dark" falls through to --vscode-editor-background luminance
    assert.equal(
      resolveHostTheme({ colorScheme: "light dark" }, probeEnv.doc, probeEnv.win),
      "light"
    );
    assert.equal(
      resolveHostTheme(
        { styles: { variables: { "--vscode-editor-background": "lab(8% 0 -4)" } } },
        probeEnv.doc,
        probeEnv.win
      ),
      "dark"
    );

    // 2. Zero-mutation no-op when SSR HTML already booted in Light Mode (even with .boot-frame mounted!)
    const ssrLightEnv = makeFakeEnv();
    ssrLightEnv.attrs.set("data-theme", "light");
    ssrLightEnv.metaAttrs.set("content", "light");
    ssrLightEnv.doc.documentElement!.style!.colorScheme = "light";
    ssrLightEnv.doc.documentElement!.style!.backgroundColor = "rgb(248, 250, 253)";
    ssrLightEnv.doc.body!.style!.backgroundColor = "#F8FAFD";
    let domWrites = 0;
    let rafCalls = 0;
    ssrLightEnv.doc.documentElement!.setAttribute = (k: string, v: string) => {
      domWrites += 1;
      ssrLightEnv.attrs.set(k, v);
    };
    ssrLightEnv.doc.querySelector = (sel: string) => {
      if (sel === ".boot-frame") {
        return { getAttribute: () => "boot-frame", setAttribute: () => {} };
      }
      if (sel.includes('meta[name="color-scheme"]')) {
        return {
          getAttribute: (k: string) => ssrLightEnv.metaAttrs.get(k) ?? null,
          setAttribute: (k: string, v: string) => {
            domWrites += 1;
            ssrLightEnv.metaAttrs.set(k, v);
          },
        };
      }
      return null;
    };
    ssrLightEnv.win.requestAnimationFrame = () => {
      rafCalls += 1;
      return 1;
    };
    applyDocumentTheme("light", ssrLightEnv.doc, ssrLightEnv.win);
    assert.equal(domWrites, 0, "matching SSR light document must perform zero DOM writes");
    assert.equal(rafCalls, 0, "matching SSR light document must not defer via rAF");

    // 3. BridgeApp setThemePreference("system" | "light" | "dark"), getResolvedHostTheme, and onhostthemechanged
    const env = makeFakeEnv();
    const hostThemes: DocumentTheme[] = [];
    const parent: BridgeTargetWindow = {
      postMessage(rawMsg: unknown) {
        const msg = rawMsg as { method?: string; id?: number };
        if (msg.method === "ui/initialize") {
          setImmediate(() =>
            env.win.emit("message", {
              source: parent,
              origin: "https://agy.host",
              data: {
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: LATEST_PROTOCOL_VERSION,
                  hostCapabilities: { serverTools: {} },
                  hostContext: { colorScheme: "light" },
                },
              },
            })
          );
        }
      },
    };
    env.win.parent = parent;

    const app = App({ name: "theme-pref", version: "0.4.2" }, {}, { window: env.win, document: env.doc });
    assert.equal(app.getThemePreference(), "system");
    assert.equal(app.getResolvedHostTheme(), null);

    // User forces "dark" BEFORE connect() -> connect() with light hostContext MUST keep "dark" DOM
    // while still tracking resolvedHostTheme === "light" and firing onhostthemechanged("light")!
    const prefBefore: ThemePreference = "dark";
    assert.equal(app.setThemePreference(prefBefore), "dark");
    assert.equal(app.getThemePreference(), "dark");
    assert.equal(env.attrs.get("data-theme"), "dark");

    app.onhostthemechanged = (ht) => {
      hostThemes.push(ht);
    };
    await app.connect();
    assert.equal(app.getResolvedHostTheme(), "light");
    assert.deepEqual(hostThemes, ["light"]);
    assert.equal(env.attrs.get("data-theme"), "dark", "forced dark must not be overwritten on connect");

    // Host switches dark -> light while user preference is forced "light" / "dark"
    env.win.emit("message", {
      source: parent,
      origin: "https://agy.host",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { colorScheme: "dark" },
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(app.getResolvedHostTheme(), "dark");
    assert.deepEqual(hostThemes, ["light", "dark"]);

    // Non-theme host-context update must NOT re-fire onhostthemechanged
    env.win.emit("message", {
      source: parent,
      origin: "https://agy.host",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { containerDimensions: { width: 360 } },
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(hostThemes, ["light", "dark"]);

    // Force "light" while host is "dark", then host changes to "light", then force "dark", then "system"
    assert.equal(app.setThemePreference("light"), "light");
    assert.equal(env.attrs.get("data-theme"), "light");
    assert.equal(env.doc.documentElement?.style?.backgroundColor, "#F8FAFD");

    env.win.emit("message", {
      source: parent,
      origin: "https://agy.host",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { colorScheme: "dark" },
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(env.attrs.get("data-theme"), "light", "forced light must survive dark host notification");

    // Switching back to "system" ("Follow Agy") immediately applies live resolvedHostTheme ("dark")
    assert.equal(app.setThemePreference("system"), "dark");
    assert.equal(app.getThemePreference(), "system");
    assert.equal(env.attrs.get("data-theme"), "dark");
    assert.equal(env.doc.documentElement?.style?.backgroundColor, "#0B0D12");

    // And subsequent host change in "system" mode updates DOM + fires onhostthemechanged
    env.win.emit("message", {
      source: parent,
      origin: "https://agy.host",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { appearance: "light" },
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(app.getResolvedHostTheme(), "light");
    assert.equal(env.attrs.get("data-theme"), "light");
    assert.deepEqual(hostThemes, ["light", "dark", "light"]);
    app.close();
  });

  it("preserves delta colorScheme across unrelated deltas (A5), snapshots mergedCtx across async callbacks (A7), and aborts connect if closed in onhostthemechanged (A6)", async () => {
    // A5 & A7
    const env = makeFakeEnv();
    const observedCtxs: Array<{ delta: Record<string, unknown>; mergedTheme?: string; mergedColorScheme?: string; mergedWidth?: number }> = [];
    let releaseFirstThemeCb!: () => void;
    let firstThemeCbStarted = false;
    const parent: BridgeTargetWindow = {
      postMessage(rawMsg: unknown) {
        const msg = rawMsg as { method?: string; id?: number };
        if (msg.method === "ui/initialize") {
          setImmediate(() =>
            env.win.emit("message", {
              source: parent,
              origin: "https://agy.host",
              data: {
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: LATEST_PROTOCOL_VERSION,
                  hostCapabilities: { serverTools: {} },
                  hostContext: { theme: "dark" },
                },
              },
            })
          );
        }
      },
    };
    env.win.parent = parent;
    const app = App({ name: "race-fix", version: "0.4.3" }, {}, { window: env.win, document: env.doc });
    await app.connect();
    assert.equal(app.getResolvedHostTheme(), "dark");

    app.onhostthemechanged = async () => {
      if (!firstThemeCbStarted) {
        firstThemeCbStarted = true;
        await new Promise<void>((resolve) => {
          releaseFirstThemeCb = resolve;
        });
      }
    };
    app.onhostcontextchanged = (delta, merged) => {
      observedCtxs.push({
        delta: delta as Record<string, unknown>,
        mergedTheme: merged.theme,
        mergedColorScheme: merged.colorScheme,
        mergedWidth: merged.containerDimensions?.width ?? undefined,
      });
    };

    // Delta 1 updates colorScheme -> light (while hostCtx still retains theme: "dark")
    env.win.emit("message", {
      source: parent,
      origin: "https://agy.host",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { colorScheme: "light" },
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(app.getResolvedHostTheme(), "light");
    assert.equal(env.attrs.get("data-theme"), "light");

    // Delta 2 (unrelated containerDimensions) arrives BEFORE Delta 1's onhostthemechanged resolves!
    env.win.emit("message", {
      source: parent,
      origin: "https://agy.host",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { containerDimensions: { width: 420 } },
      },
    });
    await new Promise((r) => setImmediate(r));
    // A5: Unrelated delta must NOT revert resolvedHostTheme or DOM back to stale ctx.theme ("dark")
    assert.equal(app.getResolvedHostTheme(), "light");
    assert.equal(env.attrs.get("data-theme"), "light");

    releaseFirstThemeCb();
    await new Promise((r) => setImmediate(r));
    const firstObserved = observedCtxs.find((o) => "colorScheme" in o.delta);
    assert.ok(firstObserved);
    assert.equal(firstObserved.mergedColorScheme, "light");
    assert.equal(firstObserved.mergedWidth, undefined, "A7: Delta 1 must receive its own mergedCtx snapshot without Delta 2's containerDimensions");
    app.close();

    // A6: close() inside onhostthemechanged during connect() must abort connect() cleanly
    const env2 = makeFakeEnv();
    const sent2: Array<{ method?: string }> = [];
    const parent2: BridgeTargetWindow = {
      postMessage(rawMsg: unknown) {
        const msg = rawMsg as { method?: string; id?: number };
        sent2.push(msg);
        if (msg.method === "ui/initialize") {
          setImmediate(() =>
            env2.win.emit("message", {
              source: parent2,
              origin: "https://agy.host",
              data: {
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: LATEST_PROTOCOL_VERSION,
                  hostCapabilities: { serverTools: {} },
                  hostContext: { theme: "light" },
                },
              },
            })
          );
        }
      },
    };
    env2.win.parent = parent2;
    const app2 = App({ name: "close-in-cb", version: "0.4.3" }, {}, { window: env2.win, document: env2.doc });
    app2.onhostthemechanged = async () => {
      app2.close();
    };
    await assert.rejects(() => app2.connect(), /Closed/);
    assert.equal(app2.isConnected(), false);
    assert.equal(sent2.some((m) => m.method === "ui/notifications/initialized"), false);
  });

  it("serializes host-context-changed callbacks across async onhostthemechanged without dropping un-superseded deltas or delivering stale merged contexts (panel-kit#22)", async () => {
    const env = makeFakeEnv();
    const parent: BridgeTargetWindow = {
      postMessage(rawMsg: unknown) {
        const msg = rawMsg as { method?: string; id?: number };
        if (msg.method === "ui/initialize") {
          setImmediate(() =>
            env.win.emit("message", {
              source: parent,
              origin: "https://agy.host",
              data: {
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: LATEST_PROTOCOL_VERSION,
                  hostCapabilities: { serverTools: {} },
                  hostContext: { theme: "dark", locale: "en" },
                },
              },
            })
          );
        }
      },
    };
    env.win.parent = parent;
    const app = App({ name: "ctx-order", version: "0.4.4" }, {}, { window: env.win, document: env.doc });
    await app.connect();

    const themeEvents: string[] = [];
    const ctxEvents: Array<{
      delta: Record<string, unknown>;
      mergedTheme?: string;
      mergedLocale?: string;
      mergedWidth?: number;
      mergedVars?: Record<string, unknown>;
    }> = [];
    let releaseFirstTheme!: () => void;
    let blockFirstTheme = true;

    app.onhostthemechanged = async (hostTheme) => {
      themeEvents.push(hostTheme);
      if (blockFirstTheme) {
        blockFirstTheme = false;
        await new Promise<void>((resolve) => {
          releaseFirstTheme = resolve;
        });
      }
    };
    app.onhostcontextchanged = (delta, merged) => {
      ctxEvents.push({
        delta: delta as Record<string, unknown>,
        mergedTheme: merged.theme,
        mergedLocale: merged.locale as string | undefined,
        mergedWidth: merged.containerDimensions?.width ?? undefined,
        mergedVars: merged.styles?.variables ? { ...merged.styles.variables } : undefined,
      });
    };

    // 1. Earlier notification has theme + locale + containerDimensions; newer notification only changes theme.
    // Even though theme is overwritten by notification #2, locale and containerDimensions MUST NOT be dropped,
    // and callbacks MUST execute in causal order without pairing #1 with a stale context after #2.
    env.win.emit("message", {
      source: parent,
      origin: "https://agy.host",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "light", locale: "zh", containerDimensions: { width: 500 } },
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(themeEvents, ["light"]);
    assert.equal(ctxEvents.length, 0);

    env.win.emit("message", {
      source: parent,
      origin: "https://agy.host",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "dark" },
      },
    });
    await new Promise((r) => setImmediate(r));
    // #2 must NOT overtake #1 while #1's onhostthemechanged is in flight.
    assert.deepEqual(themeEvents, ["light"]);
    assert.equal(ctxEvents.length, 0);
    assert.equal(app.getResolvedHostTheme(), "dark");

    releaseFirstTheme();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(themeEvents, ["light", "dark"]);
    assert.deepEqual(ctxEvents, [
      {
        delta: { theme: "light", locale: "zh", containerDimensions: { width: 500 } },
        mergedTheme: "light",
        mergedLocale: "zh",
        mergedWidth: 500,
        mergedVars: undefined,
      },
      {
        delta: { theme: "dark" },
        mergedTheme: "dark",
        mergedLocale: "zh",
        mergedWidth: 500,
        mergedVars: undefined,
      },
    ]);

    // 2. Async theme notification followed by non-theme containerDimensions must deliver #1 first (without width), then #2 last (with width).
    ctxEvents.length = 0;
    themeEvents.length = 0;
    let releaseColorSchemeTheme!: () => void;
    app.onhostthemechanged = async (hostTheme) => {
      themeEvents.push(hostTheme);
      await new Promise<void>((resolve) => {
        releaseColorSchemeTheme = resolve;
      });
    };
    env.win.emit("message", {
      source: parent,
      origin: "https://agy.host",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { colorScheme: "light" },
      },
    });
    await new Promise((r) => setImmediate(r));
    env.win.emit("message", {
      source: parent,
      origin: "https://agy.host",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { containerDimensions: { width: 420 } },
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(ctxEvents.length, 0);

    releaseColorSchemeTheme();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(themeEvents, ["light"]);
    assert.deepEqual(ctxEvents, [
      {
        delta: { colorScheme: "light" },
        mergedTheme: "dark",
        mergedLocale: "zh",
        mergedWidth: 500,
        mergedVars: undefined,
      },
      {
        delta: { containerDimensions: { width: 420 } },
        mergedTheme: "dark",
        mergedLocale: "zh",
        mergedWidth: 420,
        mergedVars: undefined,
      },
    ]);

    // 3. Partial styles.variables delta is NOT superseded by disjoint styles.variables, and close() aborts queued notifications.
    ctxEvents.length = 0;
    themeEvents.length = 0;
    let releaseVarsTheme!: () => void;
    let varsBlock = true;
    app.onhostthemechanged = async (hostTheme) => {
      themeEvents.push(hostTheme);
      if (varsBlock) {
        varsBlock = false;
        await new Promise<void>((resolve) => {
          releaseVarsTheme = resolve;
        });
      }
    };
    env.win.emit("message", {
      source: parent,
      origin: "https://agy.host",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "dark", styles: { variables: { "--a": "1" } } },
      },
    });
    await new Promise((r) => setImmediate(r));
    env.win.emit("message", {
      source: parent,
      origin: "https://agy.host",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "light", styles: { variables: { "--b": "2" } } },
      },
    });
    await new Promise((r) => setImmediate(r));
    releaseVarsTheme();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(themeEvents, ["dark", "light"]);
    assert.equal(ctxEvents.length, 2);
    assert.deepEqual(ctxEvents[0]?.mergedVars, { "--a": "1" });
    assert.deepEqual(ctxEvents[1]?.mergedVars, { "--a": "1", "--b": "2" });

    // Close aborts queued notifications cleanly
    ctxEvents.length = 0;
    themeEvents.length = 0;
    let releaseCloseTheme!: () => void;
    app.onhostthemechanged = async (hostTheme) => {
      themeEvents.push(hostTheme);
      await new Promise<void>((resolve) => {
        releaseCloseTheme = resolve;
      });
    };
    env.win.emit("message", {
      source: parent,
      origin: "https://agy.host",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "dark" },
      },
    });
    await new Promise((r) => setImmediate(r));
    env.win.emit("message", {
      source: parent,
      origin: "https://agy.host",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "light", locale: "fr" },
      },
    });
    await new Promise((r) => setImmediate(r));
    app.close();
    releaseCloseTheme();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(themeEvents, ["dark"]);
    assert.equal(ctxEvents.length, 0);
  });

  it("does not restore hostCtxChain when close() runs inside sync part of async callback and drops pre-reset tasks across handshake retry", async () => {
    // 1. close() called synchronously inside onhostthemechanged before returning a never-settling promise
    const env1 = makeFakeEnv();
    const parent1: BridgeTargetWindow = {
      postMessage(rawMsg: unknown) {
        const msg = rawMsg as { method?: string; id?: number };
        if (msg.method === "ui/initialize") {
          setImmediate(() =>
            env1.win.emit("message", {
              source: parent1,
              origin: "https://agy.host",
              data: {
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: LATEST_PROTOCOL_VERSION,
                  hostCapabilities: { serverTools: {} },
                  hostContext: { theme: "dark" },
                },
              },
            })
          );
        }
      },
    };
    env1.win.parent = parent1;
    const app1 = App({ name: "close-chain", version: "0.4.5" }, {}, { window: env1.win, document: env1.doc });
    await app1.connect();

    const delivered1: Array<Record<string, unknown>> = [];
    let closedOnce = false;
    app1.onhostthemechanged = () => {
      if (!closedOnce) {
        closedOnce = true;
        app1.close();
        return new Promise<void>(() => {
          // Intentionally never settles
        });
      }
      return undefined;
    };
    app1.onhostcontextchanged = (delta) => {
      delivered1.push(delta as Record<string, unknown>);
    };

    env1.win.emit("message", {
      source: parent1,
      origin: "https://agy.host",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "light", locale: "zh" },
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(app1.isConnected(), false);
    assert.equal(delivered1.length, 0);

    // Reconnect and deliver a new notification: must NOT stall behind the closed connection's pending promise
    await app1.connect();
    env1.win.emit("message", {
      source: parent1,
      origin: "https://agy.host",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "light", locale: "en" },
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(delivered1, [{ theme: "light", locale: "en" }]);
    app1.close();

    // 2. Handshake retry calls resetConnectionState() without bumping connEpoch:
    //    a pre-reset task awaiting onhostthemechanged must NOT deliver stale context after retry succeeds.
    const env2 = makeFakeEnv();
    let initAttempt = 0;
    const parent2: BridgeTargetWindow = {
      postMessage(rawMsg: unknown) {
        const msg = rawMsg as { method?: string; id?: number };
        if (msg.method === "ui/initialize") {
          initAttempt += 1;
          const attempt = initAttempt;
          setTimeout(() => {
            if (attempt === 1) {
              // Emit a host-context-changed notification before attempt 1 fails with unsupported protocol
              env2.win.emit("message", {
                source: parent2,
                origin: "https://agy.host",
                data: {
                  jsonrpc: "2.0",
                  method: "ui/notifications/host-context-changed",
                  params: { theme: "light", locale: "stale-locale" },
                },
              });
            }
            env2.win.emit("message", {
              source: parent2,
              origin: "https://agy.host",
              data: {
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: attempt === 1 ? "2020-01-01" : LATEST_PROTOCOL_VERSION,
                  hostCapabilities: { serverTools: {} },
                  hostContext: { theme: "dark", locale: "fresh-locale" },
                },
              },
            });
          }, 5);
        }
      },
    };
    env2.win.parent = parent2;
    const app2 = App({ name: "retry-reset", version: "0.4.5" }, {}, { window: env2.win, document: env2.doc });

    let releaseStaleTheme!: () => void;
    let firstThemeCall = true;
    const delivered2: Array<{ delta: Record<string, unknown>; locale?: string }> = [];
    app2.onhostthemechanged = async () => {
      if (firstThemeCall) {
        firstThemeCall = false;
        await new Promise<void>((resolve) => {
          releaseStaleTheme = resolve;
        });
      }
    };
    app2.onhostcontextchanged = (delta, merged) => {
      delivered2.push({
        delta: delta as Record<string, unknown>,
        locale: merged.locale as string | undefined,
      });
    };

    await app2.connect({ retries: 1, retryDelayMs: 5, timeoutMs: 200 });
    assert.equal(initAttempt, 2);
    assert.equal(app2.isConnected(), true);
    assert.equal(app2.getHostContext()?.locale, "fresh-locale");

    // Deliver and complete a fresh notification on the retried connection (clears pendingHostCtxEvents)
    env2.win.emit("message", {
      source: parent2,
      origin: "https://agy.host",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { containerDimensions: { width: 380 } },
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(delivered2.length, 1);
    assert.equal(delivered2[0]?.locale, "fresh-locale");

    // Now resolve the pre-reset onhostthemechanged promise from attempt 1: must be dropped!
    releaseStaleTheme();
    await new Promise((r) => setImmediate(r));
    assert.equal(delivered2.length, 1);
    assert.equal(delivered2[0]?.locale, "fresh-locale");
    app2.close();
  });

  it("measures < 150px compact inline cards accurately when html/body min-height: 100% is present and restores inline styles", async () => {
    const env = makeFakeEnv();
    const initialIframeViewportH = 150;
    let intrinsicCardH = 78.2;
    const observedTargets: unknown[] = [];
    let roCallback: (() => void) | null = null;
    let roDisconnected = false;

    class FakeResizeObserver {
      constructor(cb: () => void) {
        roCallback = cb;
      }
      observe(target: unknown): void {
        observedTargets.push(target);
      }
      disconnect(): void {
        roDisconnected = true;
      }
    }

    const rootEl = env.doc.documentElement!;
    rootEl.style!.height = "auto";
    rootEl.style!.minHeight = "100%";
    env.doc.body!.style!.height = "";
    env.doc.body!.style!.minHeight = "100%";
    env.win.innerWidth = 520;

    // Simulate tokens.css `html, body { min-height: 100%; }` inside a 150px initial SEP-1865 inline iframe:
    // unless BOTH root and body temporarily zero minHeight alongside height="max-content", layout stays pinned >= 150px.
    rootEl.getBoundingClientRect = () => {
      const rootMinH = rootEl.style?.minHeight === "0" ? 0 : initialIframeViewportH;
      const bodyMinH = env.doc.body?.style?.minHeight === "0" ? 0 : initialIframeViewportH;
      const bodyContentH =
        env.doc.body?.style?.height === "max-content" ? intrinsicCardH : Math.max(bodyMinH, intrinsicCardH);
      const bodyBoxH = Math.max(bodyMinH, bodyContentH);
      const rootContentH = rootEl.style?.height === "max-content" ? bodyBoxH : Math.max(rootMinH, bodyBoxH);
      return { width: 520, height: Math.max(rootMinH, rootContentH) };
    };

    const sizeEvents: Array<{ width?: number; height?: number }> = [];
    const parent: BridgeTargetWindow = {
      postMessage(rawMsg: unknown) {
        const msg = rawMsg as { method?: string; id?: number; params?: { width?: number; height?: number } };
        if (msg.method === "ui/initialize") {
          setImmediate(() =>
            env.win.emit("message", {
              source: parent,
              data: {
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: LATEST_PROTOCOL_VERSION,
                  hostCapabilities: { serverTools: {} },
                  hostContext: { theme: "dark", containerDimensions: { maxHeight: 600 } },
                },
              },
            })
          );
        } else if (msg.method === "ui/notifications/size-changed" && msg.params) {
          sizeEvents.push(msg.params);
        }
      },
    };
    env.win.parent = parent;

    const app = App(
      { name: "inline-card", version: "0.4.7" },
      {},
      { window: env.win, document: env.doc, autoResize: true, ResizeObserver: FakeResizeObserver }
    );
    await app.connect();

    assert.equal(observedTargets.length, 2, "must observe both documentElement and body");
    assert.deepEqual(sizeEvents, [{ width: 520, height: 79 }]);
    assert.ok(sizeEvents[0]!.height! < 150, "compact inline card height must not stay pinned at >= 150px");
    assert.equal(rootEl.style!.height, "auto");
    assert.equal(rootEl.style!.minHeight, "100%");
    assert.equal(env.doc.body!.style!.height, "");
    assert.equal(env.doc.body!.style!.minHeight, "100%");

    // Subsequent resize shrinks card further -> emits updated < 150px height once, dedups identical re-measure
    intrinsicCardH = 68;
    roCallback!();
    roCallback!();
    assert.deepEqual(sizeEvents, [
      { width: 520, height: 79 },
      { width: 520, height: 68 },
    ]);

    app.close();
    assert.equal(roDisconnected, true);
  });
});

describe("agy-mcp-kit Panel QA Gate (guard.ts) & tokens.css", () => {
  it("passes on canonical Lucid Indigo tokens.css + valid HTML", () => {
    const html = buildValidPanelHtml();
    const report = assertPanelInvariants(html, {
      maxBytes: DEFAULT_MAX_BYTES,
      bootPlaceholder: "/*__BOOT__*/",
    });
    assert.equal(report.ok, true);
    assert.ok(report.bytes < DEFAULT_MAX_BYTES);
    assert.equal(DEFAULT_MAX_BYTES, 10 * 1024 * 1024);
    assert.equal(WARN_BYTES, 5 * 1024 * 1024);
    assert.equal(HARD_MAX_BYTES, 10 * 1024 * 1024);
    assert.equal(FAMILY_TOKENS.length, 22);
    assert.equal(DARK_BG_HEX, "#0B0D12");
    assert.equal(LIGHT_BG_HEX, "#F8FAFD");
    assert.equal(DARK_ACCENT_HEX, "#6895FF");
    assert.equal(LIGHT_ACCENT_HEX, "#2952CC");
    assert.equal(DARK_OK_HEX, "#34D399");
    assert.equal(LIGHT_OK_HEX, "#059669");
    assert.equal(TOKENS_CSS.includes("--color-background-primary"), false);
    assert.equal(TOKENS_CSS.includes("--color-text-primary"), false);
    assert.match(TOKENS_CSS, /--bd:\s*#07090DB8/i);
    assert.match(TOKENS_CSS, /--bd:\s*#0F142040/i);
    assert.match(TOKENS_CSS, /\.boot-frame\b/);
    assert.match(TOKENS_CSS, /\.boot-bar\b/);
    assert.match(TOKENS_CSS, /\.boot-dot\b/);
    assert.match(TOKENS_CSS, /--kit-max:\s*1360px\b/);
    assert.match(TOKENS_CSS, /\.kit-shell\b/);

    // <script type="module"> (including top-level await & export) MUST pass for non-blocking Frame-0 paint
    assert.equal(
      checkPanelInvariants(
        buildValidPanelHtml({
          scriptBlock: `<script type="module">/*__BOOT__*/const ok = await Promise.resolve(1); export { ok };</script>`,
        }),
        { bootPlaceholder: "/*__BOOT__*/" }
      ).ok,
      true
    );

    // Canonical Light SSR HTML (data-theme="light" + #F8FAFD + color-scheme:light + <script type="module">) MUST pass
    assert.equal(
      checkPanelInvariants(
        buildValidPanelHtml({
          htmlTag: '<html lang="zh-CN" data-theme="light" style="background:#F8FAFD;color-scheme:light">',
          metaTag: '<meta name="color-scheme" content="light">',
          bodyTag: '<body style="background:#F8FAFD">',
          scriptBlock: '<script type="module">/*__BOOT__*/const lightOk = 1;</script>',
        }),
        { bootPlaceholder: "/*__BOOT__*/" }
      ).ok,
      true
    );

    // Minified unquoted id=app / class=boot-frame and extra #app attributes MUST pass
    assert.equal(
      checkPanelInvariants(
        buildValidPanelHtml({
          appMarkup:
            '<div id=app><div class=boot-frame><div class=boot-bar><span class=boot-dot></span>Clam Guard</div></div></div>',
        })
      ).ok,
      true
    );
    assert.equal(
      checkPanelInvariants(
        buildValidPanelHtml({
          appMarkup:
            '<div id="app" class="app" data-ps="0"><div class="boot-frame"><div class="boot-bar"><span class="boot-dot"></span>Colab Deck</div></div></div>',
        })
      ).ok,
      true
    );
    // allowEmptyAppRoot: true explicitly permits legacy/minimal test HTML without .boot-frame
    assert.equal(
      checkPanelInvariants(buildValidPanelHtml({ appMarkup: '<div id="app"></div>' }), {
        allowEmptyAppRoot: true,
      }).ok,
      true
    );

    // Valid CSP where a quoted directive precedes default-src 'none' MUST pass
    const reorderedCsp = buildValidPanelHtml({
      cspTag: `<meta http-equiv="Content-Security-Policy" content="script-src 'unsafe-inline'; default-src 'none'; style-src 'unsafe-inline'">`,
    });
    assert.equal(checkPanelInvariants(reorderedCsp).ok, true);

    // Multiple <style> blocks splitting dark/light tokens AND CSS comment containing '}' inside :root MUST pass
    const splitStyles = buildValidPanelHtml({
      css: "",
    }).replace(
      "<style></style>",
      `<style>${TOKENS_CSS.slice(0, TOKENS_CSS.indexOf(":root[data-theme")).replace("--bg:", "/* } */\n  --bg:")}</style><style>${TOKENS_CSS.slice(TOKENS_CSS.indexOf(":root[data-theme"))}</style>`
    );
    assert.equal(checkPanelInvariants(splitStyles).ok, true);
  });

  it("rejects every single invariant violation cleanly", () => {
    const cases: Array<[string, string, PanelGuardOptions]> = [
      ["byte budget exceeded", buildValidPanelHtml(), { maxBytes: 100 }],
      ["multiple scripts", buildValidPanelHtml({ scriptBlock: "<script>1</script><script>2</script>" }), {}],
      ["missing CSP", buildValidPanelHtml({ cspTag: "" }), {}],
      ["CSP outside head", buildValidPanelHtml({ cspTag: "", bodyTag: '<body style="background:#0B0D12"><!-- default-src \'none\' -->' }), {}],
      ["commented-out CSP in head", buildValidPanelHtml({ cspTag: `<!-- <meta http-equiv="Content-Security-Policy" content="default-src 'none'"> -->` }), {}],
      ["loose CSP default-src 'none' *", buildValidPanelHtml({ cspTag: `<meta http-equiv="Content-Security-Policy" content="default-src 'none' *">` }), {}],
      ["external URL", buildValidPanelHtml({ scriptBlock: '<script>const u="https://user:secret@cdn.example.com/a.js?token=TOPSECRET";</script>' }), {}],
      ["wss external URL", buildValidPanelHtml({ scriptBlock: '<script>const ws="wss://evil.example.com/sock";</script>' }), {}],
      ["protocol-relative URL", buildValidPanelHtml({ bodyTag: '<body style="background:#0B0D12"><img src="//cdn.example.com/x.png">' }), {}],
      ["unquoted protocol-relative URL", buildValidPanelHtml({ bodyTag: '<body style="background:#0B0D12"><img src=//cdn.example.com/x.png>' }), {}],
      ["CSS url(//...)", buildValidPanelHtml({ css: `${TOKENS_CSS}\n.bg{background:url(//cdn.example.com/x.png)}` }), {}],
      ["missing dark html lock", buildValidPanelHtml({ htmlTag: "<html>" }), {}],
      ["wrong dark html bg lock", buildValidPanelHtml({ htmlTag: '<html lang="en" style="background:#111111;color-scheme:dark">' }), {}],
      ["missing dark meta lock", buildValidPanelHtml({ metaTag: '<meta name="color-scheme" content="dark light">' }), {}],
      ["commented dark meta lock", buildValidPanelHtml({ metaTag: '<!-- <meta name="color-scheme" content="dark"> -->' }), {}],
      ["missing dark body lock", buildValidPanelHtml({ bodyTag: "<body>" }), {}],
      ["invalid data-theme value", buildValidPanelHtml({ htmlTag: '<html data-theme="system" style="background:#0B0D12;color-scheme:dark">' }), {}],
      ["uppercase LIGHT data-theme value", buildValidPanelHtml({ htmlTag: '<html data-theme="LIGHT" style="background:#F8FAFD;color-scheme:light">', metaTag: '<meta name="color-scheme" content="light">', bodyTag: '<body style="background:#F8FAFD">' }), {}],
      ["light style without data-theme=light", buildValidPanelHtml({ htmlTag: '<html style="background:#F8FAFD;color-scheme:light">', metaTag: '<meta name="color-scheme" content="light">', bodyTag: '<body style="background:#F8FAFD">' }), {}],
      ["light data-theme with dark meta", buildValidPanelHtml({ htmlTag: '<html data-theme="light" style="background:#F8FAFD;color-scheme:light">', metaTag: '<meta name="color-scheme" content="dark">', bodyTag: '<body style="background:#F8FAFD">' }), {}],
      ["light data-theme with dark body", buildValidPanelHtml({ htmlTag: '<html data-theme="light" style="background:#F8FAFD;color-scheme:light">', metaTag: '<meta name="color-scheme" content="light">', bodyTag: '<body style="background:#0B0D12">' }), {}],
      ["unsupported script type", buildValidPanelHtml({ scriptBlock: '<script type="text/plain">const x=1;</script>' }), {}],
      ["whitespace-padded module script type", buildValidPanelHtml({ scriptBlock: '<script type=" module ">const x=1;</script>' }), {}],
      ["module script missing export", buildValidPanelHtml({ scriptBlock: '<script type="module">export { missing };</script>' }), {}],
      ["module script duplicate export default", buildValidPanelHtml({ scriptBlock: '<script type="module">export default 1; export default 2;</script>' }), {}],
      ["module script await identifier", buildValidPanelHtml({ scriptBlock: '<script type="module">const await = 1;</script>' }), {}],
      ["module script top-level return", buildValidPanelHtml({ scriptBlock: '<script type="module">await Promise.resolve(1); return 2;</script>' }), {}],
      ["prefers-color-scheme", buildValidPanelHtml({ css: `${TOKENS_CSS}\n@media(prefers-color-scheme:light){body{color:#000}}` }), {}],
      ["opacity:0 keyframe", buildValidPanelHtml({ css: `${TOKENS_CSS}\n@keyframes fade{from{opacity:0}to{opacity:1}}` }), {}],
      ["webkit opacity:0% !important keyframe", buildValidPanelHtml({ css: `${TOKENS_CSS}\n@-webkit-keyframes fade{0%{opacity:0% !important}100%{opacity:1}}` }), {}],
      ["innerHTML assignment", buildValidPanelHtml({ scriptBlock: "<script>el.innerHTML='x';</script>" }), {}],
      ["innerHTML += assignment", buildValidPanelHtml({ scriptBlock: "<script>el.innerHTML+='x';</script>" }), {}],
      ["bracket innerHTML assignment", buildValidPanelHtml({ scriptBlock: `<script>el["innerHTML"]='x';</script>` }), {}],
      ["outerHTML assignment", buildValidPanelHtml({ scriptBlock: "<script>el.outerHTML='x';</script>" }), {}],
      ["insertAdjacentHTML sink", buildValidPanelHtml({ scriptBlock: "<script>el.insertAdjacentHTML('beforeend','x');</script>" }), {}],
      ["createContextualFragment sink", buildValidPanelHtml({ scriptBlock: "<script>r.createContextualFragment('<p>x</p>');</script>" }), {}],
      ["parseFromString sink", buildValidPanelHtml({ scriptBlock: "<script>p.parseFromString('<p>x</p>','text/html');</script>" }), {}],
      ["top-level return syntax error", buildValidPanelHtml({ scriptBlock: "<script>return 1;</script>" }), {}],
      ["--buncss-* leakage", buildValidPanelHtml({ css: `${TOKENS_CSS}\n.x{--buncss-foo:1}` }), {}],
      ["wrong dark --ac color", buildValidPanelHtml({ css: TOKENS_CSS.replace("#6895FF", "#3B82F6") }), {}],
      ["wrong light --ac color", buildValidPanelHtml({ css: TOKENS_CSS.replace("#2952CC", "#1D4ED8") }), {}],
      ["wrong light --ok color", buildValidPanelHtml({ css: TOKENS_CSS.replace("#059669", "#16A34A") }), {}],
      ["missing family token", buildValidPanelHtml({ css: TOKENS_CSS.replace("--s3: #E4EAF4;", "") }), {}],
      ["commented-out family token", buildValidPanelHtml({ css: TOKENS_CSS.replace("--s3: #E4EAF4;", "/* --s3: #E4EAF4; */") }), {}],
      ["missing reduced motion", buildValidPanelHtml({ css: TOKENS_CSS.replace(/prefers-reduced-motion/g, "x-motion") }), {}],
      ["commented-out reduced motion", buildValidPanelHtml({ css: TOKENS_CSS.replace(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*$/i, "/* @media (prefers-reduced-motion: reduce) {} */") }), {}],
      ["host --color-background-primary on html/body CSS", buildValidPanelHtml({ css: `${TOKENS_CSS}\nhtml, body { background: var(--color-background-primary, var(--bg)); }` }), {}],
      ["host --color-background-primary on :root CSS", buildValidPanelHtml({ css: `${TOKENS_CSS}\n:root { background: var(--color-background-primary, var(--bg)); }` }), {}],
      ["host --color-background-primary on body inline style", buildValidPanelHtml({ bodyTag: '<body style="background:#0B0D12;background-color:var(--color-background-primary,#0B0D12)">' }), {}],
      ["missing #app root", buildValidPanelHtml({ appMarkup: "<main>Panel</main>" }), {}],
      ["empty #app root without boot-frame", buildValidPanelHtml({ appMarkup: '<div id="app"></div>' }), {}],
      ["hyphenated non-exact not-boot-frame class", buildValidPanelHtml({ appMarkup: '<div id="app"><div class="not-boot-frame">x</div></div>' }), {}],
      ["commented-out boot-frame inside #app", buildValidPanelHtml({ appMarkup: '<div id="app"><!-- <div class="boot-frame">x</div> --></div>' }), {}],
      ["boot-frame outside empty #app", buildValidPanelHtml({ appMarkup: '<div id="app"></div><div class="boot-frame">outside</div>' }), {}],
      ["boot-frame only inside script string", buildValidPanelHtml({ appMarkup: '<div id="app"></div>', scriptBlock: `<script>const s='<div class="boot-frame">x</div>';</script>` }), {}],
    ];

    for (const [label, html, opts] of cases) {
      const res = checkPanelInvariants(html, opts);
      assert.equal(res.ok, false, `expected guard failure for: ${label}`);
      if (label === "external URL") {
        assert.equal(res.errors.join(" ").includes("TOPSECRET"), false, "URL query secrets must be redacted");
        assert.equal(res.errors.join(" ").includes("user:secret"), false, "URL userinfo must be redacted");
      }
      assert.throws(() => assertPanelInvariants(html, opts), /Panel invariant gate failed/, label);
    }

    // Explicit warn threshold vs hard threshold + default 10 MiB SEP-1865 limit
    const warnPad = "a".repeat(8_000 - Buffer.byteLength(buildValidPanelHtml(), "utf8"));
    const warnRes = checkPanelInvariants(
      buildValidPanelHtml({ bodyTag: `<body style="background:#0B0D12"><p>${warnPad}</p>` }),
      { warnBytes: 7_500, maxBytes: 12_000, hardMaxBytes: 12_000 }
    );
    assert.equal(warnRes.ok, true);
    assert.equal(warnRes.warnings.length, 1);
    const overPad = "a".repeat(12_200 - Buffer.byteLength(buildValidPanelHtml(), "utf8"));
    const overRes = checkPanelInvariants(
      buildValidPanelHtml({ bodyTag: `<body style="background:#0B0D12"><p>${overPad}</p>` }),
      { warnBytes: 7_500, maxBytes: 12_000, hardMaxBytes: 12_000 }
    );
    assert.equal(overRes.ok, false);
    assert.match(overRes.errors[0], /hard size gate exceeded/);

    const above64KRes = checkPanelInvariants(
      buildValidPanelHtml({
        bodyTag: `<body style="background:#0B0D12"><p>${"a".repeat(80_000)}</p>`,
      })
    );
    assert.equal(above64KRes.ok, true, "80 KiB panel must pass default 10 MiB SEP-1865 limit");
    assert.equal(above64KRes.warnings.length, 0);

    // CLI unknown --* flags must fail closed with exit code 2
    const guardPath = path.join(REPO_ROOT, "panel", "guard.ts");
    let exitCode = 0;
    try {
      execFileSync(process.execPath, [guardPath, "--unknown-flag", "dummy.html"], { stdio: "pipe" });
    } catch (err) {
      exitCode = (err as { status?: number }).status ?? 1;
    }
    assert.equal(exitCode, 2, "guard.ts CLI must exit 2 on unknown --* flags");
  });

  it("enforces 1:1 i18n key + placeholder parity and zero stray CJK in EN UI copy with remediation errors", () => {
    const validEn = {
      title: "Panel Kit",
      stats: { summary: "{count} active of {total}", empty: "Nothing running" },
    };
    const validZh = {
      title: "面板套件",
      stats: { summary: "共 {total} 项，活跃 {count} 项", empty: "暂无运行项" },
    };

    const okParity = assertI18nParity(validEn, validZh);
    assert.equal(okParity.ok, true);
    assert.equal(okParity.checkedKeys, 3);
    assert.equal(assertEnNoCjk(validEn).ok, true);

    // Missing zh key
    const missingZh = checkI18nParity(validEn, { title: "面板套件", stats: { summary: "{count}/{total}" } });
    assert.equal(missingZh.ok, false);
    assert.match(missingZh.errors[0], /Missing zh translation for key "stats\.empty".*add "stats\.empty"/);

    // Extra zh key
    const extraZh = checkI18nParity(validEn, {
      ...validZh,
      extraHint: "多余文案",
    });
    assert.equal(extraZh.ok, false);
    assert.match(extraZh.errors[0], /Extra zh translation key "extraHint".*remove the stale zh key/);

    // Placeholder mismatch (including repeated count mismatch)
    const badPlaceholder = checkI18nParity(validEn, {
      title: "面板套件",
      stats: { summary: "{count} 项，共 {count} 项", empty: "暂无运行项" },
    });
    assert.equal(badPlaceholder.ok, false);
    assert.match(badPlaceholder.errors[0], /Placeholder mismatch for i18n key "stats\.summary"/);
    assert.match(badPlaceholder.errors[0], /keep identical \{placeholder\} tokens/);

    // Asymmetric empty string
    const emptyZh = checkI18nParity(validEn, {
      title: "面板套件",
      stats: { summary: "{count} / {total}", empty: "   " },
    });
    assert.equal(emptyZh.ok, false);
    assert.match(emptyZh.errors[0], /Empty zh translation for key "stats\.empty"/);

    // Non-object input fails closed
    const invalidInput = checkI18nParity(null as unknown as I18nMap, validZh);
    assert.equal(invalidInput.ok, false);
    assert.match(invalidInput.errors[0], /Invalid en translation map/);

    // Stray CJK characters and CJK punctuation in EN UI copy
    const cjkLeak = checkEnNoCjk({
      okBtn: "Save",
      badTitle: "Context Radar 状态",
      badPunct: "Refresh：auto",
      langToggle: "中文",
    });
    assert.equal(cjkLeak.ok, false);
    assert.equal(cjkLeak.errors.length, 3);
    assert.match(cjkLeak.errors[0], /Stray CJK character\(s\) \[状态\] in EN copy for key "badTitle"/);
    assert.match(cjkLeak.errors[1], /Stray CJK character\(s\) \[：\] in EN copy for key "badPunct"/);

    // allowKeys permits an explicit language switcher label while still catching leaks elsewhere
    const allowedReport = checkEnNoCjk(
      { okBtn: "Save", langToggle: "中文" },
      { allowKeys: ["langToggle"] }
    );
    assert.equal(allowedReport.ok, true);
    assert.throws(
      () => assertI18nParity({ a: "Hi" }, {}),
      /i18n parity gate failed/
    );
    assert.throws(
      () => assertEnNoCjk({ a: "Hello 世界" }),
      /EN no-CJK gate failed/
    );
  });

  it("detects unserialized parallel Promise.all / Promise.allSettled RPC bursts while preserving backward compatibility", () => {
    // 1. Sequential await & non-RPC Promise.all pass cleanly
    const cleanSource = `
      // Promise.all([bridge.callServerTool({ name: "commented" })])
      /* Promise.allSettled([host.callTool("block_comment", {})]) */
      const docHint = "avoid Promise.all([host.callTool('str', {})])";
      const tplHint = \`plain text Promise.allSettled([bridge.callServerTool({})]) \${1 + 2}\`;
      const ratio = width / height;
      const re = /Promise\\.all\\(\\[host\\.callTool\\(\\)\\]\\)/g;
      const callQueued = (name: string, args: Record<string, unknown>) =>
        enqueueRpc(() => bridge.callServerTool({ name, arguments: args }));
      async function fetchDatasets(cid: string) {
        const turns = await host.callTool("turns", { cid, limit: 24 });
        const hotspots = await host.callTool("hotspots", { cid, top_k: 5 });
        const [decodedA, decodedB] = await Promise.all([decodeFrame(turns), decodeFrame(hotspots)]);
        const [qA, qB] = await Promise.all([callQueued("a", {}), callQueued("b", {})]);
        return [decodedA, decodedB, qA, qB];
      }
    `;
    const okRes = assertRpcSerialization(cleanSource, { fileName: "context-view.ts" });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.violations.length, 0);

    // 2. Direct Promise.allSettled([host.callTool(...), host.callTool(...)]) burst fails with exact line & combinator
    const settledBurst = [
      "async function fetchOverviewDatasets(cid: string) {",
      "  const [tSettled, hSettled] = await Promise.allSettled([",
      '    host.callTool("turns", { cid, limit: 24 }),',
      '    host.callTool("hotspots", { cid, top_k: 5 }),',
      "  ]);",
      "  return [tSettled, hSettled];",
      "}",
    ].join("\n");
    const settledRes = checkRpcSerialization(settledBurst, { fileName: "panel/context-view.ts" });
    assert.equal(settledRes.ok, false);
    assert.equal(settledRes.violations.length, 1);
    assert.equal(settledRes.violations[0]?.line, 2);
    assert.equal(settledRes.violations[0]?.combinator, "Promise.allSettled");
    assert.equal(settledRes.violations[0]?.method, "callTool");
    assert.match(settledRes.errors[0]!, /panel\/context-view\.ts:2.*Promise\.allSettled.*callTool/);
    assert.throws(
      () => assertRpcSerialization(settledBurst, { fileName: "panel/context-view.ts" }),
      /RPC serialization gate failed/
    );

    // 3. Direct Promise.all<T>(items.map(...)) + object type args + template ${...} bursts fail, while singleton passes
    const mapAndTplBurst = `
      const a = await Promise.all<[{ id: string }]>(
        ids.map((id) => bridge?.callServerToolWithMetrics({ name: id, arguments: {} }))
      );
      const b = \`\${await Promise.all([
        bridge.callServerTool({ name: "x", arguments: {} }),
        bridge.callServerTool({ name: "y", arguments: {} }),
      ])}\`;
    `;
    const mapRes = checkRpcSerialization(mapAndTplBurst);
    assert.equal(mapRes.ok, false);
    assert.equal(mapRes.violations.length, 2);
    assert.equal(mapRes.violations[0]?.combinator, "Promise.all");
    assert.equal(mapRes.violations[0]?.method, "callServerToolWithMetrics");
    assert.equal(mapRes.violations[1]?.method, "callServerTool");

    const singletonRes = checkRpcSerialization(
      `const single = await Promise.all([bridge.callServerTool({ name: "x", arguments: {} })]);`
    );
    assert.equal(singletonRes.ok, true);

    // 4. Unawaited RPC Promise variables, property access, parameter/block shadowing, inline await, CR lines, regex & $rpc
    const aliasedBurst = `
      function bad(cid: string) {
        const p1 = host.callTool("turns", { cid });
        const p2 = host.callTool("hotspots", { cid });
        return Promise.allSettled([p1, p2]);
      }
      function safeShadow(cid: string) {
        const p1 = host.callTool("turns", { cid });
        if (cid) /Promise\\.all\\(\\[host\\.callTool\\(\\)\\]\\)/.test(cid);
        const data = { p1: Promise.resolve(1) };
        void Promise.all([data.p1]);
        function decode(p1: unknown) {
          return Promise.all([p1]);
        }
        {
          const p1 = Promise.resolve(1);
          void Promise.all([p1]);
        }
        void decode(1);
        return p1;
      }
    `;
    const aliasRes = checkRpcSerialization(aliasedBurst);
    assert.equal(aliasRes.ok, false);
    assert.equal(aliasRes.violations.length, 1);
    assert.equal(aliasRes.violations[0]?.combinator, "Promise.allSettled");
    assert.equal(aliasRes.violations[0]?.method, "callTool");

    // Sequential inline awaits settle in order (safe), whereas [unawaited, await] overlaps (unsafe)
    assert.equal(
      checkRpcSerialization(`await Promise.all([await host.callTool("a", {}), await host.callTool("b", {})]);`).ok,
      true
    );
    assert.equal(
      checkRpcSerialization(`await Promise.all([host.callTool("a", {}), await host.callTool("b", {})]);`).ok,
      false
    );

    // CR-only line endings stop // comments and report exact line numbers; $rpc method names are regex-escaped
    const crBurst = "// setup\rPromise.all([host.$rpc('a'), host.$rpc('b')]);";
    const crRes = checkRpcSerialization(crBurst, { methods: ["$rpc"] });
    assert.equal(crRes.ok, false);
    assert.equal(crRes.violations[0]?.line, 2);
    assert.equal(crRes.violations[0]?.method, "$rpc");

    // 5. Invalid inputs fail closed cleanly
    assert.equal(checkRpcSerialization(null as unknown as string).ok, false);
    assert.equal(checkRpcSerialization("const x = 1;", { methods: [] }).ok, false);
    assert.equal(checkRpcSerialization("const x = 1;", { methods: ["bad-name!"] }).ok, false);

    // 6. checkPanelInvariants remains 100% backward-compatible by default and enforces forbidParallelRpcBursts (even with <!-- / --> strings in JS)
    const burstHtml = buildValidPanelHtml({
      scriptBlock: `<script>const o = "<!--"; Promise.all([app.callServerTool({name:"a"}),app.callServerTool({name:"b"})]); const c = "-->";</script>`,
    });
    assert.equal(
      checkPanelInvariants(burstHtml).ok,
      true,
      "default checkPanelInvariants must stay backward-compatible when forbidParallelRpcBursts is omitted"
    );
    const strictHtmlRes = checkPanelInvariants(burstHtml, { forbidParallelRpcBursts: true });
    assert.equal(strictHtmlRes.ok, false);
    assert.match(strictHtmlRes.errors[0]!, /Unserialized parallel RPC burst at inline <script>:1/);
  });
});

describe("agy-mcp-kit Sync Tooling (scripts/sync-kit.sh)", () => {
  it("syncs kit files with MIT LICENSE, merges selective syncs without sha256 fields, and rejects path traversal/symlinks", () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "agy-kit-sync-test-"));
    try {
      const syncScript = path.join(REPO_ROOT, "scripts", "sync-kit.sh");

      // Sync selected files into temp target repo (MIT LICENSE auto-included)
      execFileSync(
        "bash",
        [syncScript, "--files", "src/test_guard.rs,panel/tokens.css,panel/guard.ts", tmpRepo],
        { cwd: REPO_ROOT, stdio: "pipe" }
      );

      assert.ok(fs.existsSync(path.join(tmpRepo, ".agy-kit-sync.json")));
      assert.ok(fs.existsSync(path.join(tmpRepo, "src/kit/test_guard.rs")));
      assert.ok(fs.existsSync(path.join(tmpRepo, "panel/kit/tokens.css")));
      assert.ok(fs.existsSync(path.join(tmpRepo, "panel/kit/guard.ts")));
      assert.ok(fs.existsSync(path.join(tmpRepo, "THIRD_PARTY_LICENSES/agy-mcp-kit-LICENSE")));

      // Selective re-sync of 1 file MUST merge (preserve previously tracked files in .agy-kit-sync.json) without sha256 fields
      execFileSync(
        "bash",
        [syncScript, "--files", "src/test_guard.rs", tmpRepo],
        { cwd: REPO_ROOT, stdio: "pipe" }
      );
      const syncMeta = JSON.parse(fs.readFileSync(path.join(tmpRepo, ".agy-kit-sync.json"), "utf8")) as {
        kitVersion: string;
        kitCommit: string;
        files: Record<string, { source: string; sha256?: string }>;
      };
      assert.ok(syncMeta.kitVersion);
      assert.ok(syncMeta.kitCommit);
      assert.ok(syncMeta.files["panel/kit/tokens.css"], "selective sync must keep previously tracked files");
      for (const entry of Object.values(syncMeta.files)) {
        assert.equal(entry.sha256, undefined, ".agy-kit-sync.json must not emit sha256 fields");
      }

      // P2-1: Passing --map against an existing selective .agy-kit-sync.json must preserve subset (not expand to all 10 files)
      execFileSync(
        "bash",
        [syncScript, "--map", "panel/guard.ts=panel/custom-guard.ts", tmpRepo],
        { cwd: REPO_ROOT, stdio: "pipe" }
      );
      const mappedMeta = JSON.parse(fs.readFileSync(path.join(tmpRepo, ".agy-kit-sync.json"), "utf8")) as {
        files: Record<string, { source: string; sha256?: string }>;
      };
      assert.equal(Object.keys(mappedMeta.files).length, 4, "--map must preserve selective subset count");
      assert.ok(mappedMeta.files["panel/custom-guard.ts"]);
      assert.equal(mappedMeta.files["src/kit/mcp_protocol.rs"], undefined);

      // P2-1: Reject case-colliding APFS destinations
      assert.throws(
        () =>
          execFileSync(
            "bash",
            [
              syncScript,
              "--files",
              "panel/tokens.css,panel/guard.ts",
              "--map",
              "panel/tokens.css=panel/kit/item.txt",
              "--map",
              "panel/guard.ts=panel/kit/ITEM.txt",
              tmpRepo,
            ],
            { cwd: REPO_ROOT, stdio: "pipe" }
          ),
        /Command failed/
      );

      // Re-syncing updates existing files and strips legacy sha256 fields from prior metadata
      fs.appendFileSync(path.join(tmpRepo, "panel/kit/tokens.css"), "\n/* local edit */\n");
      const legacyMeta = JSON.parse(fs.readFileSync(path.join(tmpRepo, ".agy-kit-sync.json"), "utf8")) as {
        files: Record<string, { source: string; sha256?: string }>;
      };
      legacyMeta.files["panel/custom-guard.ts"].sha256 = "deadbeef";
      fs.writeFileSync(path.join(tmpRepo, ".agy-kit-sync.json"), JSON.stringify(legacyMeta, null, 2));
      execFileSync("bash", [syncScript, "--files", "panel/tokens.css", tmpRepo], { cwd: REPO_ROOT, stdio: "pipe" });
      assert.equal(
        fs.readFileSync(path.join(tmpRepo, "panel/kit/tokens.css"), "utf8").includes("local edit"),
        false,
        "plain copy/update sync must refresh target file"
      );
      const cleanedMeta = JSON.parse(fs.readFileSync(path.join(tmpRepo, ".agy-kit-sync.json"), "utf8")) as {
        files: Record<string, { source: string; sha256?: string }>;
      };
      assert.equal(cleanedMeta.files["panel/custom-guard.ts"].sha256, undefined);

      // P0: Reject path traversal via --map and via poisoned .agy-kit-sync.json
      assert.throws(
        () =>
          execFileSync(
            "bash",
            [syncScript, "--files", "src/test_guard.rs", "--map", "src/test_guard.rs=../escape.rs", tmpRepo],
            { cwd: REPO_ROOT, stdio: "pipe" }
          ),
        /Command failed/
      );
      assert.throws(
        () =>
          execFileSync(
            "bash",
            [syncScript, "--files", "src/test_guard.rs", "--map", "src/test_guard.rs=.git/hooks/pre-commit", tmpRepo],
            { cwd: REPO_ROOT, stdio: "pipe" }
          ),
        /Command failed/
      );

      // P0: Reject symlinked destination
      const outside = path.join(os.tmpdir(), `agy-kit-outside-${process.pid}.txt`);
      fs.writeFileSync(outside, "do-not-touch\n");
      try {
        fs.symlinkSync(outside, path.join(tmpRepo, "evil-link.rs"));
        assert.throws(
          () =>
            execFileSync(
              "bash",
              [syncScript, "--files", "src/test_guard.rs", "--map", "src/test_guard.rs=evil-link.rs", tmpRepo],
              { cwd: REPO_ROOT, stdio: "pipe" }
            ),
          /Command failed/
        );
        assert.equal(fs.readFileSync(outside, "utf8"), "do-not-touch\n");
      } finally {
        fs.rmSync(outside, { force: true });
      }
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("supports --panel preset and multi-repo sync in one command", () => {
    const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), "agy-kit-panel-a-"));
    const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), "agy-kit-panel-b-"));
    try {
      const syncScript = path.join(REPO_ROOT, "scripts", "sync-kit.sh");
      execFileSync("bash", [syncScript, "--panel", tmpA, tmpB], { cwd: REPO_ROOT, stdio: "pipe" });
      for (const dir of [tmpA, tmpB]) {
        assert.ok(fs.existsSync(path.join(dir, "panel/kit/tokens.css")));
        assert.ok(fs.existsSync(path.join(dir, "panel/kit/bridge.ts")));
        assert.ok(fs.existsSync(path.join(dir, "panel/kit/guard.ts")));
        assert.ok(fs.existsSync(path.join(dir, "THIRD_PARTY_LICENSES/agy-mcp-kit-LICENSE")));
        assert.equal(fs.existsSync(path.join(dir, "src/kit/mcp_protocol.rs")), false);
      }
    } finally {
      fs.rmSync(tmpA, { recursive: true, force: true });
      fs.rmSync(tmpB, { recursive: true, force: true });
    }
  });

  it("verifies byte-for-byte parity, kitVersion drift, manifest fallback, and sibling discovery in --check mode", () => {
    const tmpFull = fs.mkdtempSync(path.join(os.tmpdir(), "agy-kit-check-full-"));
    const tmpPanel = fs.mkdtempSync(path.join(os.tmpdir(), "agy-kit-check-panel-"));
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "agy-kit-check-ws-"));
    try {
      const syncScript = path.join(REPO_ROOT, "scripts", "sync-kit.sh");
      const expectedVer = (
        JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "kit-manifest.json"), "utf8")) as { version: string }
      ).version;

      execFileSync("bash", [syncScript, tmpFull], { cwd: REPO_ROOT, stdio: "pipe" });
      execFileSync("bash", [syncScript, "--panel", tmpPanel], { cwd: REPO_ROOT, stdio: "pipe" });

      // Older kitCommit with current kitVersion (e.g. after ci/docs commits on agy-mcp-kit) must pass cleanly
      const panelMetaPath = path.join(tmpPanel, ".agy-kit-sync.json");
      const panelMeta = JSON.parse(fs.readFileSync(panelMetaPath, "utf8")) as {
        kitVersion: string;
        kitCommit: string;
        files: Record<string, { source: string }>;
      };
      panelMeta.kitCommit = "0bfa748ff6259851225984d1bd29f518c8565d44";
      const savedMetaRaw = `${JSON.stringify(panelMeta, null, 2)}\n`;
      fs.writeFileSync(panelMetaPath, savedMetaRaw);

      const cleanOut = execFileSync("bash", [syncScript, "--check", tmpFull, tmpPanel], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      });
      assert.match(cleanOut, new RegExp(`verified 10 file\\(s\\) in ${path.basename(tmpFull)} \\(kitVersion ${expectedVer}\\)`));
      assert.match(cleanOut, new RegExp(`verified 4 file\\(s\\) in ${path.basename(tmpPanel)} \\(kitVersion ${expectedVer}\\)`));

      const cleanPanelOut = execFileSync("bash", [syncScript, "--check", "--panel", tmpPanel], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      });
      assert.match(cleanPanelOut, /verified 4 file\(s\)/);
      assert.equal(fs.readFileSync(panelMetaPath, "utf8"), savedMetaRaw, "--check must not mutate .agy-kit-sync.json");

      const runExpectFail = (args: string[], cwd = REPO_ROOT): { status: number; output: string } => {
        try {
          execFileSync("bash", args, { cwd, stdio: "pipe" });
          assert.fail(`Expected command to fail: bash ${args.join(" ")}`);
        } catch (err) {
          const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
          return {
            status: e.status ?? 1,
            output: `${String(e.stdout || "")}${String(e.stderr || "")}`,
          };
        }
      };

      // 1. Byte-level content drift (both length-changing and same-length single-byte mutation)
      const tokensPath = path.join(tmpPanel, "panel/kit/tokens.css");
      const origTokens = fs.readFileSync(tokensPath);
      const mutatedSameLen = Buffer.from(origTokens);
      mutatedSameLen[0] = mutatedSameLen[0] === 0x2f ? 0x2a : 0x2f;
      fs.writeFileSync(tokensPath, mutatedSameLen);
      const sameLenFail = runExpectFail([syncScript, "--check", "--panel", tmpPanel]);
      assert.equal(sameLenFail.status, 1);
      assert.match(sameLenFail.output, /panel\/kit\/tokens\.css \(<- panel\/tokens\.css\): byte drift/);

      fs.writeFileSync(tokensPath, Buffer.concat([origTokens, Buffer.from("\n/* drift */\n")]));
      const lenFail = runExpectFail([syncScript, "--check", tmpPanel]);
      assert.equal(lenFail.status, 1);
      assert.match(lenFail.output, /panel\/kit\/tokens\.css \(<- panel\/tokens\.css\): byte drift \(\d+ B != expected \d+ B\)/);
      fs.writeFileSync(tokensPath, origTokens);

      // 2. Missing synced file
      const bridgePath = path.join(tmpPanel, "panel/kit/bridge.ts");
      const origBridge = fs.readFileSync(bridgePath);
      fs.rmSync(bridgePath);
      const missingFail = runExpectFail([syncScript, "--check", tmpPanel]);
      assert.equal(missingFail.status, 1);
      assert.match(missingFail.output, /panel\/kit\/bridge\.ts \(<- panel\/bridge\.ts\): missing file/);
      fs.writeFileSync(bridgePath, origBridge);

      // 3. .agy-kit-sync.json kitVersion drift when all files match byte-for-byte
      const staleMeta = { ...panelMeta, kitVersion: "0.0.1" };
      fs.writeFileSync(panelMetaPath, `${JSON.stringify(staleMeta, null, 2)}\n`);
      const verFail = runExpectFail([syncScript, "--check", tmpPanel]);
      assert.equal(verFail.status, 1);
      assert.match(verFail.output, new RegExp(`\\.agy-kit-sync\\.json: kitVersion drift \\(0\\.0\\.1 != ${expectedVer}\\)`));

      // 4. Missing .agy-kit-sync.json falls back to manifest / --panel mapping and reports missing metadata + missing files
      fs.rmSync(panelMetaPath);
      fs.rmSync(bridgePath);
      const noMetaPanelFail = runExpectFail([syncScript, "--check", "--panel", tmpPanel]);
      assert.equal(noMetaPanelFail.status, 1);
      assert.match(noMetaPanelFail.output, /\.agy-kit-sync\.json: missing sync metadata/);
      assert.match(noMetaPanelFail.output, /panel\/kit\/bridge\.ts \(<- panel\/bridge\.ts\): missing file/);

      // 5. Bare `sync-kit.sh --check` sibling auto-discovery in an isolated workspace
      const wsKit = path.join(tmpWs, "agy-mcp-kit");
      for (const rel of [
        "Cargo.toml",
        "kit-manifest.json",
        "LICENSE",
        "scripts/sync-kit.sh",
        "scripts/check_sanitized.sh",
        ".github/sanitize-patterns.txt",
        "src/mcp_protocol.rs",
        "src/swr_cache.rs",
        "src/html_boot.rs",
        "src/test_guard.rs",
        "panel/tokens.css",
        "panel/bridge.ts",
        "panel/guard.ts",
      ]) {
        const dst = path.join(wsKit, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(path.join(REPO_ROOT, rel), dst);
      }
      const wsSyncScript = path.join(wsKit, "scripts", "sync-kit.sh");

      // Zero siblings -> fails closed with exit code 2
      const emptyWsFail = runExpectFail([wsSyncScript, "--check"], wsKit);
      assert.equal(emptyWsFail.status, 2);
      assert.match(emptyWsFail.output, /no sibling plugin checkouts found/);

      // Populate sibling plugin dirs (both local plugin-name and GitHub slug conventions)
      const wsDeck = path.join(tmpWs, "agy-deck");
      const wsRadar = path.join(tmpWs, "context-radar-mcp");
      const wsClamSlug = path.join(tmpWs, "clam-guard");
      fs.mkdirSync(wsDeck);
      fs.mkdirSync(wsRadar);
      fs.mkdirSync(wsClamSlug);
      execFileSync("bash", [wsSyncScript, wsDeck], { cwd: wsKit, stdio: "pipe" });
      execFileSync("bash", [wsSyncScript, "--panel", wsRadar, wsClamSlug], { cwd: wsKit, stdio: "pipe" });

      const wsCleanOut = execFileSync("bash", [wsSyncScript, "--check"], { cwd: wsKit, encoding: "utf8" });
      assert.match(wsCleanOut, /verified 10 file\(s\) in agy-deck/);
      assert.match(wsCleanOut, /verified 4 file\(s\) in context-radar-mcp/);
      assert.match(wsCleanOut, /verified 4 file\(s\) in clam-guard/);

      // Drift in agy-deck must still check remaining siblings in the same pass before exiting 1
      const deckMetaPath = path.join(wsDeck, ".agy-kit-sync.json");
      const deckMeta = JSON.parse(fs.readFileSync(deckMetaPath, "utf8")) as {
        kitVersion: string;
        files: Record<string, { source: string }>;
      };
      // Duplicate tracked destinations sharing one source must all be checked
      deckMeta.files["panel/kit/bridge-copy.ts"] = { source: "panel/bridge.ts" };
      deckMeta.kitVersion = "0.4.7";
      fs.writeFileSync(deckMetaPath, `${JSON.stringify(deckMeta, null, 2)}\n`);
      const wsDriftRes = runExpectFail([wsSyncScript, "--check"], wsKit);
      assert.equal(wsDriftRes.status, 1);
      assert.match(wsDriftRes.output, new RegExp(`agy-deck/\\.agy-kit-sync\\.json: kitVersion drift \\(0\\.4\\.7 != ${expectedVer}\\)`));
      assert.match(wsDriftRes.output, /agy-deck\/panel\/kit\/bridge-copy\.ts \(<- panel\/bridge\.ts\): missing file/);
      assert.match(wsDriftRes.output, /verified 4 file\(s\) in context-radar-mcp/);
      assert.match(wsDriftRes.output, /verified 4 file\(s\) in clam-guard/);
    } finally {
      fs.rmSync(tmpFull, { recursive: true, force: true });
      fs.rmSync(tmpPanel, { recursive: true, force: true });
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  it("check_sanitized.sh scans working tree and staged index, redacts secrets, and fails closed", () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "agy-kit-sanitize-test-"));
    try {
      const syncScript = path.join(REPO_ROOT, "scripts", "sync-kit.sh");
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: tmpRepo });
      execFileSync(
        "bash",
        [syncScript, "--files", "scripts/check_sanitized.sh,.github/sanitize-patterns.txt", tmpRepo],
        { cwd: REPO_ROOT, stdio: "pipe" }
      );
      execFileSync("git", ["add", "."], { cwd: tmpRepo });
      execFileSync("bash", ["scripts/check_sanitized.sh"], { cwd: tmpRepo, stdio: "pipe" });

      // Inject a synthetic token pattern into staged index ONLY (then clear working tree copy)
      const fakeSecret = ["ghp", "_"].join("") + "9".repeat(36);
      fs.writeFileSync(path.join(tmpRepo, "leak.txt"), `token=${fakeSecret}\n`);
      execFileSync("git", ["add", "leak.txt"], { cwd: tmpRepo });
      fs.writeFileSync(path.join(tmpRepo, "leak.txt"), "clean-in-worktree\n");

      let stderr = "";
      let failed = false;
      try {
        execFileSync("bash", ["scripts/check_sanitized.sh"], { cwd: tmpRepo, stdio: "pipe" });
      } catch (err) {
        failed = true;
        const execErr = err as { stderr?: Buffer | string; stdout?: Buffer | string };
        stderr = String(execErr.stderr || "") + String(execErr.stdout || "");
      }
      assert.equal(failed, true, "check_sanitized.sh must catch staged-only secret");
      assert.ok(stderr.includes("leak.txt:1"), "must report file:line");
      assert.equal(stderr.includes(fakeSecret), false, "must NEVER echo secret content");

      // P2-3: Catches expanded /Users/<user>/Code path AND handles filenames containing colons cleanly
      execFileSync("git", ["rm", "-qf", "leak.txt"], { cwd: tmpRepo });
      const fakeLocalPath = ["/", "Users", "/alice/", "Code", "/secret-project"].join("");
      fs.writeFileSync(path.join(tmpRepo, "a:b.txt"), `root=${fakeLocalPath}\n`);
      execFileSync("git", ["add", "a:b.txt"], { cwd: tmpRepo });
      let colonErr = "";
      let colonFailed = false;
      try {
        execFileSync("bash", ["scripts/check_sanitized.sh"], { cwd: tmpRepo, stdio: "pipe" });
      } catch (err) {
        colonFailed = true;
        const execErr = err as { stderr?: Buffer | string; stdout?: Buffer | string };
        colonErr = String(execErr.stderr || "") + String(execErr.stdout || "");
      }
      assert.equal(colonFailed, true, "check_sanitized.sh must catch /Users/<user>/Code path");
      assert.ok(colonErr.includes("a:b.txt:1"), "must report full filename with colon + line number");

      // Missing patterns file -> fails closed with exit code 2
      fs.rmSync(path.join(tmpRepo, ".github/sanitize-patterns.txt"));
      assert.throws(
        () => execFileSync("bash", ["scripts/check_sanitized.sh"], { cwd: tmpRepo, stdio: "pipe" }),
        /Command failed/
      );
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("bridge syncHostContext resolves merged colorScheme on theme=system delta and drops stale async hostcontext callbacks", async () => {
    const env = makeFakeEnv();
    const parent: BridgeTargetWindow = {
      postMessage(rawMsg: unknown, origin: string) {
        const msg = rawMsg as { method?: string; id?: number };
        env.sentToParent.push({ msg: msg as Record<string, unknown>, origin });
        if (msg.method === "ui/initialize") {
          setImmediate(() =>
            env.win.emit("message", {
              source: parent,
              origin: "https://host.example",
              data: {
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: LATEST_PROTOCOL_VERSION,
                  hostCapabilities: { serverTools: {} },
                  hostContext: { theme: "dark", colorScheme: "light", locale: "en" },
                },
              },
            })
          );
        }
      },
    };
    env.win.parent = parent;
    env.win.getComputedStyle = () => ({
      getPropertyValue: (name: string) => (name === "--color-background-primary" ? "#0B0D12" : ""),
    });
    const app = App({ name: "ctx-seq", version: "0.4.4" }, {}, { window: env.win, document: env.doc });
    const ctxEvents: string[] = [];
    let releaseFirstTheme!: () => void;
    let themeCall = 0;
    app.onhostthemechanged = async () => {
      themeCall += 1;
      if (themeCall === 2) {
        await new Promise<void>((r) => {
          releaseFirstTheme = r;
        });
      }
    };
    app.onhostcontextchanged = (_delta, fullCtx) => {
      ctxEvents.push(`${String(fullCtx?.locale)}:${String(fullCtx?.theme)}`);
    };

    await app.connect();
    assert.equal(app.getResolvedHostTheme(), "dark");

    // 1. Delta theme:"system" clears explicit theme -> must resolve merged colorScheme:"light" instead of keeping stale "dark"
    env.win.emit("message", {
      source: parent,
      origin: "https://host.example",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "system" },
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(app.getResolvedHostTheme(), "light");

    // 2. While first onhostthemechanged is suspended, newer locale update arrives -> stale #1 must NOT fire onhostcontextchanged
    env.win.emit("message", {
      source: parent,
      origin: "https://host.example",
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { locale: "zh-CN", theme: "dark" },
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    releaseFirstTheme();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(ctxEvents, ["zh-CN:dark"]);

    // 3. Same-theme delta while onhostthemechanged is suspended must also drop stale callback
    let releaseThirdTheme!: () => void;
    app.onhostthemechanged = async () => {
      await new Promise<void>((r) => {
        releaseThirdTheme = r;
      });
    };
    env.win.emit("message", {
      source: parent,
      origin: "https://host.example",
      data: { jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme: "light", locale: "en" } },
    });
    await new Promise((r) => setTimeout(r, 10));
    env.win.emit("message", {
      source: parent,
      origin: "https://host.example",
      data: { jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme: "light", locale: "fr" } },
    });
    await new Promise((r) => setTimeout(r, 10));
    releaseThirdTheme();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(ctxEvents, ["zh-CN:dark", "fr:light"]);
    app.close();
  });

  it("recovers fast from pre-load and async-host dropped ui/initialize probes without waiting for timeoutMs, tolerates late id:1 replies, and cleans up on close()", async () => {
    // 1. Pre-load dropped ui/initialize recovers immediately after window "load" (not 5_000ms timeout)
    const env1 = makeFakeEnv();
    (env1.doc as { readyState?: string }).readyState = "interactive";
    let hostListening1 = false;
    const initIds1: number[] = [];
    const notifs1: string[] = [];
    const parent1: BridgeTargetWindow = {
      postMessage(rawMsg: unknown) {
        const msg = rawMsg as { method?: string; id?: number };
        if (msg.method === "ui/initialize") {
          initIds1.push(Number(msg.id));
          if (!hostListening1) return; // dropped pre-load
          setImmediate(() =>
            env1.win.emit("message", {
              source: parent1,
              origin: "https://web.antigravity.example",
              data: {
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: LATEST_PROTOCOL_VERSION,
                  hostCapabilities: { serverTools: {} },
                  hostContext: { theme: "dark" },
                },
              },
            })
          );
        } else if (typeof msg.method === "string") {
          notifs1.push(msg.method);
        }
      },
    };
    env1.win.parent = parent1;
    const app1 = App({ name: "web-race-1", version: "0.5.1" }, {}, { window: env1.win, document: env1.doc });
    const t0 = Date.now();
    const p1 = app1.connect({ retries: 2, retryDelayMs: 150, timeoutMs: 5_000 });
    assert.equal(initIds1.length, 1, "initial ui/initialize sent immediately");
    // Host attaches its iframe message listener when iframe load completes
    hostListening1 = true;
    (env1.doc as { readyState?: string }).readyState = "complete";
    env1.win.emit("load", {});
    await p1;
    assert.ok(Date.now() - t0 < 500, "must recover on load instead of stalling 5_000ms");
    assert.equal(initIds1.length, 2);
    assert.deepEqual(notifs1, ["ui/notifications/initialized"]);
    assert.equal(app1.isConnected(), true);
    app1.close();

    // 2. Post-load async host recovers via progressive non-destructive timer probe
    const env2 = makeFakeEnv();
    (env2.doc as { readyState?: string }).readyState = "complete";
    let hostListening2 = false;
    const initIds2: number[] = [];
    const parent2: BridgeTargetWindow = {
      postMessage(rawMsg: unknown) {
        const msg = rawMsg as { method?: string; id?: number };
        if (msg.method === "ui/initialize") {
          initIds2.push(Number(msg.id));
          if (!hostListening2) return;
          setImmediate(() =>
            env2.win.emit("message", {
              source: parent2,
              origin: "https://web.antigravity.example",
              data: {
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: LATEST_PROTOCOL_VERSION,
                  hostCapabilities: { serverTools: {} },
                },
              },
            })
          );
        }
      },
    };
    env2.win.parent = parent2;
    const app2 = App({ name: "web-race-2", version: "0.5.1" }, {}, { window: env2.win, document: env2.doc });
    const t2 = Date.now();
    const p2 = app2.connect({ retries: 0, timeoutMs: 5_000, initProbeDelaysMs: [25, 80] });
    setTimeout(() => {
      hostListening2 = true;
    }, 10);
    await p2;
    assert.ok(Date.now() - t2 < 400, "must recover on fast timer probe instead of stalling 5_000ms");
    assert.equal(initIds2.length, 2);
    assert.equal(app2.isConnected(), true);
    app2.close();

    // 3. Slow host replying to id:1 AFTER probe id:2 was sent resolves cleanly with one initialized notif
    const env3 = makeFakeEnv();
    const seenIds3: number[] = [];
    const notifs3: string[] = [];
    const parent3: BridgeTargetWindow = {
      postMessage(rawMsg: unknown) {
        const msg = rawMsg as { method?: string; id?: number };
        if (msg.method === "ui/initialize") {
          seenIds3.push(Number(msg.id));
          if (seenIds3.length === 2) {
            const firstId = seenIds3[0];
            const secondId = seenIds3[1];
            // Reply to first id first, then also emit a late duplicate reply to second id
            setImmediate(() => {
              env3.win.emit("message", {
                source: parent3,
                origin: "https://slow.host.example",
                data: {
                  jsonrpc: "2.0",
                  id: firstId,
                  result: {
                    protocolVersion: LATEST_PROTOCOL_VERSION,
                    hostCapabilities: { serverTools: {} },
                    hostContext: { theme: "dark" },
                  },
                },
              });
              env3.win.emit("message", {
                source: parent3,
                origin: "https://slow.host.example",
                data: {
                  jsonrpc: "2.0",
                  id: secondId,
                  result: {
                    protocolVersion: LATEST_PROTOCOL_VERSION,
                    hostCapabilities: { serverTools: {} },
                    hostContext: { theme: "light" },
                  },
                },
              });
            });
          }
        } else if (typeof msg.method === "string") {
          notifs3.push(msg.method);
        }
      },
    };
    env3.win.parent = parent3;
    const app3 = App({ name: "slow-host-3", version: "0.5.1" }, {}, { window: env3.win, document: env3.doc });
    await app3.connect({ timeoutMs: 2_000, initProbeDelaysMs: [15, 60] });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(seenIds3.length, 2);
    assert.deepEqual(notifs3, ["ui/notifications/initialized"]);
    assert.equal(app3.getHostContext()?.theme, "dark", "late duplicate probe reply must be ignored");
    app3.close();

    // 4. close() cancels pending load listener and all probe timers cleanly
    const env4 = makeFakeEnv();
    (env4.doc as { readyState?: string }).readyState = "interactive";
    let initCount4 = 0;
    const parent4: BridgeTargetWindow = {
      postMessage(rawMsg: unknown) {
        const msg = rawMsg as { method?: string };
        if (msg.method === "ui/initialize") initCount4 += 1;
      },
    };
    env4.win.parent = parent4;
    const app4 = App({ name: "close-probe-4", version: "0.5.1" }, {}, { window: env4.win, document: env4.doc });
    const p4 = app4.connect({ timeoutMs: 5_000, initProbeDelaysMs: [15, 35] });
    app4.close();
    await assert.rejects(() => p4, /Closed/);
    env4.win.emit("load", {});
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(initCount4, 1, "close() must cancel load listener and all probe timers");
  });

  it("panel sources contain zero outbound network primitives", () => {
    const panelDir = new URL("..", import.meta.url);
    for (const file of ["bridge.ts", "guard.ts"]) {
      const src = fs.readFileSync(new URL(file, panelDir), "utf8");
      for (const forbidden of [/\bfetch\s*\(/, /\bXMLHttpRequest\b/, /\bWebSocket\b/, /\bEventSource\b/]) {
        assert.doesNotMatch(src, forbidden, `panel/${file} must not use outbound network primitive ${forbidden}`);
      }
    }
  });
});
