// Round-4 lane tests (lease-r4-1222): host SUSPEND (the monotonic clock stops, the chain and the wall clock run on) with per-host clocks.
// Row R4-SUSPEND was RED on 990cf4f (B led only ~3x the suspend after A died) and is GREEN with the wall-delta rule in LeaseAgent.mono().
import { test } from "node:test";
import assert from "node:assert/strict";
import { LeaseAgent, DRAIN_STUCK_BLOCKS, HEIGHT_SLACK, type AgentDeps, type Arbiter, type ChildHandle, type LeaseReply } from "./lease-agent.ts";
import { assertLeaseAllows, LeaseRefusal } from "./lease-guard.ts";
import { EXPIRY_MARGIN } from "./tx.ts";

// arbiter rules line for line from R3/evidence/arbiter-index.ts (premise), on the TRUE clock
class Arb {
  s = { holder: null as string | null, epoch: 0, expiresAt: 0, ceiling: 0, drainFloor: 0, ttl: 15000 };
  constructor(private now: () => number) {}
  api(): Arbiter {
    const view = (x: object = {}): LeaseReply => ({ holder: this.s.holder, epoch: this.s.epoch, expiresInMs: Math.max(0, this.s.expiresAt - this.now()), ceiling: this.s.ceiling, drainFloor: this.s.drainFloor, ...x });
    return {
      acquire: async (h, ttl) => { const s = this.s, now = this.now();
        if (!(s.holder === null || now > s.expiresAt) && s.holder !== h) return view({ granted: false });
        if (s.holder !== h) { s.drainFloor = Math.max(s.drainFloor, s.ceiling); s.epoch++; s.holder = h; }
        s.ttl = ttl; s.expiresAt = now + ttl; return view({ granted: true }); },
      renew: async (h, e, c) => { const s = this.s; if (s.holder !== h || e !== s.epoch || this.now() > s.expiresAt) return view({ granted: false, lost: true });
        s.ceiling = Math.max(s.ceiling, c); s.expiresAt = this.now() + s.ttl; return view({ granted: true }); },
      release: async (h, e) => { if (this.s.holder === h && e === this.s.epoch) { this.s.expiresAt = 0; return view({ released: true }); } return view({ released: false }); },
    };
  }
}

/** an agent on a shared TRUE clock (clock.t) whose OWN wall clock is clock.t + off.ms (a host clock that can be stepped) */
function mkAgent(name: string, clock: { t: number }, arb: Arb, chain: { lastValid: () => number; height: () => number }, off = { ms: 0 }, partitioned = { on: false }, skip = { ms: 0 }) {
  let n = 0; let child: (ChildHandle & { die(): void }) | null = null; const files: { body: object | null } = { body: null };
  const api = arb.api();
  const deps: AgentDeps = {
    arbiter: {
      acquire: (h, t) => (partitioned.on ? Promise.reject(new Error("partition")) : api.acquire(h, t)),
      renew: (h, e, c) => (partitioned.on ? Promise.reject(new Error("partition")) : api.renew(h, e, c)),
      release: (h, e) => (partitioned.on ? Promise.reject(new Error("partition")) : api.release(h, e)),
    },
    chain: { blockHeight: async () => chain.height(), latestLastValid: async () => chain.lastValid() },
    startChild: () => {
      const cbs: ((c: number | null, s: string | null) => void)[] = [];
      const c = { pid: ++n, exited: false, onExit: (cb: (c: number | null, s: string | null) => void) => { cbs.push(cb); }, signal: (s: string) => { c.exited = true; cbs.forEach((f) => f(null, s)); }, die: () => { c.exited = true; cbs.forEach((f) => f(1, null)); } };
      child = c; return c;
    },
    writeLease: (_f, b) => { files.body = b; }, removeLease: () => { files.body = null; }, writeState: () => {},
    now: () => clock.t + off.ms, mono: () => clock.t - skip.ms, sleep: async (ms) => { clock.t += ms; }, log: () => {}, newInstance: () => `${name}${++n}`,
  };
  const agent = new LeaseAgent(deps, { host: name, ttlMs: 15000, renewMs: 3000, slack: 60, leaseFile: "/run/lease.json", killAfterMs: 20000, marginMs: 2000, standbyPauseMs: 10000, drainPollMs: 2000 });
  return { agent, files, child: () => child, off };
}
function keeperCanSign(h: { agent: LeaseAgent; files: { body: object | null } }, lastValid: number, now: number): boolean {
  if (!h.files.body || h.agent.phase !== "leader") return false;
  try { assertLeaseAllows(lastValid, { LEAN_LEASE_FILE: "/run/lease.json", LEAN_LEASE_EPOCH: String(h.agent.epoch) }, now, () => JSON.stringify(h.files.body)); return true; }
  catch (e) { if (e instanceof LeaseRefusal) return false; throw e; }
}


const real = (clock: { t: number }) => 1_000 + Math.floor(clock.t / 400);

/** A leads, B is a standby that has been reading heights for 2 min; B's host suspends for S (true time and the wall clock go on, B's monotonic clock does not),
 *  A's host dies right after the resume; returns how long B needs to lead. */
async function suspendThenLeaderDies(S: number, ntpBack = 0): Promise<{ gapMs: number; clock: { t: number } }> {
  const clock = { t: 0 }; const arb = new Arb(() => clock.t);
  const honest = { lastValid: () => real(clock) + 150, height: () => real(clock) };
  const off = { ms: 0 }, skip = { ms: 0 };
  const A = mkAgent("A", clock, arb, honest);
  const B = mkAgent("B", clock, arb, honest, off, { on: false }, skip);
  for (let i = 0; i < 100 && A.agent.phase !== "leader"; i++) { await A.agent.step(); await B.agent.step(); }
  const t1 = clock.t; while (clock.t - t1 < 120_000) { await A.agent.step(); await B.agent.step(); }
  clock.t += S; skip.ms += S; // B's host was suspended
  if (ntpBack) off.ms -= ntpBack; // and the resumed host's clock is corrected backwards
  const tw = clock.t; while (clock.t - tw < 5_000) await A.agent.step(); // A keeps leading, then its host dies (never stepped again)
  const tDeath = clock.t; let tLead = -1;
  for (let i = 0; i < 400_000 && clock.t - tDeath < 12 * 3_600_000; i++) { await B.agent.step(); if (B.agent.phase === "leader") { tLead = clock.t; break; } }
  return { gapMs: tLead < 0 ? Infinity : tLead - tDeath, clock };
}

test("R4-SUSPEND a standby HOST suspended for S (monotonic clock stops; chain and wall clock run on) takes over within 10 min of the leader's death, for S = 1 / 10 / 60 min", async () => {
  for (const S of [60_000, 600_000, 3_600_000]) {
    const { gapMs } = await suspendThenLeaderDies(S);
    assert.ok(gapMs < 10 * 60_000, `S=${S / 60_000} min: B leads only ${gapMs === Infinity ? "never" : Math.round(gapMs / 60_000) + " min"} after A dies (the monotonic bound rejects the true heights for ~3S)`);
  }
});

test("R4-SUSPEND-NTP the same suspend followed by an NTP step BACK of X: the standby is blind for at most ~3X (the part of the suspend the wall clock lost), not 3S", async () => {
  const S = 3_600_000, X = 300_000;
  const { gapMs } = await suspendThenLeaderDies(S, X);
  assert.ok(gapMs < 4 * X + 10 * 60_000, `S=60 min then wall step back ${X / 60_000} min: B leads ${gapMs === Infinity ? "never" : Math.round(gapMs / 60_000) + " min"} after A dies`);
});

test("R4-FWD-PRICE a wall clock stepped FORWARD by F (no suspend) loosens the height bound by F / minBlockMs blocks, and not more (documented price of the suspend rule; relies on RPC honesty)", async () => {
  const F = 600_000, minBlockMs = 300;
  const clock = { t: 0 }; const arb = new Arb(() => clock.t); const off = { ms: 0 };
  let extra = 0;
  const B = mkAgent("B", clock, arb, { lastValid: () => real(clock) + 150, height: () => real(clock) + extra }, off);
  // B stays a standby (another holder owns the lease): it only reads heights
  const other = arb.api(); await other.acquire("other/x", 3_600_000);
  for (let i = 0; i < 5; i++) await B.agent.step();
  off.ms += F; // the wall clock jumps forward; the chain does not
  extra = Math.floor(0.9 * F / minBlockMs); await B.agent.step(); // a read ahead of the chain by 90% of the loosening: accepted
  const lastAccepted = (B.agent as unknown as { lastH: number }).lastH;
  assert.ok(lastAccepted >= 1_000 + extra, `a read inside the loosened bound is accepted (lastH ${lastAccepted}, chain ${real(clock)}, extra ${extra})`);
  extra = Math.floor(1.3 * F / minBlockMs) + HEIGHT_SLACK + 50; const before = (B.agent as unknown as { lastH: number }).lastH; await B.agent.step();
  assert.equal((B.agent as unknown as { lastH: number }).lastH, before, "a read beyond the loosened bound is still ignored");
});
