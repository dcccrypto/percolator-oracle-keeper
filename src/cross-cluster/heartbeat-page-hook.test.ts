/**
 * Dead-man heartbeat (heartbeat.ts), the paging hook (page-hook.ts), their wiring into the AlertSink and /heartbeat,
 * and the push-to-land / CU stats (push-latency.ts). Everything here is local: the page hook only writes a temp file or
 * runs a temp script; nothing is sent anywhere.
 *
 * Run with: node --import tsx/esm --test src/cross-cluster/heartbeat-page-hook.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeadmanWatch, deadmanAlerts, evaluateHeartbeat, heartbeatConfigFromEnv, type HeartbeatConfig, type HeartbeatInput } from "./heartbeat.ts";
import { PAGE_QUEUE_CAP, PageHook, describePageHook, pageHookConfigFromEnv } from "./page-hook.ts";
import { AlertSink, DEFAULT_THRESHOLDS, type Alert } from "./alerting.ts";
import { heartbeatInputOf, makeHealthHandler } from "./keeper-loop.ts";
import { createWalletBalanceState } from "./wallet-balance-guard.ts";
import { SampleWindow, pushLatency, pushLatencyHealthFields, recordPushCu, recordPushLanded, resetPushLatency } from "./push-latency.ts";

const CFG: HeartbeatConfig = { maxCycleAgeMs: 60_000, maxPushAgeMs: 600_000, graceMs: 180_000, checkMs: 15_000 };
const T0 = 1_000_000_000;
const inp = (o: Partial<HeartbeatInput> = {}): HeartbeatInput => ({
  nowMs: T0 + 1_000_000, startedAt: T0, lastCycleAt: T0 + 1_000_000 - 3_000, lastSuccessfulPushAt: T0 + 1_000_000 - 3_000,
  dryRun: false, pushableMarkets: 5, ...o,
});

describe("heartbeat config", () => {
  it("defaults: cycle max(60 s, 20 x interval), push 10 min, grace 3 min, check 15 s", () => {
    assert.deepEqual(heartbeatConfigFromEnv({}, 3_000), { maxCycleAgeMs: 60_000, maxPushAgeMs: 600_000, graceMs: 180_000, checkMs: 15_000 });
    assert.equal(heartbeatConfigFromEnv({}, 10_000).maxCycleAgeMs, 200_000);
  });
  it("env overrides; push 0 = not required; garbage refuses", () => {
    const c = heartbeatConfigFromEnv({ KEEPER_HEARTBEAT_MAX_CYCLE_AGE_MS: "90000", KEEPER_HEARTBEAT_MAX_PUSH_AGE_MS: "0", KEEPER_HEARTBEAT_GRACE_MS: "0", KEEPER_HEARTBEAT_CHECK_MS: " 5000 " }, 3_000);
    assert.deepEqual(c, { maxCycleAgeMs: 90_000, maxPushAgeMs: 0, graceMs: 0, checkMs: 5_000 });
    for (const [k, v] of [["KEEPER_HEARTBEAT_MAX_CYCLE_AGE_MS", "0"], ["KEEPER_HEARTBEAT_MAX_CYCLE_AGE_MS", "1e5"], ["KEEPER_HEARTBEAT_MAX_PUSH_AGE_MS", "-1"], ["KEEPER_HEARTBEAT_CHECK_MS", "0x10"], ["KEEPER_HEARTBEAT_GRACE_MS", "abc"]]) {
      assert.throws(() => heartbeatConfigFromEnv({ [k]: v }, 3_000), new RegExp(k), `${k}=${v}`);
    }
  });
});

describe("evaluateHeartbeat", () => {
  it("fresh cycle and push: alive", () => {
    const v = evaluateHeartbeat(inp(), CFG, "hostA");
    assert.equal(v.alive, true);
    assert.deepEqual(v.reasons, []);
    assert.deepEqual(v.body, { alive: true, uptimeSec: 1000, lastCycleAgoSec: 3, lastPushAgoSec: 3, pushRequired: true, reasons: [], instance: "hostA" });
  });
  it("cycle older than the max: dead, at the boundary still alive", () => {
    assert.equal(evaluateHeartbeat(inp({ lastCycleAt: T0 + 1_000_000 - 60_000 }), CFG).alive, true);
    const v = evaluateHeartbeat(inp({ lastCycleAt: T0 + 1_000_000 - 60_001 }), CFG);
    assert.equal(v.alive, false);
    assert.match(v.reasons[0], /last cycle 60s ago \(max 60s\)/);
  });
  it("no push for longer than the max with pushable markets: dead", () => {
    const v = evaluateHeartbeat(inp({ lastSuccessfulPushAt: T0 + 1_000_000 - 600_001 }), CFG);
    assert.equal(v.alive, false);
    assert.match(v.reasons[0], /last push 600s ago \(max 600s, 5 pushable market\(s\)\)/);
  });
  it("no push required: dry-run, no pushable markets, or KEEPER_HEARTBEAT_MAX_PUSH_AGE_MS=0", () => {
    const old = { lastSuccessfulPushAt: T0 };
    assert.equal(evaluateHeartbeat(inp({ ...old, dryRun: true }), CFG).alive, true);
    assert.equal(evaluateHeartbeat(inp({ ...old, pushableMarkets: 0 }), CFG).alive, true);
    assert.equal(evaluateHeartbeat(inp(old), { ...CFG, maxPushAgeMs: 0 }).alive, true);
    assert.equal(evaluateHeartbeat(inp({ ...old, dryRun: true }), CFG).body.pushRequired, false);
  });
  it("boot: inside the grace nothing is required; after it, 'never' counts from start", () => {
    assert.equal(evaluateHeartbeat(inp({ nowMs: T0 + 170_000, lastCycleAt: null, lastSuccessfulPushAt: null }), CFG).alive, true);
    const v = evaluateHeartbeat(inp({ nowMs: T0 + 700_000, lastCycleAt: null, lastSuccessfulPushAt: null }), CFG);
    assert.equal(v.alive, false);
    assert.deepEqual(v.reasons.map((r) => r.split(" ").slice(0, 3).join(" ")), ["no cycle completed", "no push sent"]);
    // cycled but never pushed, past grace + push max: dead on push only
    const w = evaluateHeartbeat(inp({ nowMs: T0 + 700_000, lastCycleAt: T0 + 699_000, lastSuccessfulPushAt: null }), CFG);
    assert.deepEqual(w.reasons.length, 1);
    assert.match(w.reasons[0], /no push sent since start/);
  });
  it("a clock step backwards reads as fresh (age 0), never as dead", () => {
    const v = evaluateHeartbeat(inp({ lastCycleAt: T0 + 2_000_000, lastSuccessfulPushAt: T0 + 2_000_000 }), CFG);
    assert.equal(v.alive, true);
    assert.equal(v.body.lastCycleAgoSec, 0);
  });
  it("deadmanAlerts: one critical keeper-deadman alert when dead, none when alive", () => {
    assert.deepEqual(deadmanAlerts(evaluateHeartbeat(inp(), CFG), "hostA"), []);
    const a = deadmanAlerts(evaluateHeartbeat(inp({ lastCycleAt: T0 }), CFG), "hostA");
    assert.equal(a.length, 1);
    assert.deepEqual([a[0].kind, a[0].severity, a[0].subject], ["keeper-deadman", "critical", "hostA"]);
  });
});

describe("DeadmanWatch reconciles through the sink: ALERT on death, RESOLVED on recovery, alert-only", () => {
  it("dead -> one ALERT (cooldown holds repeats), alive -> RESOLVED; the page hook gets PAGE then RESOLVED", async () => {
    const lines: string[] = [];
    const pages: string[] = [];
    let now = T0;
    const hook = new PageHook({ kind: "file", path: "/unused", minSeverity: "critical" }, { appendLine: async (_f, l) => { pages.push(l); }, now: () => now, instance: "hostA" });
    const sink = new AlertSink({ thresholds: DEFAULT_THRESHOLDS, pageHook: hook, now: () => now, log: (l) => lines.push(l), logError: (l) => lines.push(l) });
    let input = inp({ lastCycleAt: T0 - 120_000 });
    const w = new DeadmanWatch(() => ({ ...input, nowMs: now }), CFG, sink, "hostA", "hostA");
    input = { ...input, startedAt: T0 - 1_000_000 };
    assert.equal((await w.tick())?.alive, false);
    now += 15_000;
    await w.tick();
    await hook.flush();
    assert.equal(lines.filter((l) => l.startsWith("[ALERT] ") && l.includes("keeper-deadman")).length, 1, "cooldown: one ALERT");
    assert.equal(pages.length, 1);
    const p = JSON.parse(pages[0]);
    assert.deepEqual([p.tag, p.kind, p.severity, p.subject, p.instance], ["PAGE", "keeper-deadman", "critical", "hostA", "hostA"]);
    input = { ...input, lastCycleAt: now, lastSuccessfulPushAt: now };
    now += 15_000;
    input = { ...input, lastCycleAt: now, lastSuccessfulPushAt: now };
    assert.equal((await w.tick())?.alive, true);
    await hook.flush();
    assert.ok(lines.some((l) => l.startsWith("[ALERT-RESOLVED] ") && l.includes("keeper-deadman")));
    assert.equal(pages.length, 2);
    assert.equal(JSON.parse(pages[1]).tag, "RESOLVED");
  });
  it("a sink that throws does not throw out of tick(); start/stop leave no live timer", async () => {
    const w = new DeadmanWatch(() => inp({ lastCycleAt: T0 }), CFG, { reconcile: async () => { throw new Error("boom"); } }, "x");
    await assert.doesNotReject(w.tick());
    w.start();
    w.start();
    w.stop();
    w.stop();
  });
});

describe("page hook config", () => {
  it("off by default (unset / empty / off / 0 / false / no)", () => {
    for (const v of [undefined, "", " off ", "0", "FALSE", "no"]) assert.deepEqual(pageHookConfigFromEnv({ KEEPER_PAGE_HOOK: v }), { kind: "off" }, String(v));
    assert.equal(describePageHook({ kind: "off" }), "page hook off");
  });
  it("file:/abs and cmd:/abs; min severity critical by default, warn allowed", () => {
    assert.deepEqual(pageHookConfigFromEnv({ KEEPER_PAGE_HOOK: "file:/var/tmp/pages.jsonl" }), { kind: "file", path: "/var/tmp/pages.jsonl", minSeverity: "critical" });
    assert.deepEqual(pageHookConfigFromEnv({ KEEPER_PAGE_HOOK: "cmd:/opt/pager/run", KEEPER_PAGE_MIN_SEVERITY: "WARN" }), { kind: "cmd", path: "/opt/pager/run", minSeverity: "warn", timeoutMs: 10_000 });
  });
  it("refuses URLs, relative paths, unknown schemes and bad severities, without echoing the value", () => {
    const secret = "https://hooks.example.test/T000/SECRET";
    assert.throws(() => pageHookConfigFromEnv({ KEEPER_PAGE_HOOK: secret }), (e: Error) => /never posts to a URL itself/.test(e.message) && !e.message.includes("SECRET"));
    assert.throws(() => pageHookConfigFromEnv({ KEEPER_PAGE_HOOK: "file:pages.jsonl" }), /must be absolute/);
    assert.throws(() => pageHookConfigFromEnv({ KEEPER_PAGE_HOOK: "cmd:./pager" }), /must be absolute/);
    assert.throws(() => pageHookConfigFromEnv({ KEEPER_PAGE_HOOK: "webhook:/x" }), /must be off, file/);
    assert.throws(() => pageHookConfigFromEnv({ KEEPER_PAGE_HOOK: "file:/x", KEEPER_PAGE_MIN_SEVERITY: "info" }), /critical or warn/);
  });
});

describe("PageHook delivery", () => {
  const a: Alert = { kind: "zero-pushes", severity: "critical", subject: "board", message: "no push landed" };
  it("off: never pages", () => {
    const h = new PageHook({ kind: "off" });
    assert.equal(h.enabled, false);
    assert.equal(h.page("PAGE", "k", a), false);
  });
  it("file: appends one JSON line per page; RESOLVED only for a paged key; warn paged only with min severity warn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "page-hook-"));
    const file = join(dir, "pages.jsonl");
    const h = new PageHook(pageHookConfigFromEnv({ KEEPER_PAGE_HOOK: `file:${file}` }), { instance: "mini" });
    assert.equal(h.page("PAGE", "k1", { ...a, severity: "warn" }), false, "warn is not paged at min severity critical");
    assert.equal(h.page("RESOLVED", "k1", a), false, "never paged -> nothing to resolve");
    assert.equal(h.page("PAGE", "k2", a), true);
    assert.equal(h.page("RESOLVED", "k2", a), true);
    await h.flush();
    const rows = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(rows.map((r) => [r.tag, r.kind, r.instance, r.source]), [["PAGE", "zero-pushes", "mini", "alert"], ["RESOLVED", "zero-pushes", "mini", "alert"]]);
    const warn = new PageHook({ kind: "file", path: file, minSeverity: "warn" });
    assert.equal(warn.page("PAGE", "k3", { ...a, severity: "warn" }), true);
    await warn.flush();
  });
  it("cmd: runs the executable with the page on stdin and a minimal env (no keeper secrets)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "page-hook-cmd-"));
    const out = join(dir, "got.json");
    const envOut = join(dir, "env.txt");
    const script = join(dir, "pager.sh");
    writeFileSync(script, `#!/bin/sh\ncat > "${out}"\nenv > "${envOut}"\n`);
    chmodSync(script, 0o700);
    process.env.DEVNET_RPC_URL_FOR_PAGE_TEST = "https://x.test/?api-key=SHOULD_NOT_LEAK";
    try {
      const h = new PageHook(pageHookConfigFromEnv({ KEEPER_PAGE_HOOK: `cmd:${script}` }));
      h.page("PAGE", "k", a);
      await h.flush();
    } finally {
      delete process.env.DEVNET_RPC_URL_FOR_PAGE_TEST;
    }
    assert.equal(JSON.parse(readFileSync(out, "utf8")).kind, "zero-pushes");
    const env = readFileSync(envOut, "utf8");
    assert.ok(!env.includes("SHOULD_NOT_LEAK"), "keeper env is not passed to the hook");
    assert.ok(!/KEEPER_|RPC_URL/.test(env));
  });
  it("a failing hook is logged (no body, no path args) and never throws; the queue is capped", async () => {
    const errs: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const h = new PageHook({ kind: "cmd", path: "/nonexistent/pager", minSeverity: "critical", timeoutMs: 1000 }, {
      runCmd: async () => { await gate; throw new Error("exit 127"); },
      logError: (l) => errs.push(l),
    });
    for (let i = 0; i < PAGE_QUEUE_CAP + 5; i++) h.page("PAGE", `k${i}`, a);
    release();
    await h.flush();
    assert.ok(errs.some((l) => /queue full/.test(l)));
    assert.ok(errs.some((l) => /cmd delivery failed: exit 127/.test(l)));
    assert.ok(errs.some((l) => /5 page\(s\) were dropped/.test(l)));
    assert.ok(!errs.some((l) => l.includes("no push landed")), "page body never logged");
  });
  it("a real missing executable is reported, not thrown", async () => {
    const errs: string[] = [];
    const h = new PageHook({ kind: "cmd", path: "/nonexistent/pager-xyz", minSeverity: "critical", timeoutMs: 2000 }, { logError: (l) => errs.push(l) });
    h.page("PAGE", "k", a);
    await h.flush();
    assert.equal(existsSync("/nonexistent/pager-xyz"), false);
    assert.equal(errs.length, 1);
    assert.match(errs[0], /\[page-hook\] cmd delivery failed/);
  });
});

describe("AlertSink + page hook", () => {
  const mk = (hook?: PageHook) => {
    const lines: string[] = [];
    let now = T0;
    const sink = new AlertSink({ thresholds: DEFAULT_THRESHOLDS, pageHook: hook, now: () => now, log: (l) => lines.push(l), logError: (l) => lines.push(l), post: async () => { throw new Error("no network in tests"); } });
    return { sink, lines, tick: (ms: number) => { now += ms; } };
  };
  it("no hook (the default): behaviour unchanged, nothing paged, no webhook attempted", async () => {
    const { sink, lines } = mk();
    assert.equal(sink.pageHookEnabled, false);
    await sink.reconcile("cycle", [{ kind: "zero-pushes", severity: "critical", subject: "board", message: "x" }]);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[ALERT\] /);
  });
  it("critical pages, warn does not; RESOLVED follows a paged alert; whole-board outage is one page", async () => {
    const pages: Array<{ tag: string; kind: string }> = [];
    const hook = new PageHook({ kind: "file", path: "/unused", minSeverity: "critical" }, { appendLine: async (_f, l) => { pages.push(JSON.parse(l)); } });
    const { sink } = mk(hook);
    assert.equal(sink.pageHookEnabled, true);
    await sink.reconcile("cycle", [
      { kind: "zero-pushes", severity: "critical", subject: "board", message: "x" },
      { kind: "market-no-push", severity: "critical", subject: "SOL", message: "x" },
      { kind: "mark-lagging", severity: "warn", subject: "SOL", message: "x" },
    ]);
    await sink.reconcile("cycle", []);
    await hook.flush();
    assert.deepEqual(pages.map((p) => `${p.tag}:${p.kind}`), ["PAGE:zero-pushes", "RESOLVED:zero-pushes"]);
  });
});

describe("/heartbeat on the health handler", () => {
  function hb(o: { lastCycleAt?: number | null; lastPush?: number | null; terminal?: string[]; dryRun?: boolean; heartbeat?: HeartbeatConfig } = {}) {
    const now = Date.now();
    const state = {
      startedAt: now - 3_600_000, lastCycleAt: o.lastCycleAt === undefined ? now - 2_000 : o.lastCycleAt, cycleCount: 3, timeoutCount: 0, stats: new Map(),
      lastSuccessfulPushAt: o.lastPush === undefined ? now - 2_000 : o.lastPush, consecutiveBatchReadFailures: 0, lastBatchReadError: null,
      wallet: createWalletBalanceState(), cycleAttempted: 0, cyclePushed: 0, zeroPushStreak: 0,
      terminalMarkets: new Set<string>(o.terminal ?? []), landedThisCycle: new Set<string>(), tickPublisher: { counters: () => ({ published: 0 }) },
    };
    const reg = { markets: [{ marketAddress: "A", label: "A" }, { marketAddress: "B", label: "B" }] };
    let code = 0;
    let body = "";
    let headers: Record<string, string> = {};
    makeHealthHandler(state as never, { intervalMs: 3000, healthPort: 0, healthBind: "127.0.0.1", dryRun: o.dryRun ?? false, minKeeperBalanceLamports: 1, balanceCheckIntervalMs: 1, heartbeat: o.heartbeat } as never, reg as never)(
      { url: "/heartbeat" } as never, { writeHead(c: number, h: Record<string, string>) { code = c; headers = h; }, end(b: string) { body = b; } } as never);
    return { code, body: JSON.parse(body) as Record<string, unknown>, headers, state, reg };
  }
  it("alive: 200, tiny body without market data", () => {
    const r = hb();
    assert.equal(r.code, 200);
    assert.equal(r.body.alive, true);
    assert.deepEqual(Object.keys(r.body).sort(), ["alive", "instance", "lastCycleAgoSec", "lastPushAgoSec", "pushRequired", "reasons", "uptimeSec"]);
    assert.equal(r.headers["Cache-Control"], "no-store");
  });
  it("stalled loop: 503 with the reason", () => {
    const r = hb({ lastCycleAt: Date.now() - 10 * 60_000 });
    assert.equal(r.code, 503);
    assert.equal(r.body.alive, false);
    assert.match((r.body.reasons as string[])[0], /last cycle/);
  });
  it("no push for 20 min: 503; but not when every market is terminal, nor in dry-run", () => {
    assert.equal(hb({ lastPush: Date.now() - 20 * 60_000 }).code, 503);
    assert.equal(hb({ lastPush: Date.now() - 20 * 60_000, terminal: ["A", "B"] }).code, 200);
    assert.equal(hb({ lastPush: Date.now() - 20 * 60_000, dryRun: true }).code, 200);
  });
  it("the configured thresholds are used when set", () => {
    assert.equal(hb({ lastPush: Date.now() - 20 * 60_000, heartbeat: { ...CFG, maxPushAgeMs: 0 } }).code, 200);
  });
  it("heartbeatInputOf counts pushable = registered minus terminal", () => {
    const { state, reg } = hb({ terminal: ["B"] });
    assert.equal(heartbeatInputOf(state as never, { dryRun: false }, reg as never).pushableMarkets, 1);
  });
});

describe("push-latency stats", () => {
  it("SampleWindow: nearest-rank percentiles, capacity, ignores non-finite / negative", () => {
    const w = new SampleWindow(4);
    assert.equal(w.summary(), null);
    for (const v of [5, 1, NaN, -1, Infinity, 3, 4, 2]) w.add(v);
    assert.equal(w.count, 5);
    // valid in order 5,1,3,4,2; capacity 4 keeps the newest: 1,3,4,2
    assert.deepEqual(w.summary(), { n: 4, p50: 2, p90: 4, p99: 4, max: 4, min: 1 });
  });
  it("landed pushes and preflight CU feed /health `pushLanding`; nothing before the first sample", () => {
    resetPushLatency();
    assert.deepEqual(pushLatencyHealthFields(), {});
    for (const d of [4, 4, 5, 5, 5, 6, 9]) recordPushLanded(1000n, 1000 + d);
    recordPushLanded(1000n, 990); // landing before stamp: not a sample
    recordPushLanded(undefined, 1005);
    recordPushCu(31_000, 2, 200_000);
    recordPushCu(12_500, 1);
    recordPushCu(undefined, 1);
    const h = pushLatencyHealthFields().pushLanding as Record<string, unknown>;
    assert.deepEqual(h.slotsToLand, { n: 7, p50: 5, p90: 9, p99: 9, max: 9, min: 4 });
    assert.equal(h.estMsP50, 2000);
    assert.equal(h.landedNoSlot, 2);
    assert.deepEqual(h.cuPerTx, { n: 2, p50: 12_500, p90: 31_000, p99: 31_000, max: 31_000, min: 12_500 });
    assert.equal((h.cuPerPush as { max: number }).max, 15_500);
    assert.equal(h.cuLimitPerPush, 200_000);
    assert.equal(h.cuHeadroomPct, 92.3);
    resetPushLatency();
    assert.equal(pushLatency.landedNoSlot, 0);
  });
});
