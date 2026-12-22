// Regression tests from council v22infra-lease-r1 round 2 (attacker + clerk-skeptic seat repros), GREEN after the round-3 fixes.
// ATK2-A1c is replaced by the test of the check that removes its premise (agent and keeper on different chains): see the end of this file.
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

// ------------------------------------------------------------------ A1/A6: the r1 finding-1 fix bounds lastValid by the SAME endpoint's height
test("ATK2-A1 one coherent-but-wrong (height, lastValid) answer from one endpoint still poisons the arbiter ceiling: after a planned stop nobody leads (arbiter + chain healthy)", async () => {
  const clock = { t: 0 }; const arb = new Arb(() => clock.t);
  const real = () => 1_000 + Math.floor(clock.t / 400);
  let bogus = false; // one answer pair from a misbehaving fallback: height and lastValid shifted together (passes lv > h && lv <= h + 300)
  const A = mkAgent("A", clock, arb, { lastValid: () => (bogus ? 400_000_150 : real() + 150), height: () => (bogus ? 400_000_000 : real()) });
  const B = mkAgent("B", clock, arb, { lastValid: () => real() + 150, height: real });
  for (let i = 0; i < 60 && A.agent.phase !== "leader"; i++) await A.agent.step();
  await A.agent.step(); assert.equal(A.agent.phase, "leader");
  bogus = true; await A.agent.step(); bogus = false;
  const poisoned = arb.s.ceiling;
  A.agent.requestStop(); await A.agent.step();
  const t0 = clock.t;
  for (let i = 0; i < 3_000 && B.agent.phase !== "leader"; i++) await B.agent.step();
  assert.equal(B.agent.phase, "leader", `arbiter ceiling ${poisoned} (chain at ${real()}): B still ${B.agent.phase} after ${Math.round((clock.t - t0) / 60_000)} sim-min; drainFloor ${arb.s.drainFloor} is ${arb.s.drainFloor - real()} blocks ahead (DRAIN_STUCK_BLOCKS ${DRAIN_STUCK_BLOCKS} only flags it)`);
});

// ------------------------------------------------------------------ A6: a host that cannot read the chain keeps the lease for ever
test("ATK2-A6a a draining host whose block-height reads fail keeps renewing the lease for ever: the healthy host never leads", async () => {
  const clock = { t: 0 }; const arb = new Arb(() => clock.t);
  const real = () => 1_000 + Math.floor(clock.t / 400);
  const A = mkAgent("A", clock, arb, { lastValid: () => real() + 150, height: () => { throw new Error("cluster mismatch / 429 / endpoint down on host A only"); } });
  const B = mkAgent("B", clock, arb, { lastValid: () => real() + 150, height: real });
  await A.agent.step(); assert.equal(A.agent.phase, "draining", "A got the lease first");
  for (let i = 0; i < 4_000 && B.agent.phase !== "leader"; i++) { await A.agent.step(); await B.agent.step(); }
  const mins = Math.round(clock.t / 60_000);
  assert.equal(B.agent.phase, "leader", `after ${mins} sim-min: A ${A.agent.phase} (epoch ${A.agent.epoch}, holds the lease: ${arb.s.holder}), B ${B.agent.phase}; nobody has signed since t=0`);
});

test("ATK2-A6b a leader whose getEpochInfo fails (new dependency of the r1 fix) keeps the lease with a frozen ceiling: its keepers are refused and the healthy host never leads", async () => {
  const clock = { t: 0 }; const arb = new Arb(() => clock.t);
  const real = () => 1_000 + Math.floor(clock.t / 400);
  let heightDown = false;
  const A = mkAgent("A", clock, arb, { lastValid: () => real() + 150, height: () => { if (heightDown) throw new Error("getEpochInfo: 429"); return real(); } });
  const B = mkAgent("B", clock, arb, { lastValid: () => real() + 150, height: real });
  for (let i = 0; i < 60 && A.agent.phase !== "leader"; i++) await A.agent.step();
  await A.agent.step(); assert.equal(A.agent.phase, "leader");
  assert.ok(keeperCanSign(A, real() + 150, clock.t), "A's keeper signs while healthy");
  heightDown = true; // getLatestBlockhash still answers; only the block-height read fails
  let anyoneSigned = false; const t0 = clock.t;
  for (let i = 0; i < 4_000; i++) {
    await A.agent.step(); await B.agent.step();
    if (clock.t - t0 > 120_000 && (keeperCanSign(A, real() + 150, clock.t) || keeperCanSign(B, real() + 150, clock.t))) { anyoneSigned = true; break; }
  }
  assert.ok(anyoneSigned, `after ${Math.round((clock.t - t0) / 60_000)} sim-min nobody can sign: A ${A.agent.phase} holds the lease (ceiling ${arb.s.ceiling}, chain ${real()}, a fresh tx needs lastValid ${real() + 150}), B ${B.agent.phase}`);
});

// ------------------------------------------------------------------ the agent's own RPC under the documented mainnet cluster name
function fakeNode(genesis: string) {
  let slot = 1000;
  return (async (_url: string, init?: { body?: string }) => {
    const req = JSON.parse(String(init?.body ?? "{}"));
    const one = (r: { id: number; method: string }) => {
      slot++;
      const result = r.method === "getGenesisHash" ? genesis : r.method === "getSlot" ? slot : r.method === "getHealth" ? "ok"
        : r.method === "getEpochInfo" ? { absoluteSlot: slot, blockHeight: slot - 100, epoch: 1, slotIndex: 1, slotsInEpoch: 432000, transactionCount: 1 }
        : r.method === "getLatestBlockhash" ? { context: { slot }, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: slot + 50 } }
        : r.method === "getBlockHeight" ? slot - 100 : null;
      return { jsonrpc: "2.0", id: r.id, result };
    };
    const body = Array.isArray(req) ? req.map(one) : one(req);
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`no answer within ${ms} ms`)), ms).unref())]);

test("ATK2-A6c lease-agent main() with LEAN_CLUSTER=mainnet-beta (the documented name; lean-service.sh and the keeper accept it) vets its RPC against the DEVNET genesis: no block height ever (draining for ever, ATK2-A6a)", async () => {
  const env = { LEAN_RPC_FALLBACKS: "off", LEAN_RPC_PACE: "0", LEAN_RPC_KEEPALIVE: "0" };
  // control: the canonical name works against a mainnet node
  const ok = await buildLeanRpc({ cluster: "mainnet", primary: "https://rpc.mainnet.invalid", env, base: fakeNode(GENESIS_HASH.mainnet) as never });
  const hOk = (await within(ok.conn.getEpochInfo("confirmed"), 5_000)).blockHeight ?? -1;
  assert.ok(hOk > 0, "control: mainnet cluster name reads the block height");
  // what main() does: `(env.LEAN_CLUSTER ?? "devnet") as "devnet" | "mainnet" | "local"`, no alias mapping (config.ts maps mainnet-beta -> mainnet, the agent does not)
  const agentRpc = await buildLeanRpc({ cluster: "mainnet-beta" as never, primary: "https://rpc.mainnet.invalid", env, base: fakeNode(GENESIS_HASH.mainnet) as never });
  let h: number | string;
  try { h = (await within(agentRpc.conn.getEpochInfo("confirmed"), 8_000)).blockHeight ?? "no blockHeight"; } catch (e) { h = `error: ${(e as Error).message.slice(0, 160)}`; }
  assert.equal(typeof h, "number", `agent chain.blockHeight() under LEAN_CLUSTER=mainnet-beta against a real-mainnet-genesis node: ${h}`);
});

// ------------------------------------------------------------------ config vs guard disagree on a whitespace LEAN_LEASE_FILE
test("ATK2-NOTE config refusal and guard disagree on LEAN_LEASE_FILE=' ': the guard is ON (refuses) but LEAN_ROLE=all (unguarded vendored signers) is accepted", () => {
  const HERE = path.dirname(fileURLToPath(import.meta.url));
  const FIX = JSON.parse(fs.readFileSync(path.join(HERE, "__fixtures__/local-opened.json"), "utf8"));
  const e = { LEAN_LEASE_FILE: " ", LEAN_LEASE_EPOCH: "1" };
  assert.throws(() => assertLeaseAllows(100, e, 0, () => { throw new Error("ENOENT"); }), LeaseRefusal, "guard treats ' ' as a lease file");
  let accepted = false; try { accepted = loadLeanConfig(FIX, { ...e }).role === "all"; } catch { accepted = false; }
  assert.equal(accepted, false, "config accepted LEAN_ROLE=all while the guard is active (leased mode)");
});

// ------------------------------------------------------------------ the same config with the container's default fallbacks (deploy/lean/entry.sh on keeper#569:
// LEAN_RPC_URL_FILE set -> LEAN_RPC_FALLBACKS defaults to the two public DEVNET endpoints)
function routedNode(byHost: Record<string, string>, heights: Record<string, number>) {
  return (async (url: string, init?: { body?: string }) => {
    const host = new URL(url).host; const g = byHost[host]; const h = heights[host];
    const req = JSON.parse(String(init?.body ?? "{}"));
    const one = (r: { id: number; method: string }) => {
      const slot = h + 20_000_000;
      const result = r.method === "getGenesisHash" ? g : r.method === "getSlot" ? slot : r.method === "getHealth" ? "ok"
        : r.method === "getEpochInfo" ? { absoluteSlot: slot, blockHeight: h, epoch: 1, slotIndex: 1, slotsInEpoch: 432000, transactionCount: 1 }
        : r.method === "getLatestBlockhash" ? { context: { slot }, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: h + 150 } } : null;
      return { jsonrpc: "2.0", id: r.id, result };
    };
    return new Response(JSON.stringify(Array.isArray(req) ? req.map(one) : one(req)), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}
test("ATK2-A1b LEAN_CLUSTER=mainnet-beta + entry.sh default devnet fallbacks: the agent drains and sets the ceiling on DEVNET heights while its keepers sign on MAINNET", async () => {
  const MAIN_H = 300_000_000, DEV_H = 370_000_000; // illustrative: two independent chains, different heights and halts
  const base = routedNode({ "rpc.mainnet.invalid": GENESIS_HASH.mainnet, "api.devnet.solana.com": GENESIS_HASH.devnet, "devnet.rpcpool.com": GENESIS_HASH.devnet },
    { "rpc.mainnet.invalid": MAIN_H, "api.devnet.solana.com": DEV_H, "devnet.rpcpool.com": DEV_H });
  const env = { LEAN_RPC_FALLBACKS: "https://api.devnet.solana.com,https://devnet.rpcpool.com", LEAN_RPC_PACE: "0", LEAN_RPC_KEEPALIVE: "0" };
  const agentRpc = await buildLeanRpc({ cluster: "mainnet-beta" as never, primary: "https://rpc.mainnet.invalid", env, base: base as never });
  let h: number | string;
  try { h = (await within(agentRpc.conn.getEpochInfo("confirmed"), 8_000)).blockHeight ?? "no blockHeight"; } catch (e) { h = `error: ${(e as Error).message.slice(0, 160)}`; }
  // property needed: the agent's drain/ceiling heights come from the chain its keepers sign on (mainnet), or it reads nothing
  assert.notEqual(h, DEV_H, `the lease agent's chain.blockHeight() answered ${h} = the DEVNET height (mainnet is at ${MAIN_H}): drain floor and ceiling are measured on another chain`);
});

test("ATK2-A1c premise removed: a leased keeper whose chain differs from the lease agent's refuses to start; without a lease nothing changes", () => {
  const env = { LEAN_LEASE_FILE: "/run/lease.json", LEAN_LEASE_EPOCH: "1", LEAN_LEASE_GENESIS: GENESIS_HASH.devnet };
  assert.throws(() => assertLeaseChain(GENESIS_HASH.mainnet, env), LeaseRefusal, "agent on devnet, keeper on mainnet must refuse");
  assert.throws(() => assertLeaseChain(GENESIS_HASH.mainnet, { ...env, LEAN_LEASE_GENESIS: undefined }), LeaseRefusal, "a leased keeper without the agent's genesis must refuse");
  assert.doesNotThrow(() => assertLeaseChain(GENESIS_HASH.devnet, env));
  assert.doesNotThrow(() => assertLeaseChain(GENESIS_HASH.mainnet, {}), "single host: unchanged");
});

// ---------------------------------------------------------------- clerk-skeptic seat

// CS-1: leader exits alone, a keeper in the group ignores SIGTERM. lose() must escalate to SIGKILL and must not release the lease before the group is gone.
test("CS-1 lose(): group member ignoring SIGTERM after the leader died alone -> SIGKILL, release only after group dead", async () => {
  let t = 0; const ev: string[] = []; let groupUp = true; let exitCb: any = null;
  const rep = (x: object): LeaseReply => ({ holder: "h", epoch: 1, expiresInMs: 15000, ceiling: 2000, drainFloor: 0, ...x });
  const child: any = { pid: 1, exited: false, onExit: (cb: any) => { exitCb = cb; },
    signal: (s: string) => { ev.push(s); if (s === "SIGKILL") groupUp = false; },
    groupAlive: () => groupUp };
  const deps: AgentDeps = {
    arbiter: { acquire: async () => rep({ granted: true }), renew: async () => rep({ granted: true }), release: async () => { ev.push(groupUp ? "RELEASE-WHILE-GROUP-ALIVE" : "release"); return rep({ released: true }); } },
    chain: { blockHeight: async () => 1000 + Math.floor(t / 400), latestLastValid: async () => 1150 + Math.floor(t / 400) },
    startChild: () => child, writeLease: () => {}, removeLease: () => {}, writeState: () => {},
    now: () => t, sleep: async (ms) => { t += ms; }, log: () => {}, newInstance: () => "i",
  };
  const a = new LeaseAgent(deps, { host: "A", ttlMs: 15000, renewMs: 3000, slack: 60, leaseFile: "/f", killAfterMs: 20000, marginMs: 2000, standbyPauseMs: 10000, drainPollMs: 2000 });
  for (let i = 0; i < 20 && a.phase !== "leader"; i++) await a.step();
  await a.step(); assert.equal(a.phase, "leader");
  child.exited = true; exitCb(1, null); // leader dead, group still up
  await a.step();
  assert.deepEqual(ev, ["SIGTERM", "SIGKILL", "release"], JSON.stringify(ev));
});
