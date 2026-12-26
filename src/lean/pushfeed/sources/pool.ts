/**
 * Own-RPC pool price: a pinned pool account, read with getMultipleAccountsInfo (READ ONLY: this class has no way to send). Supported: Raydium AMM v4 / CPMM /
 * CLMM, PumpSwap, Orca Whirlpool, Meteora DLMM / DAMM v2.
 * Price = quote per base from reserves (AMM v4, CPMM: vault balances minus protocol/fund fees; PumpSwap: vault balances plus the pool's signed virtual quote
 * reserve), from sqrtPrice (Whirlpool, CLMM, DAMM v2) or from the active bin (DLMM). An optional `quote` leg converts the quote token to USD through a second
 * pool (e.g. SOL/USDC); without it the pool's quote token is taken as 1 USD (USDC/USDT).
 * Every read is kept as a sample; the value is a TWAP over the last `twapSec` (15-30 s, never longer) of reads, and a window less than half covered
 * (start-up, RPC outage) is refused so a single spot read can never become the price. Layouts verified against mainnet accounts (__fixtures__/pools*.json).
 */
import { PublicKey, type AccountInfo, type Commitment } from "@solana/web3.js";
import type { DexName, PoolLeg } from "../policy.ts";
import type { Fetcher, RawQuote } from "./types.ts";
import { FREE_DEVNET_LIMITS } from "../../rpc-pacer.ts";
import { shapeOf, sidesIn, stepsAt, type Steps } from "./depth.ts";
import { SlotLine } from "./slot-line.ts";

export const CPMM_PROGRAM = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
export const WHIRLPOOL_PROGRAM = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
export const AMM_V4_PROGRAM = "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8";
export const CLMM_PROGRAM = "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK";
export const PUMPSWAP_PROGRAM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
export const DLMM_PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
export const DAMM_V2_PROGRAM = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG";
/** PumpSwap's one global switchboard: a pool has no status of its own */
export const PUMPSWAP_GLOBAL = PublicKey.findProgramAddressSync([Buffer.from("global_config")], new PublicKey(PUMPSWAP_PROGRAM))[0].toBase58();
/** Anchor account discriminators (CPMM and CLMM share the account name PoolState, PumpSwap and DAMM v2 share Pool: the owner program tells them apart) */
const POOL_STATE_DISC = Buffer.from([247, 237, 227, 245, 215, 195, 222, 70]), POOL_DISC = Buffer.from([241, 154, 109, 4, 17, 177, 109, 188]);
const WP_DISC = Buffer.from([63, 149, 209, 12, 225, 128, 99, 9]), LB_DISC = Buffer.from([33, 11, 49, 98, 181, 101, 177, 13]), GLOBAL_DISC = Buffer.from([149, 8, 156, 202, 160, 252, 176, 217]);
const CPMM_LEN = 637, WP_LEN = 653, V4_LEN = 752, CLMM_LEN = 1544, DLMM_LEN = 904, DAMM_LEN = 1112;
/** 301 is what mainnet pools are today; 211 / 243 are the shorter layouts of pools never extended (no virtual reserve); 300 is the same without the last byte */
const PUMP_LENS = [211, 243, 300, 301];
/** getMultipleAccounts takes at most 100 keys */
export const MAX_KEYS_PER_READ = 100;

const pk = (b: Buffer, o: number) => new PublicKey(b.subarray(o, o + 32)).toBase58();
const u128 = (b: Buffer, o: number) => b.readBigUInt64LE(o) | (b.readBigUInt64LE(o + 8) << 64n);
const need = (data: Buffer, lens: number[], disc: Buffer, what: string) => { if (!lens.includes(data.length) || !data.subarray(0, 8).equals(disc)) throw new Error(`not ${what}`); };

export interface CpmmPool { vault0: string; vault1: string; mint0: string; mint1: string; dec0: number; dec1: number; status: number; /** owed to the protocol, the fund and the pool's creator: in the vaults, not in the price */ fee0: bigint; fee1: bigint }
export function decodeCpmm(data: Buffer): CpmmPool {
  need(data, [CPMM_LEN], POOL_STATE_DISC, "a Raydium CPMM pool account");
  // Anchor discriminator 8, then amm_config, pool_creator, vault0, vault1, lp_mint, mint0, mint1, program0, program1, observation (32 each); packed
  return {
    vault0: pk(data, 72), vault1: pk(data, 104), mint0: pk(data, 168), mint1: pk(data, 200),
    status: data[329]!, dec0: data[331]!, dec1: data[332]!,
    fee0: data.readBigUInt64LE(341) + data.readBigUInt64LE(357) + data.readBigUInt64LE(397), fee1: data.readBigUInt64LE(349) + data.readBigUInt64LE(365) + data.readBigUInt64LE(405),
  };
}
export interface WhirlpoolPool { mintA: string; mintB: string; vaultA: string; vaultB: string; sqrtPrice: bigint; liquidity: bigint }
export function decodeWhirlpool(data: Buffer): WhirlpoolPool {
  need(data, [WP_LEN], WP_DISC, "an Orca Whirlpool account");
  return { liquidity: u128(data, 49), sqrtPrice: u128(data, 65), mintA: pk(data, 101), vaultA: pk(data, 133), mintB: pk(data, 181), vaultB: pk(data, 213) };
}
/** token account: mint at 0, amount at 64 */
export function decodeTokenAccount(data: Buffer): { mint: string; amount: bigint } {
  if (data.length < 72) throw new Error("not a token account");
  return { mint: pk(data, 0), amount: data.readBigUInt64LE(64) };
}

/** What every supported pool comes down to. A = the pool's first token. `raw` = price as B atoms per A atom when the pool states it; without it the price is the reserve ratio. */
export interface PoolView {
  mintA: string; mintB: string; vaultA: string; vaultB: string; decA?: number; decB?: number; disabled?: boolean; raw?: number; /** nothing is for sale at this price: anybody can move it, for nothing */ dry?: boolean;
  /** what lies at this price, [A, B] atoms: the price can not go far without somebody paying for these. As if its liquidity were the same at all prices: how far it really reaches is in depth.ts */ depth?: [bigint, bigint];
  /** vault atoms that are not the pool's (fees owed) */ takeA: bigint; takeB: bigint; /** reserve that is priced but not in the vault (PumpSwap, signed) */ virtualB: bigint;
}
const none = { takeA: 0n, takeB: 0n, virtualB: 0n };
const sqrtRaw = (q64: bigint) => (Number(q64) / 2 ** 64) ** 2;
/** `liquidity` as if it reached over all prices (what it is worth beside the price; the vaults may hold more, far away from it) */
const at = (liquidity: bigint, sqrtQ64: bigint) => ({ raw: sqrtRaw(sqrtQ64), dry: liquidity === 0n, depth: (sqrtQ64 > 0n ? [(liquidity << 64n) / sqrtQ64, (liquidity * sqrtQ64) >> 64n] : [0n, 0n]) as [bigint, bigint] });
const cpmmView = (c: CpmmPool): PoolView => ({ ...none, mintA: c.mint0, mintB: c.mint1, vaultA: c.vault0, vaultB: c.vault1, decA: c.dec0, decB: c.dec1, disabled: !!(c.status & 4), takeA: c.fee0, takeB: c.fee1 });
const whirlpoolView = (p: WhirlpoolPool): PoolView => ({ ...none, mintA: p.mintA, mintB: p.mintB, vaultA: p.vaultA, vaultB: p.vaultB, ...at(p.liquidity, p.sqrtPrice) });

/** AMM v4 has no discriminator: owner program + exact size. Status 6 (SwapOnly) is the only one accepted: the order-book statuses keep part of the reserves outside the vaults. */
export function decodeAmmV4(d: Buffer): PoolView {
  if (d.length !== V4_LEN) throw new Error("not a Raydium AMM v4 pool account");
  return { ...none, disabled: d.readBigUInt64LE(0) !== 6n, decA: Number(d.readBigUInt64LE(32)), decB: Number(d.readBigUInt64LE(40)), takeA: d.readBigUInt64LE(192), takeB: d.readBigUInt64LE(200),
    vaultA: pk(d, 336), vaultB: pk(d, 368), mintA: pk(d, 400), mintB: pk(d, 432) };
}
export function decodeClmm(d: Buffer): PoolView {
  need(d, [CLMM_LEN], POOL_STATE_DISC, "a Raydium CLMM pool account");
  return { ...none, mintA: pk(d, 73), mintB: pk(d, 105), vaultA: pk(d, 137), vaultB: pk(d, 169), decA: d[233]!, decB: d[234]!, ...at(u128(d, 237), u128(d, 253)), disabled: !!(d[389]! & 16) };
}
export function decodePumpSwap(d: Buffer): PoolView {
  need(d, PUMP_LENS, POOL_DISC, "a PumpSwap pool account");
  // virtual_quote_reserves: i128 at 245, can be negative; the pool prices against quote vault + this
  const virtualB = d.length >= 261 ? BigInt.asIntN(128, u128(d, 245)) : 0n;
  return { ...none, mintA: pk(d, 43), mintB: pk(d, 75), vaultA: pk(d, 139), vaultB: pk(d, 171), virtualB };
}
/** disable_flags bit 3 = buys, bit 4 = sells */
export function pumpSwapHalted(d: Buffer): boolean {
  if (d.length < 57 || !d.subarray(0, 8).equals(GLOBAL_DISC)) throw new Error("not the PumpSwap global config");
  return !!(d[56]! & 0b11000);
}
export function decodeDlmm(d: Buffer): PoolView {
  need(d, [DLMM_LEN], LB_DISC, "a Meteora DLMM pair account");
  return { ...none, mintA: pk(d, 88), mintB: pk(d, 120), vaultA: pk(d, 152), vaultB: pk(d, 184), disabled: d[82] !== 0, raw: (1 + d.readUInt16LE(80) / 10_000) ** d.readInt32LE(76),
    /* what lies at its price is in bin accounts of their own, which are not read: the vaults say nothing about it, so it counts for nothing (no user's token is priced from it) */ depth: [0n, 0n] };
}
export function decodeDammV2(d: Buffer): PoolView {
  need(d, [DAMM_LEN], POOL_DISC, "a Meteora DAMM v2 pool account");
  if (d[484]! > 1) throw new Error("a DAMM v2 pool of a kind whose price is not known here"); // collect_fee_mode: 0 and 1 are the ones with the price in sqrt_price
  return { ...none, mintA: pk(d, 168), mintB: pk(d, 200), vaultA: pk(d, 232), vaultB: pk(d, 264), ...at(u128(d, 360) >> 64n, u128(d, 456)) /* (its liquidity has 64 more bits after the point) */, disabled: d[481] !== 0 };
}

export const DEXES: Record<DexName, { program: string; name: string; short: string; view: (data: Buffer) => PoolView }> = {
  "raydium-cpmm": { program: CPMM_PROGRAM, name: "Raydium CPMM", short: "cpmm", view: (d) => cpmmView(decodeCpmm(d)) },
  "orca-whirlpool": { program: WHIRLPOOL_PROGRAM, name: "Whirlpool", short: "whirlpool", view: (d) => whirlpoolView(decodeWhirlpool(d)) },
  "raydium-amm-v4": { program: AMM_V4_PROGRAM, name: "Raydium AMM v4", short: "amm v4", view: decodeAmmV4 },
  "raydium-clmm": { program: CLMM_PROGRAM, name: "Raydium CLMM", short: "clmm", view: decodeClmm },
  pumpswap: { program: PUMPSWAP_PROGRAM, name: "PumpSwap", short: "pumpswap", view: decodePumpSwap },
  "meteora-dlmm": { program: DLMM_PROGRAM, name: "Meteora DLMM", short: "dlmm", view: decodeDlmm },
  "meteora-damm-v2": { program: DAMM_V2_PROGRAM, name: "Meteora DAMM v2", short: "damm v2", view: decodeDammV2 },
};

/** vault balances net of what the pool owes, in [A, B] order */
const reserves = (v: PoolView, va: bigint, vb: bigint): [bigint, bigint] => [va - v.takeA, vb - v.takeB];
/** quote-per-base of a pool for the pinned leg; `vaults` = [A, B] atoms, needed only by the reserve-priced pools */
export function poolSpot(v: PoolView, leg: PoolLeg, vaults?: [bigint, bigint]): number {
  const what = DEXES[leg.dex].short;
  const aIsBase = v.mintA === leg.baseMint && v.mintB === leg.quoteMint;
  if (!aIsBase && !(v.mintB === leg.baseMint && v.mintA === leg.quoteMint)) throw new Error(`${what} mints do not match the pinned base/quote`);
  const decA = aIsBase ? leg.baseDecimals : leg.quoteDecimals, decB = aIsBase ? leg.quoteDecimals : leg.baseDecimals;
  if ((v.decA !== undefined && v.decA !== decA) || (v.decB !== undefined && v.decB !== decB)) throw new Error(`${what} decimals differ from the pinned decimals`);
  if (v.disabled) throw new Error(`${what} swaps are disabled`);
  if (v.dry) throw new Error(`${what} has no liquidity at its price`);
  let bPerA: number;
  if (v.raw !== undefined) {
    if (!(v.raw > 0)) throw new Error(`${what} has no price`);
    bPerA = v.raw * 10 ** (decA - decB);
  } else {
    if (!vaults) throw new Error("vault account not found");
    const [ra, rb0] = reserves(v, ...vaults), rb = rb0 + v.virtualB;
    if (ra <= 0n || rb <= 0n) throw new Error(`${what} pool has no reserves`);
    bPerA = (Number(rb) / 10 ** decB) / (Number(ra) / 10 ** decA);
  }
  return aIsBase ? bPerA : 1 / bPerA;
}
export const whirlpoolSpot = (p: WhirlpoolPool, leg: PoolLeg): number => poolSpot(whirlpoolView(p), leg);
export const cpmmSpot = (p: CpmmPool, v0: bigint, v1: bigint, leg: PoolLeg): number => poolSpot(cpmmView(p), leg, [v0, v1]);

export interface PoolConn {
  getMultipleAccountsInfo(keys: PublicKey[], commitment?: Commitment): Promise<(AccountInfo<Buffer> | null)[]>;
  /** the same call, with the slot that the node answered at */
  getMultipleAccountsInfoAndContext?(keys: PublicKey[], commitment?: Commitment, /** the keys come in groups of these sizes, each to be answered in one go if that can be */ sizes?: number[]): Promise<{ context: { slot: number; /** of each key, when they were asked for in parts */ slots?: number[] }; value: (AccountInfo<Buffer> | null)[] }>;
  /** the same for a look between two rounds; null = no node is good for that; left out = the call above */
  look?: PoolConn["getMultipleAccountsInfoAndContext"] | null;
}
/** how long a slot is taken to be when a node is some slots behind one that answered before */
/** mainnet on 25 and 26 Dec 2026: 210 to 226 ms (it was 400 before). Only until the pace is known from what Jupiter tells (`told`) */
export const SLOT_MS = 216;
/** a node that is well was 0 to 3 slots behind the best one (26 Dec 2026), and Jupiter's answer is timed in whole seconds; were it more, a reading is told 1 s older than it is, no worse */
const TOLD_SLACK_SLOTS = 5, AHEAD_SLOTS = 30;
/** Jupiter's index is behind when it is further from the nodes' slot than this (6.5 s; it was 0 to 3 slots behind on 26 Dec 2026, and its answer is timed in whole seconds), and the nodes were heard within a minute */
const LAG_SLOTS = 30, LAG_KNOWN_MS = 60_000;
export const legKey = (l: PoolLeg) => `${l.dex}:${l.pool}:${l.baseMint}/${l.quoteMint}`;
interface Sample { tMs: number; price: number }

/** the RPC call that carried this account failed, or the round had no room for it: nothing is known about it this round, unlike an account that is not there */
class Unread extends Error { constructor() { super("pool not read this round (RPC)"); } }

export class PoolReader {
  private samples = new Map<string, Sample[]>();
  /** when each leg was last asked for: with more legs than one round can read, the ones waiting longest go first */
  private askedMs = new Map<string, number>();
  private restUntilMs = -Infinity;
  /** when the calls of the last ten seconds were made; how many the last round took; and when each leg was last looked at between the rounds */
  private callsMs: { t: number; extra: boolean }[] = []; private roundCalls = 0; private glancedMs = new Map<string, number>(); private glancing = false;
  private vaults = new Map<string, [string, string]>();
  /** quote-side reserve (whole quote tokens) of each leg whose vaults were read in the latest round */
  private quoteSide = new Map<string, number>();
  /** the accounts with the steps around the price of each pool, as it was read last (depth.ts): only which ones to ask for */
  steps = new Map<string, Steps>();
  /** longest window any leg needs (ms); samples older than this (plus the one that covers the window start) are pruned */
  constructor(private conn: PoolConn, private nowMs: () => number = Date.now, private keepMs = 60_000, /** getMultipleAccounts calls this reader may make per 10 s; unset = no limit */ private callsPer10s?: number,
    /** how long a reading may stand in for the ones after it, when the limit does not make the rounds longer; Infinity = until the next one, however long that takes */ private holdMs = Infinity) {}
  /** the newest slot that the nodes answered at (slot-line.ts), and when we first heard of it */
  private line = new SlotLine(() => this.slotMs, AHEAD_SLOTS);
  private heard: { slot: number; tMs: number; runs: boolean } | null = null;
  /**
   * The chain was at `slot` at `tMs`, says Jupiter. The nodes alone do not show it when a slow one stands in for a good one that went silent (once it has passed the last slot of that one, its state of a minute
   * ago would be "now"), or when one names a slot that never was (then every good reading after it would be old). An index that stands still (`runs`) says nothing.
   */
  told(slot: number, tMs: number): void { const h = this.heard, d = h ? tMs - h.tMs : Infinity; if (d >= 3_000) this.heard = { slot, tMs, runs: !h || (slot - h.slot) * 2 * this.slotMs >= d };
    const f = this.pace, n = f ? slot - f.slot : 0, ms = f ? (tMs - f.tMs) / n : 0; if (f && tMs - f.tMs < 20_000) return;
    if (n > 0 && ms >= 150 && ms <= 600) this.slotMs = ms; this.pace = { slot, tMs };
  }
  private pace: { slot: number; tMs: number } | null = null;
  /** how long a slot takes now: a day of 216 ms slots read as 400 makes every trade and every reading twice as old as it is, and the other way round they look too young */
  slotMs = SLOT_MS;
  /**
   * The time of what was read at `slot`. An answer is as old as its slot, not as our question: while the chain stands still, or a node hangs, every read shows the same old state, and with our own time on it
   * a price from hours ago would look new. A node behind the others is that much older.
   */
  private timeOf(slot: number | undefined, now: number): number {
    if (slot === undefined) return now;
    const h = this.heard?.runs && !this.lagSec(this.heard.slot, this.heard.tMs) ? this.heard : null;
    // a slot that is not believed says nothing about the age of what came with it
    const top = this.line.hear(slot, now) ? this.line.top! : { slot, t: now }, own = top.t - (top.slot - slot) * this.slotMs;
    return h && h.slot - slot > TOLD_SLACK_SLOTS ? Math.min(own, h.tMs - (h.slot - slot) * this.slotMs) : own;
  }
  /** Jupiter named `slot` as now at `tMs`: how many seconds its index is behind the chain that the nodes show. 0 = not more than usual, or the nodes do not say */
  lagSec(slot: number, tMs: number): number { const now = this.line.at(tMs, LAG_KNOWN_MS), n = now === undefined ? 0 : now - slot; return n > LAG_SLOTS ? (n * this.slotMs) / 1000 : 0; }
  /** with a call limit: how long it takes to read all legs once */ private lapMs = 0;

  /** the calls of the last round are not paid off yet: a new round now would queue behind them */
  get resting(): boolean { return this.nowMs() < this.restUntilMs; }

  /** The legs this round can afford (all of them without a limit). One call is kept back: a pool seen for the first time needs its vaults read in a second step. */
  private affordable(uniq: Map<string, PoolLeg>, keysOf: (key: string, l: PoolLeg) => number, shared: ReadonlySet<string>, extra: boolean | "look" = false): Set<string> {
    if (this.callsPer10s === undefined) return new Set(uniq.keys());
    const room = Array.from({ length: Math.max(1, this.callsPer10s - 1) }, (_, i) => MAX_KEYS_PER_READ - (i ? 0 : 1)); // (as `read` fills its calls)
    const pick = new Set<string>(), asked = (k: string) => this.askedMs.get(k) ?? -Infinity;
    // equal waits go by key, not by feed: the pools of one feed then rarely miss the same round
    const order = [...uniq].sort(([a], [b]) => Number(shared.has(b)) - Number(shared.has(a)) || (asked(a) === asked(b) ? (a < b ? -1 : 1) : asked(a) - asked(b)));
    for (const [k, l] of order) { const n = keysOf(k, l), i = room.findIndex((x) => x >= n); if (i < 0) break; room[i]! -= n; pick.add(k); }
    if (!extra) for (const k of [...this.askedMs.keys()]) if (!uniq.has(k)) this.askedMs.delete(k);
    for (const k of pick) this.askedMs.set(k, this.nowMs());
    return pick;
  }

  /**
   * Reads these accounts into `at`, MAX_KEYS_PER_READ per call, and returns the oldest slot among the answers. A group is always in one call: what is in it is of one moment (`apart` = groups that a node with small calls
   * answered in parts of different slots). A failed call leaves its keys absent (see Unread), and only a round with no successful call throws.
   */
  private async read(groups: string[][], at: Map<string, AccountInfo<Buffer> | null>, extra: boolean | "look" = false, apart?: Set<string>): Promise<number | undefined> {
    const chunks: { keys: string[]; sizes: number[] }[] = []; for (const g of groups) { const c = chunks.find((x) => x.keys.length + g.length <= MAX_KEYS_PER_READ); if (c) { c.keys.push(...g); c.sizes.push(g.length); } else chunks.push({ keys: [...g], sizes: [g.length] }); }
    const t = this.nowMs(); this.callsMs = [...this.callsMs.filter((x) => t - x.t < 10_000), ...chunks.map(() => ({ t, extra: !!extra }))]; if (!extra) this.roundCalls += chunks.length;
    if (this.callsPer10s && !extra) this.restUntilMs = Math.max(this.restUntilMs, this.nowMs()) + (chunks.length * 10_000) / this.callsPer10s;
    let slot: number | undefined;
    const got = await Promise.allSettled(chunks.map(async ({ keys, sizes }) => {
      const ks = keys.map((k) => new PublicKey(k)), look = extra === "look" ? this.conn.look : undefined; if (!look && !this.conn.getMultipleAccountsInfoAndContext) return this.conn.getMultipleAccountsInfo(ks, "confirmed");
      const r = await (look ? look(ks, "confirmed", sizes) : this.conn.getMultipleAccountsInfoAndContext!(ks, "confirmed", sizes)); slot = Math.min(slot ?? Infinity, r.context.slot);
      const of = r.context.slots; if (of && apart) { let i = 0; for (const n of sizes) { if (new Set(of.slice(i, i + n)).size > 1) apart.add(keys[i]!); i += n; } } return r.value;
    }));
    got.forEach((r, n) => { if (r.status === "fulfilled") chunks[n]!.keys.forEach((k, i) => at.set(k, r.value[i] ?? null)); });
    const bad = got.find((r) => r.status === "rejected");
    if (bad && !got.some((r) => r.status === "fulfilled")) throw (bad as PromiseRejectedResult).reason;
    return slot;
  }

  /** how many accounts a leg takes with its depth, or with its vaults only; the first time its own is read twice, and its steps are `guess` */
  cost(l: PoolLeg, deep = true, guess = 0): number { const k = this.steps.get(l.pool)?.keys.length; return (this.vaults.has(l.pool) ? 3 : 4) + (deep ? k ?? (l.dex === "orca-whirlpool" || l.dex === "raydium-clmm" ? guess : 0) : 0); }

  /** the depth at the price, from the accounts of one answer (depth.ts). "more" = other steps have to be read for it */
  private depthIn(l: PoolLeg, at: ReadonlyMap<string, AccountInfo<Buffer> | null>): [number, number] | "more" | undefined {
    const program = DEXES[l.dex].program, s = shapeOf(l.dex, at.get(l.pool)!.data); if (!s) return undefined; const of = this.steps.get(l.pool);
    // (anybody can send a coin to an address that is not used yet: no steps there; and a kind of account not known here says nothing)
    try { return sidesIn(l.dex, s, of, of?.keys.map((k) => { const a = at.get(k); return a && (a.owner.toBase58() === program ? a.data : null); })) ?? "more"; } catch { return "more"; }
  }

  /**
   * One round of reads for `legs` (deduplicated by pool); records a sample per leg. Per-leg failures are returned, not thrown; a failed RPC throws.
   * With a call limit, legs beyond it are left for the next rounds (Unread). `shared` = leg keys many others need (a quote's own price): always read first.
   * `floor` = leg keys whose quote-side reserve is wanted too: their vaults are read even when the price does not come from them.
   */
  async sample(legs: PoolLeg[], floor: ReadonlySet<string> = new Set(), shared: ReadonlySet<string> = new Set(), /** a read of a few legs between the rounds (a new feed): leaves the rounds' order and rest time alone; "look" = `glance` */ extra: boolean | "look" = false): Promise<Map<string, Error | null>> {
    if (!extra) this.roundCalls = 0;
    const every = new Map(legs.map((l) => [legKey(l), l]));
    const needsVaults = (key: string, l: PoolLeg) => floor.has(key) || l.dex === "raydium-cpmm" || l.dex === "raydium-amm-v4" || l.dex === "pumpswap";
    if (this.callsPer10s && !extra) this.lapMs = Math.ceil([...every].reduce((n, [k, l]) => n + (needsVaults(k, l) ? 3 : 1), 0) / MAX_KEYS_PER_READ) * (10_000 / this.callsPer10s);
    const pick = this.affordable(every, (k, l) => (needsVaults(k, l) ? this.cost(l, floor.has(k), 8) : 1), shared, extra), uniq = new Map([...every].filter(([k]) => pick.has(k)));
    // one picture of each pool: its account, its vaults and the steps around its price in the same call
    const group = (legs: [string, PoolLeg][]) => { const g = new Map<string, Set<string>>(); for (const [k, l] of legs) { const x = g.get(l.pool) ?? new Set([l.pool]); g.set(l.pool, x); if (needsVaults(k, l)) this.vaults.get(l.pool)?.forEach((v) => x.add(v)); if (floor.has(k)) this.steps.get(l.pool)?.keys.forEach((v) => x.add(v)); } return [...g.values()].map((x) => [...x]); };
    const at = new Map<string, AccountInfo<Buffer> | null>(), groups = group([...uniq]); if ([...uniq.values()].some((l) => l.dex === "pumpswap")) groups.unshift([PUMPSWAP_GLOBAL]);
    const apart = new Set<string>(), slots = [await this.read(groups, at, extra, apart)];
    // a pool seen for the first time: its vaults (they never change) and where its price is are known now. And a price that has left the steps that were read. The whole picture once more, in the same round
    const again: [string, PoolLeg][] = []; for (const [k, l] of uniq) { const a = at.get(l.pool), d = DEXES[l.dex]; if (!a || a.owner.toBase58() !== d.program) continue; try {
      const v = d.view(a.data), learn = needsVaults(k, l) && !this.vaults.has(l.pool); if (learn) this.vaults.set(l.pool, [v.vaultA, v.vaultB]);
      const more = floor.has(k) && (this.depthIn(l, at) === "more" || apart.has(l.pool)); if (more) { const s = stepsAt(l.dex, l.pool, shapeOf(l.dex, a.data)!, this.steps.get(l.pool)); if (s) this.steps.set(l.pool, s); } if (learn || more) again.push([k, l]); } catch { /* reported below */ } }
    if (again.length) try { apart.clear(); slots.push(await this.read(group(again), at, extra, apart)); } catch { /* these pools are Unread, the others of the round are not lost */ }
    const known = slots.filter((x) => x !== undefined), slot = known.length ? Math.min(...known) : undefined;
    if (known.length > 1) this.line.hear(Math.max(...known), this.nowMs()); // (what the newer picture showed is what the older one is behind)
    const tMs = this.timeOf(slot, this.nowMs());
    const res = new Map<string, Error | null>([...every.keys()].map((k) => [k, new Unread()]));
    for (const [key, l] of uniq) {
      try {
        const a = at.get(l.pool), dex = DEXES[l.dex];
        if (a === undefined) throw new Unread();
        if (!a) throw new Error("pool account not found");
        if (a.owner.toBase58() !== dex.program) throw new Error(`pool is not owned by the ${dex.name} program`);
        const view = dex.view(a.data);
        if (l.dex === "pumpswap") {
          const g = at.get(PUMPSWAP_GLOBAL);
          if (g === undefined) throw new Unread();
          if (!g || g.owner.toBase58() !== PUMPSWAP_PROGRAM) throw new Error("PumpSwap global config not readable");
          if (pumpSwapHalted(g.data)) throw new Error("pumpswap swaps are disabled");
        }
        let amounts: [bigint, bigint] | undefined;
        if (needsVaults(key, l)) {
          const [va, vb] = this.vaults.get(l.pool) ?? [view.vaultA, view.vaultB];
          if (va !== view.vaultA || vb !== view.vaultB) throw new Error("pool vaults changed");
          const t0 = at.get(va), t1 = at.get(vb);
          if (t0 === undefined || t1 === undefined) throw new Unread();
          if (!t0 || !t1) throw new Error("vault account not found");
          const x0 = decodeTokenAccount(t0.data), x1 = decodeTokenAccount(t1.data);
          if (x0.mint !== view.mintA || x1.mint !== view.mintB) throw new Error("vault mint mismatch");
          amounts = [x0.amount, x1.amount];
        }
        const price = poolSpot(view, l, amounts);
        if (!(price > 0) || !Number.isFinite(price)) throw new Error("pool price is not positive");
        if (amounts) {
          const i = view.mintA === l.quoteMint ? 0 : 1, held = reserves(view, ...amounts).map(Number) as [number, number], deep = !floor.has(key) ? undefined : apart.has(l.pool) && shapeOf(l.dex, a.data) ? "more" : this.depthIn(l, at), near = deep ?? view.depth?.map(Number);
          if (near === "more") throw new Unread(); // its steps were not read: nothing is known about what lies at its price
          // both sides count (depth.ts): what lies near the price, and never more than the vaults hold, the token's own valued at the price
          const other = view.raw === undefined ? Infinity : i ? held[0] * view.raw : held[1] / view.raw; this.quoteSide.set(key, Math.max(0, Math.min(held[i]!, other, near?.[i] ?? Infinity)) / 10 ** l.quoteDecimals);
        }
        const arr = this.samples.get(key) ?? [];
        if (slot !== undefined && arr.length && tMs <= arr[arr.length - 1]!.tMs) throw new Unread(); // nothing newer than what we have: the last reading stands, with its own time
        arr.push({ tMs, price });
        while (arr.length > 2 && arr[1]!.tMs < tMs - this.keepMs) arr.shift();
        this.samples.set(key, arr);
        res.set(key, null);
      } catch (e) {
        if (!(e instanceof Unread)) this.quoteSide.delete(key);
        res.set(key, e as Error);
      }
    }
    return res;
  }

  /**
   * One call between two rounds, for the average alone: with two readings in a window whoever moves the pool for the moment of a round moves the whole average. As many legs as fit in the call, those that were looked at
   * longest ago first (and `shared` ones, the quotes' own prices, always), without their depth. Only with calls to spare: the next round, as large as the last one, must not have to wait for this. false = none was made.
   */
  async glance(legs: PoolLeg[], shared: ReadonlySet<string> = new Set()): Promise<boolean> {
    const now = this.nowMs(), near = this.callsMs.filter((x) => now - x.t < 10_000), when = Math.max(near.length, near.filter((x) => x.extra).length + Math.max(1, this.roundCalls)); /* the last round will be out of the ten seconds when the next one comes */ if (this.glancing || this.resting || this.conn.look === null || when + 1 > (this.callsPer10s ?? Infinity)) return false;
    const uniq = [...new Map(legs.map((l) => [legKey(l), l]))], ago = (k: string) => this.glancedMs.get(k) ?? -Infinity, pick: PoolLeg[] = []; let room = MAX_KEYS_PER_READ - 1; // (PumpSwap's own account)
    for (const [k, l] of uniq.sort(([a], [b]) => Number(shared.has(b)) - Number(shared.has(a)) || ago(a) - ago(b) || (a < b ? -1 : 1))) {
      const vaults = l.dex === "raydium-cpmm" || l.dex === "raydium-amm-v4" || l.dex === "pumpswap", n = vaults ? 3 : 1; if (vaults && !this.vaults.has(l.pool)) continue; if (n > room) break; room -= n; pick.push(l); this.glancedMs.set(k, now);
    }
    if (!pick.length) return false; for (const k of [...this.glancedMs.keys()]) if (!uniq.some(([x]) => x === k)) this.glancedMs.delete(k);
    this.glancing = true; try { await this.sample(pick, new Set(), shared, "look"); return true; } finally { this.glancing = false; }
  }

  /**
   * Take over another reader's readings of these legs made from `sinceMs` on. Returns the time from which every leg has one; undefined, and nothing taken,
   * when a leg has none.
   */
  adopt(from: PoolReader, legs: PoolLeg[], sinceMs: number): number | undefined {
    const got = [...new Map(legs.map((l) => [legKey(l), l]))].map(([key, l]) => ({ key, l, add: (from.samples.get(key) ?? []).filter((s) => s.tMs >= sinceMs) }));
    if (!got.length || got.some((g) => !g.add.length)) return undefined;
    for (const { key, l, add } of got) {
      const arr = [...(this.samples.get(key) ?? []), ...add].sort((a, b) => a.tMs - b.tMs);
      while (arr.length > 2 && arr[1]!.tMs < arr[arr.length - 1]!.tMs - this.keepMs) arr.shift();
      this.samples.set(key, arr);
      const v = from.vaults.get(l.pool); if (v) this.vaults.set(l.pool, v);
    }
    return Math.max(...got.map((g) => g.add[0]!.tMs));
  }
  /** drop the readings of legs nothing asks for any more */
  forget(keys: string[]): void { for (const k of keys) this.samples.delete(k); }

  /** the newest reading of a leg, in its quote token */
  latest(l: PoolLeg): number | undefined { return this.samples.get(legKey(l))?.at(-1)?.price; }
  /** the quote-side reserve read in the latest round (whole quote tokens), undefined when its vaults were not read */
  quoteReserve(l: PoolLeg): number | undefined { return this.quoteSide.get(legKey(l)); }

  /** Time-weighted average over [last - twapSec, last] where `last` is the newest sample: each read holds until the next, but no longer than holdMs and 1.5 times what one lap over all legs takes:
   * after a hole (a sleeping feed, an RPC outage) the last price from before it says nothing. Needs >= half the window covered. */
  twap(l: PoolLeg, twapSec: number): { price: number; timeSec: number; coverageSec: number } | Error {
    const arr = this.samples.get(legKey(l));
    if (!arr?.length) return new Error("no pool samples");
    const last = arr[arr.length - 1]!.tMs, from = last - twapSec * 1000, hold = this.holdMs + 1.5 * this.lapMs;
    let acc = 0, w = 0;
    for (let i = 0; i < arr.length - 1; i++) {
      const a = Math.max(arr[i]!.tMs, from), b = Math.min(arr[i + 1]!.tMs, arr[i]!.tMs + hold);
      if (b <= from || b <= a) continue;
      acc += arr[i]!.price * (b - a); w += b - a;
    }
    if (w < (twapSec * 1000) / 2) return new Error(`pool TWAP window ${(w / 1000).toFixed(1)}s of ${twapSec}s (warming up or reads failing)`);
    return { price: acc / w, timeSec: Math.floor(last / 1000), coverageSec: w / 1000 };
  }
}

/** the reader the service runs: at most `share` of what the free RPC allows (the pacer would otherwise queue the rest behind the tick) */
export const budgetedPoolReader = (conn: PoolConn, share: number, nowMs?: () => number, holdMs?: number): PoolReader =>
  new PoolReader(conn, nowMs, undefined, Math.max(1, Math.floor(FREE_DEVNET_LIMITS.getMultipleAccounts! * share)), holdMs);
/** with user feeds a reading may bridge one late tick, not a hole; without them nothing changes for the feeds that were there before */
export const holdMsFor = (cfg: { userFeeds?: unknown; tickMs: number }): number => (cfg.userFeeds ? 1.5 * cfg.tickMs : Infinity);

export const poolSource: Fetcher<"pool"> = async (reqs, ctx) => {
  const out = new Map<string, RawQuote | Error>();
  if (!reqs.length) return out;
  if (!ctx.pool) throw new Error("pool sources need PFP_POOL_RPC_URL");
  const legs: PoolLeg[] = reqs.flatMap((r) => (r.spec.quote ? [r.spec, r.spec.quote] : [r.spec]));
  const sampled = await ctx.pool.sample(legs, new Set(reqs.filter((r) => r.floor).map((r) => legKey(r.spec))), new Set(reqs.flatMap((r) => (r.spec.quote ? [legKey(r.spec.quote)] : []))));
  for (const r of reqs) {
    const main = ctx.pool.twap(r.spec, r.spec.twapSec);
    if (main instanceof Error) { out.set(r.id, sampled.get(legKey(r.spec)) ?? main); continue; }
    const now = sampled.get(legKey(r.spec));
    // one failed call among several: the last reading stands, with its own time, until it is older than the policy's maxAgeSec
    if (now && !(now instanceof Unread && ctx.nowMs() / 1000 - main.timeSec <= r.spec.maxAgeSec)) { out.set(r.id, now); continue; }
    const q = r.spec.quote ? ctx.pool.twap(r.spec.quote, r.spec.twapSec) : undefined;
    if (q instanceof Error) { out.set(r.id, q); continue; }
    const spot = ctx.pool.latest?.(r.spec), quoteUsd = q?.price ?? 1, side = r.floor ? ctx.pool.quoteReserve(r.spec) : undefined;
    out.set(r.id, { price: main.price * quoteUsd, ...(spot !== undefined ? { spot } : {}), time: q ? Math.min(main.timeSec, q.timeSec) : main.timeSec, ...(side !== undefined ? { liquidityUsd: side * quoteUsd } : {}) });
  }
  return out;
};
