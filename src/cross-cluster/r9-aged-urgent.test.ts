// Council j1-838-545-r8 LOWs (keeper#545 r9). Default env: withhold on, HELD flag off.
//  1. runCycle wiring: the deadline-read queue and the /health spread are pinned (mutants: delete either -> red).
//  2. Aged urgent answer: reads keep failing (PoC Z3 RPC error, Z4 null account) -> still pushed unheld, but a critical alert + /health fields.
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assetSlotsOff, detectLayout } from "./market-layout.ts";
import { recordPushDeadline, resetPushDeadlines, refreshPushDeadlines, getPushDeadline, agedUrgentAlerts, AGED_URGENT_ALERT_MS, DEADLINE_FRESH_MS } from "./push-deadline.ts";
import { newMarketStat } from "./keeper-loop.ts";
import { createWalletBalanceState } from "./wallet-balance-guard.ts";

const loop = await import("./keeper-loop.ts");
const here = dirname(fileURLToPath(import.meta.url));
const fx = () => new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", "k6-2xhs-market-v22.b64"), "utf8").trim(), "base64"));
const dv = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength);
const CFG_LAST_GOOD = 16 + 152, CFG_STALE = 16 + 136, LGOS = 216, STALE = 18_000n, NOW = 600_000_000n;
function market(cfgAge: bigint, ages: bigint[]) {
  const d = fx(); const det = detectLayout(d); if (!det.known) throw new Error("fixture layout"); const off = assetSlotsOff(det.layout);
  dv(d).setBigUint64(CFG_STALE, STALE, true); dv(d).setBigUint64(CFG_LAST_GOOD, NOW - cfgAge, true);
  ages.forEach((a, i) => dv(d).setBigUint64(off + i * det.layout.slotStride + LGOS, NOW - a, true));
  return d;
}
const M = "11111111111111111111111111111112";
const urgentMarket = () => market(9_000n, [9_000n, 100n, 100n, 100n, 100n]);
// one push-loop cycle's decision inputs (keeper-loop.ts runCycle), a breaker HOLD
function cycle(t: number, reads: Set<string>) {
  const deadline = getPushDeadline(M, t, DEADLINE_FRESH_MS);
  const held = loop.loopHeldMarkDecision({ smoothedUsd: 0.2, acceptedUsd: 1.0, publishE6: 1_000_000n, baselineUsd: 1.0,
    sourceUnchangedSince: null, nowMs: t, frozenWithholdMs: 0, deadlineUrgent: deadline?.urgent === true,
    staleDeadlineUrgent: loop.loopStaleUrgentCached(M, 0, t) });
  loop.queueHeldDeadlineRead(held, deadline, M, reads);
  return held;
}
// a devnet connection whose deadline read fails (Z3: RPC error, Z4: null account) and counts reads
function failingConn(mode: "throws" | "null") {
  const c = { reads: 0 };
  return { c, conn: { getMultipleAccountsInfoAndContext: async () => { c.reads++; if (mode === "throws") throw new Error("429 Too Many Requests"); return { context: { slot: 1 }, value: [null] }; } } as never };
}
beforeEach(() => resetPushDeadlines());

describe("r9 note 1: runCycle wiring pinned", () => {
  const src = readFileSync(new URL("./keeper-loop.ts", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("async function runCycle("), src.indexOf("async function rereadDepthAfterPush("));
  it("runCycle queues the deadline read at BOTH sites (withheld and unheld-urgent) through the seam, never inline", () => {
    assert.equal((body.match(/queueHeldDeadlineRead\(held, deadline, entry\.marketAddress, heldDeadlineReads\)/g) ?? []).length, 2);
    assert.equal((body.match(/heldDeadlineReads\.add\(/g) ?? []).length, 0);
    // the queued set is the one the batched read consumes
    assert.match(body, /refreshPushDeadlines\(devnetConn, \[\.\.\.heldDeadlineReads\]/);
    // the unheld site sits after the withhold `continue` and before the push item is built
    const unheld = body.lastIndexOf("queueHeldDeadlineRead(");
    assert.ok(unheld > body.indexOf("continue;\n    }\n    if (held.reason === \"clamp\")") && unheld < body.indexOf("pushes.push({\n      key: entry.key,\n      multi: entry.multi,\n      marketAddress: entry.marketAddress,\n      assetIndex: entry.assetIndex,\n      priceE6: publish"));
  });
  it("seam: queues for a withheld hold and for an unheld urgent push with no cached deadline; counts reads through a fake conn", async () => {
    const reads = new Set<string>();
    const t0 = 1_000_000;
    recordPushDeadline(M, urgentMarket(), NOW, t0);
    const t = t0 + DEADLINE_FRESH_MS + 5_000; // aged: unheld (urgent override), read wanted
    const h = cycle(t, reads);
    assert.equal(h.withhold, false);
    assert.deepEqual([...reads], [M]);
    const { c, conn } = failingConn("throws");
    await refreshPushDeadlines(conn, [...reads], t);
    assert.equal(c.reads, 1);
  });
  it("/health spread: aged-urgent fields reach the real handler output", () => {
    const row = { marketAddress: M, label: "m/USDC — pumpswap", poolAddress: M, dexType: "pumpswap", assetIndex: 0, symbol: "m" };
    const state = { startedAt: Date.now(), lastCycleAt: null, cycleCount: 1, timeoutCount: 0, stats: new Map([[M, newMarketStat(row as never)]]), lastSuccessfulPushAt: Date.now(),
      consecutiveBatchReadFailures: 0, lastBatchReadError: null, wallet: createWalletBalanceState(), cycleAttempted: 0, cyclePushed: 0, zeroPushStreak: 0,
      terminalMarkets: new Set<string>(), landedThisCycle: new Set<string>(), tickPublisher: { counters: () => ({ published: 0 }) } };
    recordPushDeadline(M, urgentMarket(), NOW, Date.now() - AGED_URGENT_ALERT_MS - 5_000);
    let out = "";
    loop.makeHealthHandler(state as never, { intervalMs: 3000, healthPort: 0, healthBind: "127.0.0.1", dryRun: false, minKeeperBalanceLamports: 1, balanceCheckIntervalMs: 1 } as never, { markets: [row] } as never)(
      { url: "/health" } as never, { writeHead() {}, end(b: string) { out = b; } } as never);
    const p = JSON.parse(out) as { urgentStaleSince: number | null; urgentStaleMarkets: string[]; deadlineReadFailures: { consecutive: number } };
    assert.ok(typeof p.urgentStaleSince === "number");
    assert.deepEqual(p.urgentStaleMarkets, [M]);
    assert.equal(p.deadlineReadFailures.consecutive, 0);
  });
});

describe("r9 note 2: aged urgent answer is loud (PoC Z3 / Z4 ports)", () => {
  for (const [name, mode] of [["Z3 read always fails (RPC error)", "throws"], ["Z4 market account read returns null", "null"]] as const) {
    it(`${name}: still pushed unheld every cycle, but a critical urgent-aged alert fires after ${AGED_URGENT_ALERT_MS / 1000}s and /health shows it`, async () => {
      const t0 = 1_000_000;
      recordPushDeadline(M, urgentMarket(), NOW, t0);
      const { c, conn } = failingConn(mode);
      let unheld = 0, cycles = 0, firstAlertAt: number | null = null;
      const origWarn = console.warn; console.warn = () => undefined;
      try {
        for (let t = t0 + 500; t <= t0 + 600_000; t += 500) {
          cycles++;
          const reads = new Set<string>();
          const h = cycle(t, reads);
          if (!h.withhold) unheld++;
          if (reads.size > 0) await refreshPushDeadlines(conn, [...reads], t);
          if (firstAlertAt === null && agedUrgentAlerts(t).length > 0) firstAlertAt = t - t0;
        }
      } finally { console.warn = origWarn; }
      assert.equal(unheld, cycles, "lead call: the urgent answer is still served (resolution is worse than re-armed opens)");
      assert.ok(c.reads > 100, `reads attempted=${c.reads}`);
      assert.ok(firstAlertAt !== null && firstAlertAt >= AGED_URGENT_ALERT_MS && firstAlertAt <= AGED_URGENT_ALERT_MS + 1_000, `first alert at ${firstAlertAt} ms`);
      const [a] = agedUrgentAlerts(t0 + 600_000);
      assert.equal(a.kind, "urgent-aged");
      assert.equal(a.severity, "critical");
      assert.equal(a.data.readFailures, c.reads);
      const h = loop.agedUrgentHealthFields(t0 + 600_000) as { urgentStaleSince: number; deadlineReadFailures: { consecutive: number; lastError: string | null } };
      assert.equal(h.urgentStaleSince, t0);
      assert.equal(h.deadlineReadFailures.consecutive, c.reads);
      assert.ok(h.deadlineReadFailures.lastError);
    });
  }
  it("no alert while reads succeed (entry refreshed), and none for a non-urgent entry", () => {
    const t0 = 1_000_000;
    recordPushDeadline(M, urgentMarket(), NOW, t0);
    assert.equal(agedUrgentAlerts(t0 + AGED_URGENT_ALERT_MS - 1).length, 0);
    recordPushDeadline(M, urgentMarket(), NOW, t0 + 100_000); // a good read refreshes
    assert.equal(agedUrgentAlerts(t0 + 100_000 + AGED_URGENT_ALERT_MS - 1).length, 0);
    resetPushDeadlines();
    recordPushDeadline(M, market(10n, [10n, 100n, 100n, 100n, 100n]), NOW, t0);
    assert.equal(agedUrgentAlerts(t0 + 3_600_000).length, 0);
  });
});
