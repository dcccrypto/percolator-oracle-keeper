// Regression tests ported from council v22infra-lease-r1 round 3 (attacker seat). Each test asserts the goal property;
// all were RED on cdd6c36 and are GREEN after the round-4 fixes.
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
function mkAgent(name: string, clock: { t: number }, arb: Arb, chain: { lastValid: () => number; height: () => number }, off = { ms: 0 }, partitioned = { on: false }) {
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
    now: () => clock.t + off.ms, sleep: async (ms) => { clock.t += ms; }, log: () => {}, newInstance: () => `${name}${++n}`,
  };
  const agent = new LeaseAgent(deps, { host: name, ttlMs: 15000, renewMs: 3000, slack: 60, leaseFile: "/run/lease.json", killAfterMs: 20000, marginMs: 2000, standbyPauseMs: 10000, drainPollMs: 2000 });
  return { agent, files, child: () => child, off };
}
function keeperCanSign(h: { agent: LeaseAgent; files: { body: object | null } }, lastValid: number, now: number): boolean {
  if (!h.files.body || h.agent.phase !== "leader") return false;
  try { assertLeaseAllows(lastValid, { LEAN_LEASE_FILE: "/run/lease.json", LEAN_LEASE_EPOCH: String(h.agent.epoch) }, now, () => JSON.stringify(h.files.body)); return true; }
  catch (e) { if (e instanceof LeaseRefusal) return false; throw e; }
}

// ------------------------------------------------------------------ A3/A6 (new in b84f144): readHeight's bound runs on the AGENT's wall clock
test("ATK3-A3a a standby whose wall clock was stepped BACK (NTP correction of a fast clock) cannot take over for ~4x the step after the leader dies (arbiter + chain healthy)", async () => {
  const clock = { t: 0 }; const arb = new Arb(() => clock.t);
  const real = () => 1_000 + Math.floor(clock.t / 400);
  const honest = { lastValid: () => real() + 150, height: real };
  const bPart = { on: false };
  const A = mkAgent("A", clock, arb, honest);
  const B = mkAgent("B", clock, arb, honest, { ms: 3_600_000 }, bPart); // B's clock runs 1 h fast (wrong clock)
  // B leads first (so it has read block heights: lastH / lastHAt on its fast clock)
  for (let i = 0; i < 100 && B.agent.phase !== "leader"; i++) await B.agent.step();
  for (let i = 0; i < 5; i++) await B.agent.step();
  assert.equal(B.agent.phase, "leader");
  // B is partitioned from the arbiter for a moment: it loses by its deadline; A takes over
  bPart.on = true; for (let i = 0; i < 20 && (B.agent.phase as string) !== "standby"; i++) await B.agent.step(); bPart.on = false;
  assert.equal(B.agent.phase, "standby");
  for (let i = 0; i < 400 && A.agent.phase !== "leader"; i++) { await A.agent.step(); await B.agent.step(); }
  assert.equal(A.agent.phase, "leader");
  // 10 min of normal operation, B standby (standby reads no heights)
  const t1 = clock.t; while (clock.t - t1 < 600_000) { await A.agent.step(); await B.agent.step(); }
  // NTP corrects B's clock (steps it back 1 h to the true time), then A's host dies (frozen for ever)
  B.off.ms = 0;
  const tDeath = clock.t;
  let tLead = -1;
  for (let i = 0; i < 60_000 && clock.t - tDeath < 6 * 3_600_000; i++) { await B.agent.step(); if (B.agent.phase === "leader") { tLead = clock.t; break; } }
  const gapMin = tLead < 0 ? Infinity : Math.round((tLead - tDeath) / 60_000);
  assert.ok(tLead >= 0 && tLead - tDeath < 10 * 60_000, `after A's death B leads only after ${gapMin} sim-min (healthy arbiter + chain; B's blind-timer releases and re-acquires in a loop; recovery needs an agent restart or the clock catching up)`);
});

// ------------------------------------------------------------------ A1 (bound gap): the plausibility bound does not apply to a host's FIRST read
test("ATK3-A1a the r3 height-plausibility bound is absent on a fresh standby's FIRST read (the takeover read): one too-high height from a genesis-vetted fallback ends the drain at once and two epochs can both land", async () => {
  const clock = { t: 0 }; const arb = new Arb(() => clock.t);
  const real = () => 1_000 + Math.floor(clock.t / 400);
  let wild = false;
  const A = mkAgent("A", clock, arb, { lastValid: () => real() + 150, height: real });
  const B = mkAgent("B", clock, arb, { lastValid: () => real() + 150, height: () => (wild ? real() + 2_000 : real()) });
  for (let i = 0; i < 100 && A.agent.phase !== "leader"; i++) { await A.agent.step(); await B.agent.step(); }
  for (let i = 0; i < 5; i++) { await A.agent.step(); await B.agent.step(); }
  assert.equal(A.agent.phase, "leader"); assert.equal(B.agent.phase, "standby");
  const aLv = A.agent.ceiling; // A's keeper signs a Liquidate valid up to its acked ceiling, then A's host dies
  assert.ok(keeperCanSign(A, aLv, clock.t), "A's in-flight Liquidate was allowed");
  wild = true; // B's next height answer comes from a fallback 2000 blocks ahead (same genesis)
  for (let i = 0; i < 200 && (B.agent.phase as string) !== "leader"; i++) await B.agent.step();
  wild = false;
  await B.agent.step();
  const bothCanLand = (B.agent.phase as string) === "leader" && keeperCanSign(B, real() + 150, clock.t) && real() <= aLv;
  assert.ok(!bothCanLand, `B leads at true height ${real()} while A's Liquidate (lastValid ${aLv}) can still land: drainFloor ${arb.s.drainFloor}, B's first read accepted unbounded (HEIGHT_SLACK ${HEIGHT_SLACK} applies only after a first read)`);
});

// ------------------------------------------------------------------ A1 / R1-1: sustained coherent-wrong answers ratchet lastH by ~HEIGHT_SLACK per read
test("ATK3-A1b R1-1 residue: a fallback answering coherent (height, lastValid) pairs ahead for 5 min ratchets the ceiling ~300 blocks per renew; after a planned stop B does not lead within 30 min", async () => {
  const clock = { t: 0 }; const arb = new Arb(() => clock.t);
  const real = () => 1_000 + Math.floor(clock.t / 400);
  let ahead = 0; let lying = false;
  const A = mkAgent("A", clock, arb, {
    lastValid: () => { if (lying) ahead += 300; return real() + (lying ? ahead + 300 : 150); }, // lastValid is read first, then the height of the SAME (lying) endpoint
    height: () => real() + ahead,                                              // each answer just inside lastH + elapsed/300 + HEIGHT_SLACK
  });
  const B = mkAgent("B", clock, arb, { lastValid: () => real() + 150, height: real });
  for (let i = 0; i < 100 && A.agent.phase !== "leader"; i++) await A.agent.step();
  await A.agent.step(); assert.equal(A.agent.phase, "leader");
  lying = true; const t0 = clock.t; while (clock.t - t0 < 300_000) await A.agent.step(); lying = false; ahead = 0;
  const excess = arb.s.ceiling - real();
  A.agent.requestStop(); await A.agent.step();
  const tStop = clock.t;
  for (let i = 0; i < 5_000 && B.agent.phase !== "leader" && clock.t - tStop < 1_800_000; i++) await B.agent.step();
  assert.equal(B.agent.phase, "leader", `ceiling ran ${excess} blocks ahead of the chain (DRAIN_STUCK_BLOCKS ${DRAIN_STUCK_BLOCKS}); B still ${B.agent.phase} ${Math.round((clock.t - tStop) / 60_000)} min after the stop; drain needs ~${Math.round((arb.s.drainFloor + EXPIRY_MARGIN - real()) * 0.4 / 60)} more min`);
});

// ------------------------------------------------------------------ A6 (P14): blindSince survives lose(): the next drain gets no grace
test("ATK3-A6a blindSince is not reset by lose(): after one blind release, the host's next drain is dropped on its first failed height read (no blindMs grace)", async () => {
  let t = 0; let fail = true; const ev: string[] = [];
  const rep = (x: object): LeaseReply => ({ holder: "h", epoch: 1, expiresInMs: 15000, ceiling: 0, drainFloor: 1_000_000, ...x });
  const deps: AgentDeps = {
    arbiter: { acquire: async () => rep({ granted: true }), renew: async (_h, _e, c) => rep({ granted: true, ceiling: c }), release: async () => { ev.push(`release@${t}`); return rep({ released: true }); } },
    chain: { blockHeight: async () => { if (fail) throw new Error("429"); return 1000; }, latestLastValid: async () => 1150 },
    startChild: () => { throw new Error("no child expected"); }, writeLease: () => {}, removeLease: () => {}, writeState: () => {},
    now: () => t, sleep: async (ms) => { t += ms; }, log: () => {}, newInstance: () => "i",
  };
  const a = new LeaseAgent(deps, { host: "A", ttlMs: 15000, renewMs: 3000, slack: 60, leaseFile: "/f", killAfterMs: 20000, marginMs: 2000, standbyPauseMs: 10000, drainPollMs: 2000 });
  for (let i = 0; i < 100 && ev.length === 0; i++) await a.step(); // first drain: blind release after ~60 s
  assert.equal(a.phase, "standby");
  await a.step(); assert.equal(a.phase, "draining"); const tGrant = t;
  // one transient 429 on the next drain's first read
  await a.step();
  assert.equal(a.phase, "draining", `second drain dropped ${t - tGrant} ms after the grant on ONE failed read (blindSince carried over from the previous epoch)`);
});
