/**
 * Address lookup table for the pusher's own Post transactions (set + every feed), created / extended ONCE at startup, devnet only (the entry point has
 * already refused any other genesis). Each pusher owns its table (authority = its key), so no coordination is needed. The address is kept in a small file.
 */
import * as fs from "node:fs";
import { AddressLookupTableAccount, AddressLookupTableProgram, Keypair, PublicKey, type Commitment, type TransactionInstruction } from "@solana/web3.js";

export const LUT_EXTEND_CHUNK = 20;
export const chunk = <T>(xs: T[], n: number): T[][] => { const o: T[][] = []; for (let i = 0; i < xs.length; i += n) o.push(xs.slice(i, i + n)); return o; };

/** addresses in `want` that `have` does not contain (order kept, no duplicates) */
export function lutMissing(have: PublicKey[], want: PublicKey[]): PublicKey[] {
  const h = new Set(have.map((k) => k.toBase58())), seen = new Set<string>();
  return want.filter((k) => { const s = k.toBase58(); if (h.has(s) || seen.has(s)) return false; seen.add(s); return true; });
}
/** Instruction groups (one transaction each) that create (when `existing` is null) and extend the table. */
export function lutPlan(a: { authority: PublicKey; recentSlot: number; existing: { address: PublicKey; have: PublicKey[] } | null; want: PublicKey[] }): { address: PublicKey; groups: TransactionInstruction[][] } {
  const groups: TransactionInstruction[][] = [];
  let address: PublicKey, have: PublicKey[];
  if (a.existing) { address = a.existing.address; have = a.existing.have; }
  else { const [ix, addr] = AddressLookupTableProgram.createLookupTable({ authority: a.authority, payer: a.authority, recentSlot: a.recentSlot }); groups.push([ix]); address = addr; have = []; }
  for (const c of chunk(lutMissing(have, a.want), LUT_EXTEND_CHUNK)) groups.push([AddressLookupTableProgram.extendLookupTable({ lookupTable: address, authority: a.authority, payer: a.authority, addresses: c })]);
  return { address, groups };
}

export interface LutConn {
  getSlot(c?: Commitment): Promise<number>;
  getAddressLookupTable(a: PublicKey, o?: { commitment?: Commitment }): Promise<{ value: AddressLookupTableAccount | null }>;
}
export interface EnsureLutOpts { conn: LutConn; payer: Keypair; want: PublicKey[]; file: string; live: boolean; log: (l: string) => void; send: (ixs: TransactionInstruction[]) => Promise<void>; sleep?: (ms: number) => Promise<void> }

/** Returns the usable table (every wanted address present and active), or null (dry-run without a complete table; the pusher then falls back to legacy transactions). */
export async function ensureLut(o: EnsureLutOpts): Promise<AddressLookupTableAccount | null> {
  const sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  let existing: { address: PublicKey; have: PublicKey[]; acct: AddressLookupTableAccount } | null = null;
  try {
    const saved = JSON.parse(fs.readFileSync(o.file, "utf8"));
    const address = new PublicKey(saved.address);
    const acct = (await o.conn.getAddressLookupTable(address, { commitment: "confirmed" })).value;
    if (acct && acct.state.authority?.equals(o.payer.publicKey)) existing = { address, have: acct.state.addresses, acct };
  } catch { /* no usable saved table */ }
  const missing = lutMissing(existing?.have ?? [], o.want);
  if (existing && !missing.length) return existing.acct;
  if (!o.live) { o.log(`PFP LUT dryrun: table ${existing ? "is missing " + missing.length + " address(es)" : "does not exist"}; legacy transactions will be used (needs --live to create)`); return null; }
  const authority = o.payer.publicKey, want = o.want;
  // Startup sends can fail transiently on a free, load-balanced RPC (429, a node that has not seen the slot yet: "is not a recent slot"): retry each step.
  const attempts = 8;
  const tryN = async <T>(what: string, f: (attempt: number) => Promise<T>): Promise<T> => {
    for (let a = 1; ; a++) {
      try { return await f(a); } catch (e) { if (a >= attempts) throw e; o.log(`PFP LUT retry step=${what} attempt=${a} err=${String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 100)}`); await sleep(Math.min(1000 * a, 8000)); }
    }
  };
  let address: PublicKey, rest: TransactionInstruction[][];
  if (existing) { address = existing.address; rest = lutPlan({ authority, recentSlot: 0, existing: { address, have: existing.have }, want }).groups; }
  else {
    // a fresh recent slot on every attempt, a few slots behind the finalized tip
    const plan = await tryN("create", async (a) => { const p = lutPlan({ authority, recentSlot: (await o.conn.getSlot("finalized")) - 2 * (a - 1), existing: null, want }); await o.send(p.groups[0]!); return p; });
    address = plan.address; rest = plan.groups.slice(1);
    fs.writeFileSync(o.file, JSON.stringify({ address: address.toBase58() }), { mode: 0o600 });
  }
  for (const [i, g] of rest.entries()) await tryN(`extend${i}`, () => o.send(g));
  fs.writeFileSync(o.file, JSON.stringify({ address: address.toBase58() }), { mode: 0o600 });
  // an address added to a table is usable from the next slot on
  for (let i = 0; i < 60; i++) {
    const acct = (await o.conn.getAddressLookupTable(address, { commitment: "confirmed" })).value;
    if (acct && !lutMissing(acct.state.addresses, o.want).length && (await o.conn.getSlot("confirmed")) > acct.state.lastExtendedSlot) { o.log(`PFP LUT ready address=${address.toBase58()} entries=${acct.state.addresses.length}`); return acct; }
    await sleep(500);
  }
  throw new Error("lookup table did not become active in time");
}
