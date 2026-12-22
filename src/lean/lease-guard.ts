/**
 * lean/lease-guard.ts — the sign-time check that makes two redundant keepers unable to double-sign (docs/lease.md, v22-infra LEASE-DESIGN.md).
 *
 * The lease agent (lease-agent.ts) holds a lease at the arbiter and writes LEAN_LEASE_FILE = {epoch, ceiling, deadlineMs} (atomic rename) only
 * with values the arbiter ACKED. A transaction may be signed only if its blockhash's lastValidBlockHeight <= ceiling: the arbiter carries the
 * ceiling into the next epoch's drain floor, and the next holder signs nothing until the chain is past it, so whatever this process signed is
 * landed or dead before anyone else signs. epoch must equal LEAN_LEASE_EPOCH (given to this process at start): a process started for an older
 * epoch can never sign under a newer one. deadlineMs (wall clock) is hygiene only: the proof needs no clock.
 *
 * Without LEAN_LEASE_FILE (single host) nothing changes. With it, ANY problem (no file, unreadable, malformed, other epoch, above the ceiling,
 * past the deadline) refuses: fail closed. A refusal is thrown BEFORE signing, so nothing is in flight.
 */
import * as fs from "node:fs";

export interface LeaseFile { epoch: number; ceiling: number; deadlineMs: number; holder?: string }

export class LeaseRefusal extends Error {
  constructor(why: string) {
    super(`lease: not signing (${why})`);
    this.name = "LeaseRefusal";
  }
}

const isInt = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;

/** parse + validate a lease file body; null if malformed */
export function parseLeaseFile(text: string): LeaseFile | null {
  let o: unknown;
  try { o = JSON.parse(text); } catch { return null; }
  if (!o || typeof o !== "object") return null;
  const { epoch, ceiling, deadlineMs } = o as Record<string, unknown>;
  if (!isInt(epoch) || epoch < 1 || !isInt(ceiling) || !isInt(deadlineMs)) return null;
  return o as LeaseFile;
}

export interface GuardEnv { LEAN_LEASE_FILE?: string; LEAN_LEASE_EPOCH?: string; LEAN_LEASE_GENESIS?: string }

/**
 * Throws LeaseRefusal unless this process may sign a transaction whose blockhash is valid up to `lastValidBlockHeight`.
 * `env` / `now` / `read` are injectable for tests.
 */
/** the ONE rule for "this process runs under a lease" (config.ts uses it too): LEAN_LEASE_FILE set and not empty (no trimming: " " is a path) */
export function leaseConfigured(env: GuardEnv = process.env): boolean { const f = env.LEAN_LEASE_FILE; return f !== undefined && f !== ""; }

export function assertLeaseAllows(lastValidBlockHeight: number, env: GuardEnv = process.env, now: number = Date.now(), read: (p: string) => string = (p) => fs.readFileSync(p, "utf8")): void {
  if (!leaseConfigured(env)) return; // no lease configured: single-host behaviour, unchanged
  const file = env.LEAN_LEASE_FILE as string;
  const want = Number(env.LEAN_LEASE_EPOCH);
  if (!Number.isSafeInteger(want) || want < 1) throw new LeaseRefusal("LEAN_LEASE_EPOCH missing or invalid");
  if (!isInt(lastValidBlockHeight)) throw new LeaseRefusal(`bad lastValidBlockHeight ${String(lastValidBlockHeight)}`);
  let text: string;
  try { text = read(file); } catch { throw new LeaseRefusal("no lease file (not the leader, or the lease was lost)"); }
  const l = parseLeaseFile(text);
  if (!l) throw new LeaseRefusal("malformed lease file");
  if (l.epoch !== want) throw new LeaseRefusal(`lease epoch ${l.epoch} is not this process's epoch ${want}`);
  if (lastValidBlockHeight > l.ceiling) throw new LeaseRefusal(`lastValidBlockHeight ${lastValidBlockHeight} above the acked ceiling ${l.ceiling} (renewal behind)`);
  if (now >= l.deadlineMs) throw new LeaseRefusal("lease deadline passed (renewal not acked in time)");
}

/**
 * Boot check of a leased keeper: the lease agent measures the drain and the ceiling on ITS chain (LEAN_LEASE_GENESIS, set by the agent after its own
 * genesis check); the keeper signs on the chain behind `ownGenesis`. They must be the same chain, or the drain proves nothing. No-op without a lease.
 */
export function assertLeaseChain(ownGenesis: string, env: GuardEnv = process.env): void {
  if (!leaseConfigured(env)) return;
  const want = env.LEAN_LEASE_GENESIS?.trim();
  if (!want) throw new LeaseRefusal("LEAN_LEASE_GENESIS missing: a leased keeper needs the lease agent's chain (start it through lease-agent.ts)");
  if (want !== ownGenesis) throw new LeaseRefusal(`the lease agent measures block heights on genesis ${want} but this keeper's RPC is on ${ownGenesis}: refusing to start`);
}

