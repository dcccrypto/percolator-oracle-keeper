// Regression test ported from council v22infra-lease-r1 round 3 (clerk-skeptic seat): RED on cdd6c36, GREEN after the round-4 fixes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LeaseAgent, DRAIN_STUCK_BLOCKS, type AgentDeps, type Arbiter, type ChildHandle, type LeaseReply } from "./lease-agent.ts";
import { assertLeaseAllows, assertLeaseChain, LeaseRefusal } from "./lease-guard.ts";
import { EXPIRY_MARGIN } from "./tx.ts";
import { buildLeanRpc } from "./rpc.ts";
import { GENESIS_HASH } from "../rpc-failover.ts";
import { loadLeanConfig } from "./config.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// the arbiter's acquire / renew / release rules, line for line from R2/evidence/arbiter-index.ts (premise)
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

// two agents on a shared fake clock; each step() of one agent advances the clock by the sleeps it takes
function mkAgent(name: string, clock: { t: number }, arb: Arb, chain: { lastValid: () => number; height: () => number }) {
  let n = 0; let child: ChildHandle | null = null; const files: { body: object | null } = { body: null };
  const deps: AgentDeps = {
    arbiter: arb.api(), chain: { blockHeight: async () => chain.height(), latestLastValid: async () => chain.lastValid() },
    startChild: () => {
      const cbs: ((c: number | null, s: string | null) => void)[] = [];
      const c: ChildHandle = { pid: ++n, exited: false, onExit: (cb) => { cbs.push(cb); }, signal: (s) => { c.exited = true; cbs.forEach((f) => f(null, s)); } };
      child = c; return c;
    },
    writeLease: (_f, b) => { files.body = b; }, removeLease: () => { files.body = null; }, writeState: () => {},
    now: () => clock.t, sleep: async (ms) => { clock.t += ms; }, log: () => {}, newInstance: () => `${name}${++n}`,
  };
  const agent = new LeaseAgent(deps, { host: name, ttlMs: 15000, renewMs: 3000, slack: 60, leaseFile: "/run/lease.json", killAfterMs: 20000, marginMs: 2000, standbyPauseMs: 10000, drainPollMs: 2000 });
  return { agent, files, child: () => child };
}
/** can this host's keeper sign a fresh transaction right now (its own honest RPC: lastValid = height + 150)? */
function keeperCanSign(h: { agent: LeaseAgent; files: { body: object | null } }, lastValid: number, now: number): boolean {
  if (!h.files.body || h.agent.phase !== "leader") return false;
  try { assertLeaseAllows(lastValid, { LEAN_LEASE_FILE: "/run/lease.json", LEAN_LEASE_EPOCH: String(h.agent.epoch) }, now, () => JSON.stringify(h.files.body)); return true; }
  catch (e) { if (e instanceof LeaseRefusal) return false; throw e; }
}

// CS3-1: ae6e57f/b84f144 plausibility bound is per-read, not cumulative: a persistently lying (but chain-coherent) endpoint advances lastH by
// ~HEIGHT_SLACK per renew, ~25x faster than the real chain, so the ceiling is ratcheted without bound (not just once).
test("CS3-1 a persistently ahead-lying coherent endpoint ratchets the ceiling far beyond the real chain (bounded only per read)", async () => {
  const clock = { t: 0 }; const arb = new Arb(() => clock.t);
  const real = () => 1_000 + Math.floor(clock.t / 400);
  let liar = false, lastLie = 0;
  const lie = () => { lastLie = Math.max(lastLie, real()) + 301; return lastLie; };
  const A = mkAgent("A", clock, arb, { lastValid: () => (liar ? lastLie + 150 : real() + 150), height: () => (liar ? lie() : real()) });
  const B = mkAgent("B", clock, arb, { lastValid: () => real() + 150, height: real });
  for (let i = 0; i < 60 && A.agent.phase !== "leader"; i++) await A.agent.step();
  await A.agent.step(); assert.equal(A.agent.phase, "leader");
  liar = true;
  for (let i = 0; i < 40; i++) { await A.agent.step(); }
  liar = false;
  const ceilingAhead = arb.s.ceiling - real(); console.log('DBG', arb.s.ceiling, real(), clock.t, A.agent.phase, JSON.stringify(A.agent.history.slice(-3)));
  assert.ok(ceilingAhead <= 300 + 150 + 60 + 50, `ceiling ${arb.s.ceiling} is ${ceilingAhead} blocks ahead of the real chain ${real()} after ~2 sim-min of a lying endpoint`);
  void B;
});
