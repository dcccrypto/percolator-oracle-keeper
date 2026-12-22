import { test } from "node:test";
import assert from "node:assert/strict";
import { assertLeaseAllows, LeaseRefusal, parseLeaseFile } from "./lease-guard.ts";
import { LeaseAgent, type AgentDeps, type AgentOpts, type Arbiter, type ChildHandle, type LeaseReply } from "./lease-agent.ts";
import { EXPIRY_MARGIN } from "./tx.ts";

// ---------------------------------------------------------------- guard

test("guard: no LEAN_LEASE_FILE = unchanged single-host behaviour", () => {
  assert.doesNotThrow(() => assertLeaseAllows(123, {}));
  assert.doesNotThrow(() => assertLeaseAllows(123, { LEAN_LEASE_FILE: "" }));
});

test("guard: fails closed on every problem, allows only epoch match + lastValid <= ceiling + before deadline", () => {
  const env = { LEAN_LEASE_FILE: "/x/lease.json", LEAN_LEASE_EPOCH: "3" };
  const body = (o: object) => () => JSON.stringify(o);
  const ok = { epoch: 3, ceiling: 1000, deadlineMs: 5000 };
  assert.doesNotThrow(() => assertLeaseAllows(1000, env, 4999, body(ok)));
  const refuses = (lv: number, e: Record<string, string>, now: number, read: (p: string) => string, re: RegExp) =>
    assert.throws(() => assertLeaseAllows(lv, e, now, read), (err: unknown) => err instanceof LeaseRefusal && re.test((err as Error).message));
  refuses(1001, env, 0, body(ok), /above the acked ceiling/);
  refuses(10, env, 5000, body(ok), /deadline passed/);
  refuses(10, env, 0, body({ ...ok, epoch: 4 }), /epoch 4 is not this process's epoch 3/);
  refuses(10, env, 0, () => { throw new Error("ENOENT"); }, /no lease file/);
  refuses(10, env, 0, () => "{nope", /malformed/);
  refuses(10, env, 0, body({ epoch: 3, ceiling: -1, deadlineMs: 9 }), /malformed/);
  refuses(10, env, 0, body({ epoch: 0, ceiling: 5, deadlineMs: 9 }), /malformed/);
  refuses(10, { LEAN_LEASE_FILE: "/x" }, 0, body(ok), /LEAN_LEASE_EPOCH missing/);
  refuses(Number.NaN, env, 0, body(ok), /bad lastValidBlockHeight/);
  assert.equal(parseLeaseFile("null"), null);
});

// ---------------------------------------------------------------- simulation: two agents, one arbiter, one chain, fake time

/** discrete-event clock: sleep() schedules, run() advances to the earliest timer */
class Sim {
  now = 0; private q: { t: number; seq: number; r: () => void }[] = []; private seq = 0;
  sleep = (ms: number) => new Promise<void>((r) => { this.q.push({ t: this.now + Math.max(1, ms), seq: this.seq++, r }); });
  async run(until: number, onTick: () => void) {
    while (this.now < until) {
      await new Promise((r) => setImmediate(r));
      this.q.sort((a, b) => a.t - b.t || a.seq - b.seq);
      const n = this.q.shift(); if (!n) break;
      this.now = n.t; onTick(); n.r();
    }
  }
}

/** in-memory arbiter with the Durable Object's rules (arbiter/src/index.ts); `down` makes it unreachable for one holder prefix */
class FakeArbiter {
  s = { holder: null as string | null, epoch: 0, expiresAt: 0, ceiling: 0, drainFloor: 0, ttl: 15000 };
  down = new Set<string>();
  constructor(private sim: Sim) {}
  for(host: string): Arbiter {
    const gate = <T>(f: () => T): Promise<T> => (this.down.has(host) ? Promise.reject(new Error("unreachable")) : Promise.resolve(f()));
    const view = (x: object = {}): LeaseReply => ({ holder: this.s.holder, epoch: this.s.epoch, expiresInMs: Math.max(0, this.s.expiresAt - this.sim.now), ceiling: this.s.ceiling, drainFloor: this.s.drainFloor, ...x });
    return {
      acquire: (h, ttl) => gate(() => {
        const s = this.s, now = this.sim.now;
        if (!(s.holder === null || now > s.expiresAt) && s.holder !== h) return view({ granted: false });
        if (s.holder !== h) { s.drainFloor = Math.max(s.drainFloor, s.ceiling); s.epoch++; s.holder = h; }
        s.ttl = ttl; s.expiresAt = now + ttl; return view({ granted: true });
      }),
      renew: (h, e, c) => gate(() => {
        const s = this.s; if (s.holder !== h || e !== s.epoch || this.sim.now > s.expiresAt) return view({ granted: false, lost: true });
        s.ceiling = Math.max(s.ceiling, c); s.expiresAt = this.sim.now + s.ttl; return view({ granted: true });
      }),
      release: (h, e) => gate(() => { if (this.s.holder === h && e === this.s.epoch) { this.s.expiresAt = 0; return view({ released: true }); } return view({ released: false }); }),
    };
  }
}

let instanceSeq = 0;

interface Signed { host: string; epoch: number; lastValid: number; atHeight: number; at: number; child: string; childStart: number }

/** one host: agent + a fake keeper child that tries to sign every 500 ms through the REAL guard, reading this host's lease file */
function host(name: string, sim: Sim, arb: FakeArbiter, height: () => number, signed: Signed[], o: Partial<AgentOpts> = {}, files = new Map<string, string>()) {
  const h = { frozen: false, childFrozen: false, orphanChild: false, agent: null as unknown as LeaseAgent, kills: 0, childClockSkewMs: 0, files };
  let n = 0;
  const deps: AgentDeps = {
    arbiter: arb.for(name),
    chain: { blockHeight: async () => height(), latestLastValid: async () => height() + 150 },
    startChild: (env) => {
      const exitCbs: ((c: number | null, s: string | null) => void)[] = [];
      const childId = `${name}-c${++instanceSeq}`, childStart = sim.now; // unique per process, also across agents on one host
      const c: ChildHandle = { pid: ++n, exited: false, onExit: (cb) => exitCbs.push(cb), signal: () => { if (h.orphanChild) return; h.kills++; c.exited = true; exitCbs.forEach((f) => f(null, "SIGTERM")); } };
      (async () => {
        while (!c.exited || h.orphanChild) {
          await sim.sleep(500);
          if (h.childFrozen) continue;
          const lv = height() + 150; // a fresh blockhash
          try { assertLeaseAllows(lv, env, sim.now + h.childClockSkewMs, (p) => { const t = files.get(p); if (t === undefined) throw new Error("ENOENT"); return t; }); signed.push({ host: name, epoch: Number(env.LEAN_LEASE_EPOCH), lastValid: lv, atHeight: height(), at: sim.now, child: childId, childStart }); } catch (e) { if (!(e instanceof LeaseRefusal)) throw e; }
        }
      })();
      return c;
    },
    writeLease: (f, b) => files.set(f, JSON.stringify(b)), removeLease: (f) => files.delete(f), writeState: () => {},
    now: () => sim.now, sleep: sim.sleep, log: () => {}, newInstance: () => `i${++instanceSeq}`, // unique like randomUUID, also across agents on one host
  };
  h.agent = new LeaseAgent(deps, { host: name, ttlMs: 15000, renewMs: 3000, slack: 60, leaseFile: "/run/lease.json", killAfterMs: 20000, marginMs: 2000, standbyPauseMs: 10000, drainPollMs: 2000, ...o });
  (async () => { for (;;) { while (h.frozen) await sim.sleep(250); if (h.agent.phase === "stopping") return; await h.agent.step(); } })();
  return h;
}

/**
 * NDS: two different keeper processes never have transactions that can both land: a process started later signs only at a block height past
 * every lastValid of the earlier processes' transactions (+ margin), and an earlier process signs nothing after a later one started signing.
 * (Inside ONE process the keeper's own in-flight rules apply; across processes nothing is shared, so the drain must cover it.)
 */
function assertNoDoubleSign(signed: Signed[]) {
  for (const later of signed) for (const earlier of signed) {
    if (earlier.child !== later.child && earlier.childStart < later.childStart) assert.ok(later.atHeight > earlier.lastValid + EXPIRY_MARGIN,
      `${later.child} (epoch ${later.epoch}) signed at height ${later.atHeight} while ${earlier.child}'s tx (epoch ${earlier.epoch}, lastValid ${earlier.lastValid}) could still land`);
  }
  const firstOf = new Map<string, Signed>(); for (const s of signed) if (!firstOf.has(s.child)) firstOf.set(s.child, s);
  for (const s of signed) for (const [c, f] of firstOf) if (c !== s.child && s.childStart < f.childStart && s.at > f.at) assert.fail(`${s.child} signed at t=${s.at} after ${c} started signing at t=${f.at}`);
}

const blocksPerSec = 2.5; // ~400 ms blocks
const run = async (scenario: (ctx: { sim: Sim; arb: FakeArbiter; A: ReturnType<typeof host>; B: ReturnType<typeof host>; signed: Signed[]; height: () => number }) => Promise<void>) => {
  const sim = new Sim(), arb = new FakeArbiter(sim), signed: Signed[] = [];
  let stall = 0; const height = () => 1000 + Math.floor((sim.now - stall) * blocksPerSec / 1000);
  const A = host("A", sim, arb, height, signed);
  await sim.run(20_000, () => {}); // A starts first and leads
  const B = host("B", sim, arb, height, signed);
  await scenario({ sim, arb, A, B, signed, height });
  A.agent.requestStop(); B.agent.requestStop();
  await sim.run(sim.now + 60_000, () => {});
  return { signed, A, B, arb };
};

test("sim: leader host dies abruptly (agent and child frozen for ever): standby takes over after the drain, no double-sign", async () => {
  const { signed } = await run(async ({ sim, A, B, signed }) => {
    await sim.run(sim.now + 30_000, () => {});
    assert.equal(A.agent.phase, "leader"); assert.equal(B.agent.phase, "standby");
    const before = signed.length; assert.ok(before > 10, "A signs while leader");
    A.frozen = true; A.childFrozen = true; A.orphanChild = true; // power cut: nothing on A runs any more
    const tDeath = sim.now;
    await sim.run(sim.now + 200_000, () => {});
    assert.equal(B.agent.phase, "leader");
    const firstB = signed.find((s) => s.host === "B")!; assert.ok(firstB, "B signs after takeover");
    const gap = (firstB.at - tDeath) / 1000; assert.ok(gap < 120, `takeover gap ${gap}s`);
  });
  assertNoDoubleSign(signed);
});

test("sim: frozen leader (VM pause) wakes up after the takeover: its orphaned child can no longer sign anything that could land", async () => {
  const { signed } = await run(async ({ sim, A, B }) => {
    await sim.run(sim.now + 30_000, () => {});
    A.frozen = true; A.childFrozen = true; A.orphanChild = true;
    await sim.run(sim.now + 150_000, () => {});
    assert.equal(B.agent.phase, "leader");
    A.childFrozen = false; // the child resumes before its agent notices anything: it reads its old lease file and tries to sign fresh blockhashes
    await sim.run(sim.now + 30_000, () => {});
    A.frozen = false; // the agent wakes up: renew refused -> loses, file removed
    await sim.run(sim.now + 60_000, () => {});
  });
  assertNoDoubleSign(signed);
  assert.equal(signed.filter((s) => s.host === "A" && s.epoch === 1 && s.at > 50_000 + 20_000).length, 0, "A never signs after it lost the lease");
});

test("sim: leader partitioned from the arbiter only (chain still reachable): it stops signing by its deadline; B drains and leads", async () => {
  const { signed } = await run(async ({ sim, arb, A, B }) => {
    await sim.run(sim.now + 30_000, () => {});
    arb.down.add("A");
    await sim.run(sim.now + 200_000, () => {});
    assert.equal(B.agent.phase, "leader");
    assert.notEqual(A.agent.phase, "leader");
    arb.down.delete("A");
    await sim.run(sim.now + 60_000, () => {});
    assert.equal(A.agent.phase, "standby", "A comes back as standby, not as a second leader");
  });
  assertNoDoubleSign(signed);
});

test("sim: arbiter down for everyone: nobody signs (fail closed), then one leader resumes after it returns", async () => {
  const { signed } = await run(async ({ sim, arb, A, B, signed }) => {
    await sim.run(sim.now + 30_000, () => {});
    arb.down.add("A"); arb.down.add("B");
    await sim.run(sim.now + 20_000, () => {});
    const n = signed.length; const t = sim.now;
    await sim.run(sim.now + 120_000, () => {});
    assert.equal(signed.filter((s) => s.at > t).length, 0, "no signatures while the arbiter is down");
    assert.ok(n > 0);
    arb.down.clear();
    await sim.run(sim.now + 200_000, () => {});
    assert.equal([A, B].filter((h) => h.agent.phase === "leader").length, 1);
  });
  assertNoDoubleSign(signed);
});

test("sim: the leader's keeper service exits: lease released, the next leader (either host) drains first", async () => {
  const { signed } = await run(async ({ sim, A, B }) => {
    await sim.run(sim.now + 30_000, () => {});
    A.agent.child!.signal("SIGTERM"); // the service crashed
    await sim.run(sim.now + 200_000, () => {});
    assert.equal([A, B].filter((h) => h.agent.phase === "leader").length, 1);
  });
  assertNoDoubleSign(signed);
});

test("sim: planned stop (SIGTERM to the leader's agent): B takes over, A never signs again", async () => {
  const { signed } = await run(async ({ sim, A, B, signed }) => {
    await sim.run(sim.now + 30_000, () => {});
    const t = sim.now; A.agent.requestStop();
    await sim.run(sim.now + 200_000, () => {});
    assert.equal(B.agent.phase, "leader"); assert.equal(A.agent.phase, "stopping");
    assert.equal(signed.filter((s) => s.host === "A" && s.at > t + 1000).length, 0);
  });
  assertNoDoubleSign(signed);
});

test("sim: chain halts during the drain: the new leader waits (never signs on time alone)", async () => {
  const sim = new Sim(), arb = new FakeArbiter(sim), signed: Signed[] = [];
  let halted = false, frozenAt = 0;
  const height = () => (halted ? frozenAt : 1000 + Math.floor(sim.now * blocksPerSec / 1000));
  const A = host("A", sim, arb, height, signed);
  await sim.run(30_000, () => {});
  const B = host("B", sim, arb, height, signed);
  await sim.run(40_000, () => {});
  frozenAt = height(); halted = true;
  A.frozen = true; A.childFrozen = true; A.orphanChild = true;
  await sim.run(sim.now + 600_000, () => {});
  assert.equal(B.agent.phase, "draining", "B keeps draining while no blocks are produced");
  assert.equal(signed.filter((s) => s.host === "B").length, 0);
  halted = false;
  await sim.run(sim.now + 200_000, () => {});
  assert.equal(B.agent.phase, "leader");
  B.agent.requestStop(); await sim.run(sim.now + 60_000, () => {});
  assertNoDoubleSign(signed);
});

test("sim: frozen leader whose wall clock is wrong (10 min behind): the block-height ceiling alone stops its orphaned child", async () => {
  const { signed } = await run(async ({ sim, A, B }) => {
    await sim.run(sim.now + 30_000, () => {});
    A.childClockSkewMs = -600_000; // the deadline check can no longer help
    A.frozen = true; A.childFrozen = true; A.orphanChild = true;
    await sim.run(sim.now + 150_000, () => {});
    assert.equal(B.agent.phase, "leader");
    A.childFrozen = false;
    await sim.run(sim.now + 30_000, () => {});
  });
  assertNoDoubleSign(signed);
});

test("agent: losing the lease deletes the lease file before stopping the child; the file carries the ACKED ceiling", async () => {
  const sim = new Sim(), arb = new FakeArbiter(sim), signed: Signed[] = [];
  const height = () => 1000 + Math.floor(sim.now * blocksPerSec / 1000);
  const A = host("A", sim, arb, height, signed);
  await sim.run(30_000, () => {});
  assert.equal(A.agent.phase, "leader");
  const f = JSON.parse(A.files.get("/run/lease.json")!);
  assert.equal(f.ceiling, arb.s.ceiling, "file ceiling == the arbiter's acked ceiling");
  assert.equal(f.epoch, arb.s.epoch);
  let fileAtKill: string | undefined = "unset";
  const c = A.agent.child!; const sig = c.signal; c.signal = (x) => { fileAtKill = A.files.get("/run/lease.json"); sig(x); };
  arb.down.add("A");
  await sim.run(sim.now + 40_000, () => {});
  assert.equal(fileAtKill, undefined, "the lease file was gone when the child was signalled");
  assert.equal(A.files.has("/run/lease.json"), false);
  A.agent.requestStop(); arb.down.clear(); await sim.run(sim.now + 30_000, () => {});
});

test("sim: leader loses the lease while nobody else can take it, then comes back first: its new process still drains", async () => {
  const { signed } = await run(async ({ sim, arb, A, B }) => {
    await sim.run(sim.now + 30_000, () => {});
    arb.down.add("A"); arb.down.add("B");
    await sim.run(sim.now + 40_000, () => {});
    assert.notEqual(A.agent.phase, "leader");
    arb.down.delete("A"); // A's link returns first; B is still cut off
    await sim.run(sim.now + 150_000, () => {});
    assert.equal(A.agent.phase, "leader");
  });
  assertNoDoubleSign(signed);
});

test("sim: two agents on ONE host share the lease file; the first agent is killed but its keeper keeps running: the epoch check alone stops it", async () => {
  // the orphan keeper keeps reading the shared file; the second agent writes a fresh deadline and a ceiling above the orphan's
  // blockhashes there, so only the guard's epoch check (LEAN_LEASE_EPOCH vs the file) keeps it from signing next to the new leader
  const sim = new Sim(), arb = new FakeArbiter(sim), signed: Signed[] = [];
  const height = () => 1000 + Math.floor(sim.now * blocksPerSec / 1000);
  const files = new Map<string, string>();
  const A1 = host("A", sim, arb, height, signed, {}, files);
  await sim.run(30_000, () => {});
  assert.equal(A1.agent.phase, "leader");
  A1.frozen = true; A1.orphanChild = true; // SIGKILL of the agent only
  files.delete("/run/lease.json"); // the next agent process unlinks a left-over file at start
  const A2 = host("A", sim, arb, height, signed, {}, files);
  await sim.run(sim.now + 240_000, () => {});
  assert.equal(A2.agent.phase, "leader");
  assert.ok(A2.agent.epoch > A1.agent.epoch);
  assert.ok(signed.some((x) => x.epoch === A2.agent.epoch), "the new leader signs");
  assertNoDoubleSign(signed);
  A2.agent.requestStop(); await sim.run(sim.now + 60_000, () => {});
});

test("agent: the lease file deadline is measured from the renew SEND time, so a slow arbiter reply never extends it past the arbiter's expiry", async () => {
  let t = 0; const ttl = 15000, margin = 2000, slow = 5000; let expiresAt = 0;
  const reply = (x: object): LeaseReply => ({ holder: "h", epoch: 1, expiresInMs: ttl, ceiling: 2000, drainFloor: 0, ...x });
  const deps: AgentDeps = {
    arbiter: {
      acquire: async () => { expiresAt = t + ttl; return reply({ granted: true }); },
      renew: async () => { expiresAt = t + ttl; t += slow; return reply({ granted: true }); }, // processed at once, answer arrives 5 s later
      release: async () => reply({ released: true }),
    },
    chain: { blockHeight: async () => 1000 + Math.floor(t / 400), latestLastValid: async () => 1150 + Math.floor(t / 400) },
    startChild: () => ({ pid: 1, exited: false, onExit: () => {}, signal: () => {} }),
    writeLease: () => {}, removeLease: () => {}, writeState: () => {},
    now: () => t, sleep: async (ms) => { t += ms; }, log: () => {}, newInstance: () => "i",
  };
  const a = new LeaseAgent(deps, { host: "A", ttlMs: ttl, renewMs: 3000, slack: 60, leaseFile: "/f", killAfterMs: 20000, marginMs: margin, standbyPauseMs: 10000, drainPollMs: 2000 });
  for (let i = 0; i < 10 && a.phase !== "leader"; i++) await a.step();
  await a.step();
  assert.equal(a.phase, "leader");
  assert.ok(a.deadlineMs <= expiresAt - margin, `deadline ${a.deadlineMs} past the arbiter expiry ${expiresAt} - margin`);
});

test("agent: refuses a slack outside 0..150 blocks", () => {
  const deps = {} as AgentDeps;
  for (const slack of [-1, 151, 1.5, Number.NaN]) assert.throws(() => new LeaseAgent(deps, { host: "A", ttlMs: 15000, renewMs: 3000, slack, leaseFile: "/f", killAfterMs: 1, marginMs: 1, standbyPauseMs: 1, drainPollMs: 1 }), /slack/);
});
