/**
 * lean/lease-agent.ts — runs the keeper service only while this host holds the lease, so two redundant keeper hosts never double-sign
 * (v22-infra LEASE-DESIGN.md; the sign-time check is lease-guard.ts).
 *
 *   standby  -> acquire (holder = LEASE_HOST/<random per instance>) until granted (epoch e, drainFloor f)
 *   draining -> keep renewing (ceiling unchanged) until the chain's confirmed block height > f + EXPIRY_MARGIN: every transaction of the
 *               previous epochs had lastValid <= f, so each is landed or dead for ever before this host signs anything
 *   leader   -> every renewMs: L = lastValidBlockHeight of the latest blockhash; renew with ceiling L + slack; on the ack, write the lease file
 *               {epoch, ceiling = ACKED ceiling, deadlineMs = send time + ttl - margin} (atomic rename); start the child once (env LEAN_LEASE_FILE,
 *               LEAN_LEASE_EPOCH). A renewal refused, or none acked before the deadline -> lose.
 *   lose     -> delete the lease file FIRST (the guard refuses at once), SIGTERM the child's process group, SIGKILL after killAfterMs, release,
 *               new instance id (a reacquire is always a new epoch with a drain), back to standby after a pause.
 *   child exits by itself while leader -> lose (strict: the next leader, maybe the other host, drains first).
 *   SIGTERM/SIGINT to the agent -> lose, then exit 0.
 *
 * Env: LEASE_URL (https://lease.percolator.trade), LEASE_NAME (e.g. devnet/keeper), LEASE_SECRET_FILE (HMAC secret, first line; never printed),
 *      LEASE_HOST (default hostname), LEASE_TTL_MS (15000), LEASE_RENEW_MS (3000), LEASE_SLACK_BLOCKS (60), LEASE_STATE_FILE (status json for health),
 *      LEAN_LEASE_FILE (where the guard reads the lease; default $SVC_DIR/run/lease.json), plus the keeper's RPC env (LEAN_CLUSTER, LEAN_RPC_URL, LEAN_RPC_FALLBACKS).
 * Usage: tsx src/lean/lease-agent.ts -- <child command...>
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EXPIRY_MARGIN } from "./tx.ts";
import type { FetchLike } from "../rpc-failover.ts";
import type { LeanCluster } from "./config.ts";

/** A blockhash's lastValidBlockHeight is ~150 above the current block height. An answer further ahead than this is a broken or foreign
 *  endpoint: the agent never sends it to the arbiter, whose ceiling is a max that every later epoch must drain past (one bad value
 *  would otherwise block every future leader). */
export const MAX_LASTVALID_AHEAD = 300;
/** LEASE_SLACK_BLOCKS upper bound (integer 0..MAX_SLACK_BLOCKS) */
export const MAX_SLACK_BLOCKS = 150;
/** a drain longer than this many blocks cannot come from a healthy previous epoch (<= MAX_LASTVALID_AHEAD + slack + margin): flag it for an operator */
export const DRAIN_STUCK_BLOCKS = 2 * (MAX_LASTVALID_AHEAD + MAX_SLACK_BLOCKS);
/** a block height read may run ahead of the last accepted one by at most elapsed / minBlockMs + HEIGHT_SLACK blocks (a lagging node read
 *  earlier, a faster local validator); anything further is not this chain (a foreign or broken endpoint) and is ignored */
export const HEIGHT_SLACK = 300;
/** defaults: Solana produces at most one block per ~400 ms slot (300 leaves room); a host that cannot read the chain for BLIND_MS gives the lease up */
export const DEFAULT_MIN_BLOCK_MS = 300;
export const DEFAULT_BLIND_MS = 60_000;

export interface LeaseReply { granted?: boolean; lost?: boolean; released?: boolean; holder: string | null; epoch: number; expiresInMs: number; ceiling: number; drainFloor: number }
export interface Arbiter {
  acquire(holder: string, ttlMs: number): Promise<LeaseReply>;
  renew(holder: string, epoch: number, ceiling: number): Promise<LeaseReply>;
  release(holder: string, epoch: number): Promise<LeaseReply>;
}
export interface Chain { blockHeight(): Promise<number>; latestLastValid(): Promise<number> }
export interface ChildHandle {
  pid: number | undefined; exited: boolean; onExit(cb: (code: number | null, sig: string | null) => void): void;
  /** signal the child's whole process group (the service and every keeper it started) */
  signal(sig: NodeJS.Signals): void;
  /** true while any member of the child's process group is alive (the group leader may have exited alone); absent = the child only */
  groupAlive?(): boolean;
}
export interface AgentDeps {
  arbiter: Arbiter; chain: Chain;
  startChild(env: Record<string, string>): ChildHandle;
  writeLease(file: string, body: object): void; removeLease(file: string): void; writeState(body: object): void;
  now(): number; sleep(ms: number): Promise<void>; log(l: string): void; newInstance(): string;
  /** monotonic milliseconds (performance.now in production) for elapsed-time rules; absent = now() with backward steps ignored. A suspended host stops it, so mono() also counts the forward wall delta */
  mono?(): number;
}
export interface AgentOpts {
  host: string; ttlMs: number; renewMs: number; slack: number; leaseFile: string; killAfterMs: number; marginMs: number; standbyPauseMs: number; drainPollMs: number;
  /** fastest plausible block interval (ms) for the height plausibility bound; default DEFAULT_MIN_BLOCK_MS */
  minBlockMs?: number;
  /** a draining host without a usable height read, or a leader whose ceiling was not raised, for this long releases the lease; default DEFAULT_BLIND_MS */
  blindMs?: number;
  /** extra env for the child (e.g. LEAN_LEASE_GENESIS: the chain the agent measured heights on) */
  childEnv?: Record<string, string>;
}

type Phase = "standby" | "draining" | "leader" | "stopping";

export class LeaseAgent {
  phase: Phase = "standby";
  holder: string; epoch = 0; drainFloor = 0; ceiling = 0; deadlineMs = 0;
  child: ChildHandle | null = null;
  private stopRequested = false; private childDied = false;
  /** last accepted block height and when it was read (any phase; the chain height is global, so it survives a lost lease), and the FIRST accepted
   *  read of this process (the anchor: a run of answers each just inside the per-read bound cannot drift further than the anchor bound) */
  private lastH = -1; private lastHAt = 0; private anchorH = -1; private anchorAt = 0;
  /** elapsed-time clock state (see mono()) */
  private monoBase = 0; private monoPrev: number | null = null; private wallPrev: number | null = null;
  /** draining: since when no usable height read; leader: when the ceiling was last raised */
  private blindSince = 0; private raisedAt = 0;
  readonly history: string[] = [];

  constructor(readonly d: AgentDeps, readonly o: AgentOpts) {
    if (!Number.isSafeInteger(o.slack) || o.slack < 0 || o.slack > MAX_SLACK_BLOCKS) throw new Error(`slack must be an integer 0..${MAX_SLACK_BLOCKS} blocks`);
    this.holder = `${o.host}/${d.newInstance()}`;
  }

  private state(extra: object = {}) {
    this.d.writeState({ at: new Date(this.d.now()).toISOString(), phase: this.phase, holder: this.holder, epoch: this.epoch, ceiling: this.ceiling, drainFloor: this.drainFloor, childPid: this.child?.pid ?? null, ...extra });
  }
  private note(l: string) { this.history.push(`${this.phase}: ${l}`); this.d.log(`lease-agent [${this.phase} e${this.epoch}] ${l}`); }

  requestStop() { this.stopRequested = true; }

  private get minBlockMs() { return this.o.minBlockMs ?? DEFAULT_MIN_BLOCK_MS; }
  private get blindMs() { return this.o.blindMs ?? DEFAULT_BLIND_MS; }
  /** elapsed-time base for every rule that measures durations (height bound, blind timers, kill wait): never runs backwards. Each interval between two
   *  calls counts as the LARGER of the monotonic delta and the forward wall-clock delta. A wall clock stepped BACK adds nothing (the monotonic delta
   *  counts), so true heights stay plausible (r3 finding 1). A HOST SUSPEND stops the monotonic clock but not the wall clock or the chain, so the wall
   *  delta counts and the first read after resume is not rejected as implausible (r4: the standby was blind for ~3x the suspend). Price: a wall clock
   *  stepped FORWARD by F with no suspend loosens the height bound by F / minBlockMs blocks (relies on the RPC being honest, like the first read).
   *  Deadlines in the lease file stay wall-clock (the guard reads Date.now). */
  private mono(): number {
    const m = this.d.mono ? this.d.mono() : null, w = this.d.now();
    const dm = m !== null && this.monoPrev !== null ? Math.max(0, m - this.monoPrev) : 0;
    const dw = this.wallPrev !== null ? Math.max(0, w - this.wallPrev) : 0;
    this.monoBase += Math.max(dm, dw);
    this.monoPrev = m; this.wallPrev = w;
    return this.monoBase;
  }
  /** the highest block height the chain can have reached by now (null before the first read): within elapsed / minBlockMs of the last accepted read,
   *  or of the first read of this process plus HEIGHT_SLACK (a lagging node read earlier) */
  private maxPlausibleHeight(): number | null {
    if (this.lastH < 0) return null;
    const t = this.mono(), blocks = (since: number) => Math.ceil(Math.max(0, t - since) / this.minBlockMs);
    return Math.max(this.lastH + blocks(this.lastHAt), this.anchorH + blocks(this.anchorAt) + HEIGHT_SLACK);
  }
  /** one block height read; null when it fails or is implausible (ahead of what the chain can have reached). A LOWER height than the last one
   *  (a lagging node) is returned as read, which only lengthens a drain, but does not lower lastH. */
  private async readHeight(): Promise<number | null> {
    let h: number;
    try { h = await this.d.chain.blockHeight(); } catch (e) { this.note(`block height unknown: ${(e as Error).message}`); return null; }
    const max = this.maxPlausibleHeight();
    if (!Number.isSafeInteger(h) || h < 0 || (max !== null && h > max)) { this.note(`implausible block height ${h} (at most ${max} reachable since the last read): ignored`); return null; }
    if (this.anchorH < 0) { this.anchorH = h; this.anchorAt = this.mono(); }
    if (h > this.lastH) { this.lastH = h; this.lastHAt = this.mono(); }
    return h;
  }

  /** one acquire attempt; true when granted (phase -> draining) */
  async tryAcquire(): Promise<boolean> {
    let r: LeaseReply;
    try { r = await this.d.arbiter.acquire(this.holder, this.o.ttlMs); } catch (e) { this.note(`acquire failed: ${(e as Error).message}`); this.state({ arbiterError: (e as Error).message.slice(0, 120) }); return false; }
    if (!r.granted) { this.state({ leader: r.holder, leaderExpiresInMs: r.expiresInMs }); return false; }
    this.epoch = r.epoch; this.drainFloor = r.drainFloor; this.ceiling = r.ceiling; this.deadlineMs = this.d.now() + this.o.ttlMs - this.o.marginMs;
    this.phase = "draining"; this.note(`granted epoch ${r.epoch}; draining until block height > ${r.drainFloor + EXPIRY_MARGIN}`); this.state();
    return true;
  }

  /** renew; ceiling 0 = keep the stored one. Returns the acked ceiling, or null when the lease is lost / not acked */
  async renew(ceiling: number): Promise<number | null> {
    const sent = this.d.now();
    let r: LeaseReply;
    try { r = await this.d.arbiter.renew(this.holder, this.epoch, ceiling); } catch (e) { this.note(`renew failed: ${(e as Error).message}`); return null; }
    if (!r.granted || r.epoch !== this.epoch) { this.note(`renew refused (holder ${r.holder}, epoch ${r.epoch})`); this.deadlineMs = 0; return null; }
    this.deadlineMs = sent + this.o.ttlMs - this.o.marginMs; // measured from the SEND time: the arbiter's expiry is later than this
    return r.ceiling;
  }

  /** lose the lease: the file first (the guard refuses at once), then the child, then release */
  async lose(why: string): Promise<void> {
    const wasEpoch = this.epoch;
    this.note(`losing lease: ${why}`);
    this.d.removeLease(this.o.leaseFile);
    const c = this.child;
    if (c) {
      // the WHOLE group, even when its leader already exited: keepers outliving lean-service.sh must not run on (the guard refuses them
      // anyway once the file is gone, but they would share the restart journal with this host's next epoch)
      const alive = () => !c.exited || (c.groupAlive?.() ?? false);
      c.signal("SIGTERM");
      const t0 = this.mono();
      while (alive() && this.mono() - t0 < this.o.killAfterMs) await this.d.sleep(200);
      if (alive()) {
        this.note("keeper service ignored SIGTERM: SIGKILL"); c.signal("SIGKILL");
        const t1 = this.mono();
        while (alive() && this.mono() - t1 < this.o.killAfterMs) await this.d.sleep(100);
        // a SIGKILLed process never runs user code again (it can sign nothing new); what it already sent is covered by the next drain.
        // A member still visible here is a zombie (exited, not yet reaped) or stuck in the kernel: go on rather than hold the host for ever.
        if (alive()) this.note("process group still visible after SIGKILL (zombie / uninterruptible): continuing");
      }
    }
    this.child = null;
    if (wasEpoch > 0) { try { await this.d.arbiter.release(this.holder, wasEpoch); } catch { /* expiry frees it anyway */ } }
    this.holder = `${this.o.host}/${this.d.newInstance()}`; // never reacquire under the old identity: a new epoch, a new drain
    this.epoch = 0; this.ceiling = 0; this.deadlineMs = 0; this.childDied = false; this.blindSince = 0; this.raisedAt = 0;
    this.phase = this.stopRequested ? "stopping" : "standby"; this.state({ lost: why });
  }

  /** one step of the state machine; the runner calls it in a loop */
  async step(): Promise<void> {
    if (this.stopRequested && this.phase !== "stopping") { await this.lose("agent stopping"); return; }
    if (this.phase === "standby") {
      // keep the height bound fresh while waiting, so the first read of a takeover is already bounded (its failure is harmless here)
      await this.readHeight();
      if (!(await this.tryAcquire())) await this.d.sleep(this.o.renewMs);
      return;
    }
    if (this.phase === "draining") {
      if (this.d.now() >= this.deadlineMs) { await this.lose("lease deadline passed while draining"); await this.d.sleep(this.o.standbyPauseMs); return; }
      if ((await this.renew(0)) === null) {
        if (this.deadlineMs === 0 || this.d.now() >= this.deadlineMs) { await this.lose("renewal refused while draining"); await this.d.sleep(this.o.standbyPauseMs); }
        else await this.d.sleep(Math.min(this.o.renewMs, 1000)); // an arbiter failing fast: retry at a bounded rate, not a hot loop
        return;
      }
      const h = await this.readHeight();
      if (h === null) {
        const t = this.mono();
        if (this.blindSince === 0) this.blindSince = t;
        if (t - this.blindSince >= this.blindMs) { await this.lose(`no usable block height for ${Math.round((t - this.blindSince) / 1000)} s while draining`); await this.d.sleep(this.o.standbyPauseMs); return; }
        this.state({ heightUnknownMs: t - this.blindSince }); await this.d.sleep(this.o.drainPollMs); return;
      }
      this.blindSince = 0;
      if (h > this.drainFloor + EXPIRY_MARGIN) { this.phase = "leader"; this.raisedAt = this.mono(); this.note(`drained at block height ${h}`); }
      else {
        const waitBlocks = this.drainFloor + EXPIRY_MARGIN + 1 - h;
        // never shortened (that would break the no-double-sign proof): an operator renames the lease (runbook) after checking the old holder is dead
        const drainStuck = waitBlocks > DRAIN_STUCK_BLOCKS;
        if (drainStuck) this.note(`drain floor ${this.drainFloor} is ${waitBlocks} blocks ahead of the chain: not reachable by a healthy previous epoch (operator action)`);
        this.state({ blockHeight: h, waitBlocks, ...(drainStuck ? { drainStuck: true } : {}) }); await this.d.sleep(this.o.drainPollMs); return;
      }
    }
    if (this.phase === "leader") {
      if (this.childDied) { await this.lose("keeper service exited"); await this.d.sleep(this.o.standbyPauseMs); return; }
      let L: number | null = null;
      let lv: number | null = null;
      try { lv = await this.d.chain.latestLastValid(); } catch (e) { this.note(`latest blockhash unknown: ${(e as Error).message}`); }
      if (lv !== null) {
        // bound lastValid by a block height this chain can have: a fresh read, or (read failed / implausible) the highest height reachable
        // since the last accepted read. Only raising the ceiling depends on this; safety does not (a higher ceiling only lengthens the next drain).
        const h = await this.readHeight();
        const lo = h ?? this.lastH, hi = (h ?? this.maxPlausibleHeight() ?? -1) + MAX_LASTVALID_AHEAD;
        if (Number.isSafeInteger(lv) && lo >= 0 && lv > lo && lv <= hi) L = lv;
        else this.note(`implausible lastValidBlockHeight ${lv} (block height ${h ?? `unknown, last ${this.lastH}`}): ceiling not raised`);
      }
      if (L === null && this.mono() - this.raisedAt >= this.blindMs) {
        await this.lose(`ceiling not raised for ${Math.round((this.mono() - this.raisedAt) / 1000)} s (chain unreadable from this host)`); await this.d.sleep(this.o.standbyPauseMs); return;
      }
      // without a fresh L, renew with the ceiling unchanged (liveness of the lease; the guard keeps refusing above it)
      const acked = await this.renew(L === null ? 0 : L + this.o.slack);
      if (acked === null) {
        if (this.deadlineMs === 0 || this.d.now() >= this.deadlineMs) { await this.lose("renewal refused or not acked before the deadline"); await this.d.sleep(this.o.standbyPauseMs); return; }
        await this.d.sleep(Math.min(this.o.renewMs, 1000)); return; // retry soon; the file keeps its old (shorter) deadline
      }
      this.ceiling = acked;
      if (L !== null) this.raisedAt = this.mono();
      this.d.writeLease(this.o.leaseFile, { epoch: this.epoch, ceiling: acked, deadlineMs: this.deadlineMs, holder: this.holder });
      if (!this.child) {
        const c = this.d.startChild({ ...(this.o.childEnv ?? {}), LEAN_LEASE_FILE: this.o.leaseFile, LEAN_LEASE_EPOCH: String(this.epoch) });
        c.onExit((code, sig) => { if (this.child === c) { this.childDied = true; this.note(`child exited code ${code} signal ${sig}`); } });
        this.child = c; this.note(`started keeper service pid ${c.pid}`);
      }
      this.state({ deadlineInMs: this.deadlineMs - this.d.now() });
      await this.d.sleep(this.o.renewMs);
    }
  }
}

// ---------------------------------------------------------------- real dependencies

/** HMAC client for the arbiter (arbiter/src/index.ts in percolator-infra) */
export function httpArbiter(url: string, name: string, secret: string, fetchImpl: typeof fetch = fetch, timeoutMs = 4000): Arbiter {
  const call = async (op: string, body: object): Promise<LeaseReply> => {
    const raw = JSON.stringify({ ...body, ts: Date.now(), nonce: randomUUID() });
    const sig = createHmac("sha256", secret).update(`${name}\n${op}\n${raw}`).digest("hex");
    const r = await fetchImpl(`${url.replace(/\/$/, "")}/v1/lease/${name}/${op}`, { method: "POST", body: raw, headers: { "x-lease-sig": sig, "content-type": "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
    const j = (await r.json().catch(() => null)) as (LeaseReply & { error?: string }) | null;
    if (!r.ok || !j || typeof j.epoch !== "number") throw new Error(`arbiter ${op}: HTTP ${r.status}${j?.error ? ` ${j.error}` : ""}`);
    return j;
  };
  return {
    acquire: (holder, ttlMs) => call("acquire", { holder, ttlMs }),
    renew: (holder, epoch, ceiling) => call("renew", { holder, epoch, ceiling }),
    release: (holder, epoch) => call("release", { holder, epoch }),
  };
}

/**
 * The agent's view of the chain: the keeper's cluster name rules (mainnet-beta = mainnet), the cluster's genesis checked before anything else, and
 * block heights only from that RPC. A transient RPC failure at boot is retried (onWait reports it, e.g. to health); a cluster MISMATCH is permanent
 * and thrown (never measure a drain on another chain).
 */
export async function agentChain(env: Readonly<Record<string, string | undefined>>, o: { base?: FetchLike; log?: (l: string) => void; onWait?: (why: string) => void; sleep?: (ms: number) => Promise<void>; retryMs?: number } = {}): Promise<{ chain: Chain; genesis: string; cluster: LeanCluster }> {
  const { buildLeanRpc, assertBootCluster } = await import("./rpc.ts");
  const { parseLeanCluster } = await import("./config.ts");
  const cluster = parseLeanCluster(env.LEAN_CLUSTER ?? "devnet", undefined);
  if (cluster !== "devnet" && !env.LEAN_RPC_URL?.trim()) throw new Error(`LEAN_RPC_URL is required for LEAN_CLUSTER=${cluster}`);
  const rpc = await buildLeanRpc({ cluster, primary: env.LEAN_RPC_URL?.trim() || "https://api.devnet.solana.com", env, log: o.log, base: o.base });
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let genesis: string;
  for (;;) {
    try { await assertBootCluster(rpc, cluster, null); genesis = await rpc.conn.getGenesisHash(); break; } catch (e) {
      const m = (e as Error).message;
      if (/refusing to sign/i.test(m)) throw e; // another cluster: permanent
      o.onWait?.(`rpc not ready: ${m}`); await sleep(o.retryMs ?? 5_000);
    }
  }
  const chain: Chain = {
    blockHeight: async () => (await rpc.conn.getEpochInfo("confirmed")).blockHeight ?? Promise.reject(new Error("no blockHeight")),
    latestLastValid: async () => (await rpc.conn.getLatestBlockhash("confirmed")).lastValidBlockHeight,
  };
  return { chain, genesis, cluster };
}

/** true while any process of group `pgid` exists (kill(-pgid, 0)); EPERM = it exists but belongs to another user */
export function processGroupAlive(pgid: number, kill: (pid: number, sig: number) => void = process.kill): boolean {
  try { kill(-pgid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

export function atomicWriteJson(file: string, body: object): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const sep = argv.indexOf("--");
  const cmd = sep >= 0 ? argv.slice(sep + 1) : [];
  if (!cmd.length) throw new Error("usage: lease-agent.ts -- <child command...>");
  const env = process.env;
  const need = (k: string) => { const v = env[k]?.trim(); if (!v) throw new Error(`${k} is required`); return v; };
  const secret = fs.readFileSync(need("LEASE_SECRET_FILE"), "utf8").split("\n")[0].trim();
  if (secret.length < 32) throw new Error("LEASE_SECRET_FILE: secret too short");
  const svc = env.SVC_DIR ?? "/data";
  const leaseFile = env.LEAN_LEASE_FILE ?? path.join(svc, "run", "lease.json");
  const stateFile = env.LEASE_STATE_FILE ?? path.join(svc, "run", "lease-agent.json");
  fs.mkdirSync(path.dirname(leaseFile), { recursive: true });
  try { fs.unlinkSync(leaseFile); } catch { /* none */ } // a file left by a previous run never authorises this one (its epoch differs anyway)
  const writeBoot = (bootError: string) => { try { atomicWriteJson(stateFile, { at: new Date().toISOString(), phase: "booting", bootError: bootError.slice(0, 160) }); } catch { /* health only */ } };
  const { chain, genesis } = await agentChain(env, { log: (l) => console.log(l), onWait: writeBoot });
  const deps: AgentDeps = {
    arbiter: httpArbiter(need("LEASE_URL"), need("LEASE_NAME"), secret),
    chain,
    startChild: (extra) => {
      const p: ChildProcess = spawn(cmd[0], cmd.slice(1), { stdio: "inherit", detached: true, env: { ...env, ...extra } });
      const h: ChildHandle = {
        pid: p.pid, exited: false,
        onExit: (cb) => { p.on("exit", (code, sig) => { h.exited = true; cb(code, sig); }); },
        signal: (s) => { try { if (p.pid) process.kill(-p.pid, s); } catch { /* gone */ } }, // the whole process group: lean-service.sh and its keepers
        groupAlive: () => (p.pid ? processGroupAlive(p.pid) : false),
      };
      p.on("exit", () => { h.exited = true; });
      return h;
    },
    writeLease: atomicWriteJson,
    removeLease: (f) => { try { fs.unlinkSync(f); } catch { /* none */ } },
    writeState: (b) => { try { atomicWriteJson(stateFile, b); } catch { /* health only */ } },
    now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), log: (l) => console.log(`${new Date().toISOString()} ${l}`), newInstance: () => randomUUID().slice(0, 8),
    mono: () => performance.now(),
  };
  const num = (k: string, d: number) => { const v = Number(env[k] ?? d); if (!Number.isFinite(v) || v <= 0) throw new Error(`${k} invalid`); return v; };
  const slack = Number(env.LEASE_SLACK_BLOCKS ?? 60);
  if (!Number.isSafeInteger(slack) || slack < 0 || slack > MAX_SLACK_BLOCKS) throw new Error(`LEASE_SLACK_BLOCKS must be an integer 0..${MAX_SLACK_BLOCKS}`);
  const opts: AgentOpts = {
    host: env.LEASE_HOST ?? os.hostname(), ttlMs: num("LEASE_TTL_MS", 15_000), renewMs: num("LEASE_RENEW_MS", 3_000), slack,
    leaseFile, killAfterMs: num("LEASE_KILL_AFTER_MS", 20_000), marginMs: num("LEASE_MARGIN_MS", 2_000), standbyPauseMs: num("LEASE_STANDBY_PAUSE_MS", 10_000), drainPollMs: 2_000,
    minBlockMs: num("LEASE_MIN_BLOCK_MS", DEFAULT_MIN_BLOCK_MS), blindMs: num("LEASE_BLIND_MS", DEFAULT_BLIND_MS),
    childEnv: { LEAN_LEASE_GENESIS: genesis }, // the keeper refuses to start unless its own chain has this genesis (lean-keeper.ts)
  };
  if (opts.renewMs * 3 > opts.ttlMs) throw new Error("LEASE_RENEW_MS must be at most a third of LEASE_TTL_MS");
  const agent = new LeaseAgent(deps, opts);
  const stop = () => agent.requestStop();
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
  deps.log(`lease-agent: host ${opts.host}, lease ${env.LEASE_NAME}, ttl ${opts.ttlMs} ms, renew ${opts.renewMs} ms, slack ${opts.slack} blocks`);
  while (agent.phase !== "stopping") await agent.step();
  process.exit(0);
}

if (process.argv[1] && /lease-agent\.ts$/.test(process.argv[1])) main().catch((e) => { console.error(`lease-agent: ${(e as Error).message}`); process.exit(1); });
