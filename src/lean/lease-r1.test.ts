// Regression tests from council v22infra-lease-r1 (attacker + risk seat repros), kept GREEN after the round-1 fixes.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Keypair, SystemProgram } from "@solana/web3.js";
import { LeaseRefusal } from "./lease-guard.ts";
import { signIxs, sendIxs } from "./tx.ts";
import { PythPusher } from "./pyth-pusher.ts";
import { LeaseAgent, type AgentDeps, type Arbiter, type ChildHandle, type LeaseReply } from "./lease-agent.ts";
import { EXPIRY_MARGIN } from "./tx.ts";

// ---------------------------------------------------------------- guard placement (M9 / M10 survivors in the convener's mutant run)

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lease-atk-"));
const leaseFile = path.join(dir, "lease.json");
function withLeaseEnv<T>(epoch: string, f: () => Promise<T>): Promise<T> {
  const save = { f: process.env.LEAN_LEASE_FILE, e: process.env.LEAN_LEASE_EPOCH };
  process.env.LEAN_LEASE_FILE = leaseFile; process.env.LEAN_LEASE_EPOCH = epoch;
  return f().finally(() => {
    if (save.f === undefined) delete process.env.LEAN_LEASE_FILE; else process.env.LEAN_LEASE_FILE = save.f;
    if (save.e === undefined) delete process.env.LEAN_LEASE_EPOCH; else process.env.LEAN_LEASE_EPOCH = save.e;
  });
}
const payer = Keypair.generate();
const ix = SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 });
function fakeConn(lastValid: number) {
  const c = { sends: 0, blockhash: Keypair.generate().publicKey.toBase58(),
    getLatestBlockhash: async () => ({ blockhash: c.blockhash, lastValidBlockHeight: lastValid }),
    sendRawTransaction: async () => { c.sends++; return "x"; },
    getEpochInfo: async () => ({ blockHeight: 0, absoluteSlot: 0 }), getSignatureStatuses: async () => ({ value: [null] }) };
  return c;
}

test("ATK-PROP1 tx.signIxs: refuses BEFORE signing unless the lease file allows this blockhash's lastValid (kills M9)", async () => {
  await withLeaseEnv("2", async () => {
    try { fs.unlinkSync(leaseFile); } catch { /* none */ }
    await assert.rejects(signIxs(fakeConn(1000) as never, payer, [ix], 200_000), LeaseRefusal, "no file must refuse");
    fs.writeFileSync(leaseFile, JSON.stringify({ epoch: 2, ceiling: 999, deadlineMs: Date.now() + 60_000 }));
    await assert.rejects(signIxs(fakeConn(1000) as never, payer, [ix], 200_000), LeaseRefusal, "above the ceiling must refuse");
    fs.writeFileSync(leaseFile, JSON.stringify({ epoch: 3, ceiling: 5000, deadlineMs: Date.now() + 60_000 }));
    await assert.rejects(signIxs(fakeConn(1000) as never, payer, [ix], 200_000), LeaseRefusal, "another epoch must refuse");
    fs.writeFileSync(leaseFile, JSON.stringify({ epoch: 2, ceiling: 1000, deadlineMs: Date.now() + 60_000 }));
    const s = await signIxs(fakeConn(1000) as never, payer, [ix], 200_000);
    assert.equal(s.lastValid, 1000);
  });
});

test("ATK-PROP2 tx.sendIxs: a refusal is final (no retry loop signs anyway), nothing is journaled or sent", async () => {
  await withLeaseEnv("2", async () => {
    try { fs.unlinkSync(leaseFile); } catch { /* none */ }
    const c = fakeConn(1000); let signed = 0;
    await assert.rejects(sendIxs(c as never, payer, [ix], 200_000, [], { onSigned: () => { signed++; }, maxAttempts: 4, backoffMs: 1 }), LeaseRefusal);
    assert.equal(c.sends, 0); assert.equal(signed, 0);
  });
});

test("ATK-PROP3 pyth-pusher.send: refuses before signing / sending without the lease (kills M10)", async () => {
  await withLeaseEnv("2", async () => {
    try { fs.unlinkSync(leaseFile); } catch { /* none */ }
    const c = fakeConn(1000);
    const p = new PythPusher({ conn: c as never, payer, feeds: [] });
    await assert.rejects((p as unknown as { send(i: unknown[]): Promise<string> }).send([ix]), LeaseRefusal);
    assert.equal(c.sends, 0);
  });
});

// ---------------------------------------------------------------- agent with a shared fake clock and the arbiter's real rules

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

function mkAgent(name: string, clock: { t: number }, arb: Arb, lastValid: () => number, height: () => number) {
  const signals: string[] = []; let n = 0; let child: (ChildHandle & { fire(): void }) | null = null;
  const deps: AgentDeps = {
    arbiter: arb.api(), chain: { blockHeight: async () => height(), latestLastValid: async () => lastValid() },
    startChild: () => {
      const cbs: ((c: number | null, s: string | null) => void)[] = [];
      const c = { pid: ++n, exited: false, onExit: (cb: (c: number | null, s: string | null) => void) => cbs.push(cb),
        signal: (s: NodeJS.Signals) => { signals.push(s); c.exited = true; cbs.forEach((f) => f(null, s)); },
        fire: () => { c.exited = true; cbs.forEach((f) => f(137, null)); } };
      child = c; return c;
    },
    writeLease: () => {}, removeLease: () => {}, writeState: () => {},
    now: () => clock.t, sleep: async (ms) => { clock.t += ms; }, log: () => {}, newInstance: () => `${name}${++n}`,
  };
  const agent = new LeaseAgent(deps, { host: name, ttlMs: 15000, renewMs: 3000, slack: 60, leaseFile: "/run/lease.json", killAfterMs: 20000, marginMs: 2000, standbyPauseMs: 10000, drainPollMs: 2000 });
  return { agent, signals, child: () => child };
}

test("ATK-A4 lose(): the service's process-group leader died alone (SIGKILL/OOM of lean-service.sh), its keepers still run in the group: they must be signalled", async () => {
  const clock = { t: 0 }; const arb = new Arb(() => clock.t);
  const height = () => Math.floor(clock.t / 400);
  const A = mkAgent("A", clock, arb, () => height() + 150, height);
  for (let i = 0; i < 20 && A.agent.phase !== "leader"; i++) await A.agent.step();
  await A.agent.step();
  assert.equal(A.agent.phase, "leader"); assert.ok(A.child(), "child started");
  A.child()!.fire(); // the group leader (lean-service.sh) exited; in the real deps its keeper children keep the process group alive
  await A.agent.step(); // childDied -> lose
  assert.notEqual(A.agent.phase, "leader");
  // property needed: the surviving members of the child's process group are signalled. lease-agent.ts lose() only signals `if (c && !c.exited)`.
  assert.ok(A.signals.length > 0, "lose() sent no signal to the child's process group after its leader exited: orphaned keepers (old epoch) keep running");
});

test("ATK-A1/A6 one wrong latestLastValid answer poisons the arbiter ceiling for ever: after a planned stop nobody can lead again (arbiter + chain healthy)", async () => {
  const clock = { t: 0 }; const arb = new Arb(() => clock.t);
  const height = () => 1_000 + Math.floor(clock.t / 400);
  let bogus = false;
  const A = mkAgent("A", clock, arb, () => (bogus ? 400_000_000 : height() + 150), height);
  const B = mkAgent("B", clock, arb, () => height() + 150, height);
  for (let i = 0; i < 40 && A.agent.phase !== "leader"; i++) await A.agent.step();
  await A.agent.step(); assert.equal(A.agent.phase, "leader");
  bogus = true; await A.agent.step(); bogus = false; // ONE bad RPC answer (a node bug, a misbehaving fallback): the agent must not forward it
  assert.ok(arb.s.ceiling < 1_000_000, `the agent sent the implausible lastValid to the arbiter: ceiling ${arb.s.ceiling}`);
  A.agent.requestStop(); await A.agent.step(); // planned stop: release
  const t0 = clock.t;
  for (let i = 0; i < 2_000 && B.agent.phase !== "leader"; i++) await B.agent.step();
  const waitedMin = Math.round((clock.t - t0) / 60_000);
  // property needed (goal, liveness): with the arbiter and the chain healthy, some host becomes leader again in bounded time
  assert.equal(B.agent.phase, "leader", `B still ${B.agent.phase} after ${waitedMin} sim-minutes: drainFloor ${arb.s.drainFloor} vs height ${height()} (needs ~${Math.round((arb.s.drainFloor + EXPIRY_MARGIN - height()) * 0.4 / 86400)} days)`);
});

// ---------------------------------------------------------------- risk seat L1

test("L1 draining: a renew that fails fast (arbiter 5xx / refused connection) must not be retried in a tight loop", async () => {
  let renews = 0, sleeps = 0, t = 0; const throwing = { v: false };
  const deps: AgentDeps = {
    arbiter: {
      acquire: async () => ({ granted: true, holder: "h", epoch: 1, expiresInMs: 15000, ceiling: 0, drainFloor: 5000 }),
      renew: async () => { renews++; if (throwing.v) throw new Error("arbiter renew: HTTP 503"); return { granted: true, holder: "h", epoch: 1, expiresInMs: 15000, ceiling: 0, drainFloor: 5000 }; },
      release: async () => ({ released: true, holder: "h", epoch: 1, expiresInMs: 0, ceiling: 0, drainFloor: 5000 }),
    },
    chain: { blockHeight: async () => 1000, latestLastValid: async () => 1150 },
    startChild: () => { throw new Error("no child while draining"); }, writeLease: () => {}, removeLease: () => {}, writeState: () => {},
    now: () => t, sleep: async (ms) => { sleeps++; t += ms; }, log: () => {}, newInstance: () => "i",
  };
  const a = new LeaseAgent(deps, { host: "A", ttlMs: 15000, renewMs: 3000, slack: 60, leaseFile: "/f", killAfterMs: 20000, marginMs: 2000, standbyPauseMs: 10000, drainPollMs: 2000 });
  await a.step(); assert.equal(a.phase, "draining");
  throwing.v = true; renews = 0; sleeps = 0;
  for (let i = 0; i < 1000 && a.phase === "draining"; i++) await a.step(); // real runner: while (phase !== "stopping") await step()
  assert.ok(renews <= 20, `draining agent sent ${renews} renews with ${sleeps} sleeps and 0 ms of (agent) time passing: a hot loop against the arbiter`);
});
