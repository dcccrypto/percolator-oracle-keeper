/**
 * Who is asked what SOL costs. Each source is one company, and is asked at a node of its own; the hosts are written here, so no settings file can point a name at somebody else.
 * An answer is a price and the time that the source itself gives for it. Whatever is not exactly as it should be is no answer. Nothing of theirs but numbers goes on: an error is a code, as their text may quote a key.
 */
import { SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { Node, type Env, type ProviderCfg } from "../price/nodes.ts";
import { More, Plan, says, type At, type MarketCfg } from "../price/pools.ts";
import type { PoolLeg } from "../pushfeed/policy.ts";
import { SOL_MINT } from "../pushfeed/user-policy.ts";
import type { Word } from "./decide.ts";
import { DLMM, dlmmPrice } from "./dlmm.ts";

export const PYTH_SOL_USD = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
/** one pool each, read by itself through a node of its own; `pools` is several in one picture */
export type PoolId = "orca" | "raydium" | "meteora" | "pumpswap";
export type SourceId = "pools" | "jupiter" | "pyth" | "coinbase" | "kraken" | "bitstamp" | PoolId;
/**
 * `group`: Jupiter says that the price of SOL, unlike other tokens', comes from an oracle, and not from which one: so it and Pyth have one voice.
 * `dex`: a source of one pool, and of which kind. Four programs and four pools, but one chain and one USDC: what stops or moves all of them at once no rule here can see (POOLS.md).
 * `checkOnly`: too little money lies in it to make a price: it can only stop one.
 * `licence`: the exchange's terms forbid to publish a price that is made of its own without a licence. Without one it is a witness only.
 */
export const SOURCES: Record<SourceId, { group: string; host: string; everyMs: number; licence?: true; keyHeader?: string; dex?: string; checkOnly?: true }> = {
  pools: { group: "pools", host: "", everyMs: 2_000 },
  jupiter: { group: "oracles", host: "https://api.jup.ag", everyMs: 3_000, keyHeader: "x-api-key" },
  pyth: { group: "oracles", host: "https://hermes.pyth.network", everyMs: 2_000, keyHeader: "authorization" },
  coinbase: { group: "coinbase", host: "https://api.exchange.coinbase.com", everyMs: 2_000, licence: true },
  kraken: { group: "kraken", host: "https://api.kraken.com", everyMs: 2_000, licence: true },
  bitstamp: { group: "bitstamp", host: "https://www.bitstamp.net", everyMs: 2_000, licence: true },
  orca: { group: "orca", host: "", everyMs: 2_000, dex: "orca-whirlpool" },
  raydium: { group: "raydium", host: "", everyMs: 2_000, dex: "raydium-clmm" },
  meteora: { group: "meteora", host: "", everyMs: 2_000, dex: DLMM, checkOnly: true },
  pumpswap: { group: "pumpswap", host: "", everyMs: 2_000, dex: "pumpswap", checkOnly: true },
};
/** its words are as old as a block: it writes no time of its own */
export const byBlock = (id: string): boolean => id === "jupiter" || ofPools(id);
export const ofPools = (id: string): boolean => id === "pools" || SOURCES[id as SourceId]?.dex !== undefined;
/** no answer by then is none */
export const ANSWER_MS = 2_000;
const MOST_CHARS = 64_000;
/** the chain's clock is made of votes and may run ahead of ours by some seconds: then a state of now is as new as now. Behind, it counts as old: nobody can tell that from a node that is late */
const CHAIN_AHEAD_MS = 10_000;
/** Jupiter's blocks: more new ones than this in the time that passed can not be (a chain makes one in 215 to 400 ms). After so long without a new one, whatever it says is the first again */
const JUMP = 50, BLOCK_MS = 100, FORGET_MS = 30_000;
/** a book or an interval wider than this has no price */
const WIDEST_BPS = 50;

/** what went wrong, as a number: an HTTP status, 1 = no answer in time, 2 = not an answer that can be used, 3 = too long, 4 = it has no price now (`Unsure`) */
export class Away extends Error { constructor(readonly code: number) { super(`code ${code}`); } }
/** it answers, and what it says is that there is no price now: a book in an auction, crossed or wide, a price in doubt, pools that differ. What it said before does not count any more, either */
export class Unsure extends Away { constructor() { super(4); } }
const bad = (): never => { throw new Away(2); };
const unsure = (): never => { throw new Unsure(); };
const num = (x: unknown): number => { const n = typeof x === "number" ? x : typeof x === "string" && /^\d+(\.\d+)?$/.test(x) ? Number(x) : NaN; return Number.isFinite(n) && n > 0 ? n : bad(); };
/** the middle of a book; crossed or wide is none */
const middle = (bid: number, ask: number): number => (bid <= ask && ((ask - bid) / bid) * 10_000 <= WIDEST_BPS ? (bid + ask) / 2 : unsure());

async function get(env: Pick<Env, "fetch" | "sleep">, url: string, headers: Record<string, string>): Promise<any> {
  const stop = new AbortController();
  const ask = (async () => {
    const r = await env.fetch(url, { headers: { accept: "application/json", ...headers }, signal: stop.signal, redirect: "error" }); if (!r.ok) throw new Away(r.status);
    const from = r.body?.getReader(), parts: Uint8Array[] = []; let n = 0;
    for (;;) { const x = await from?.read(); if (!x || x.done) break; if ((n += x.value.length) > MOST_CHARS) throw new Away(3); parts.push(x.value); }
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  })();
  try { return await Promise.race([ask, env.sleep(ANSWER_MS).then(() => { throw new Away(1); })]); }
  catch (e) { stop.abort(); ask.catch(() => {}); throw e instanceof Away ? e : new Away(2); }
}

/** what an answer says; exported for the tests */
export const READ: Record<Exclude<SourceId, "pools" | "jupiter" | PoolId>, { path: string; word(j: any): Word }> = {
  pyth: { path: `/v2/updates/price/latest?ids[]=${PYTH_SOL_USD}&parsed=true`, word: (j) => {
    const p = j?.parsed?.length === 1 ? j.parsed[0] : bad(); if (String(p?.id).replace(/^0x/, "") !== PYTH_SOL_USD) bad();
    const e = p.price?.expo, px = num(p.price?.price) * 10 ** (Number.isInteger(e) && e <= 0 && e >= -18 ? e : bad()), doubt = p.price?.conf, conf = (typeof doubt === "number" ? doubt : typeof doubt === "string" && /^\d+$/.test(doubt) ? Number(doubt) : bad()) * 10 ** e;
    return { px: !(conf >= 0) ? bad() : (conf / px) * 10_000 <= WIDEST_BPS ? px : unsure(), at: num(p.price.publish_time) * 1_000 };
  } },
  coinbase: { path: "/products/SOL-USD/book?level=1", word: (j) => ({ px: j?.auction_mode === false ? middle(num(j.bids?.[0]?.[0]), num(j.asks?.[0]?.[0])) : j?.auction_mode === true ? unsure() : bad(), at: num(Date.parse(String(j.time))) }) },
  // a level says when it changed last; the newest of ten a side says when the book was alive
  kraken: { path: "/0/public/Depth?pair=SOLUSD&count=10", word: (j) => { const b = j?.error?.length === 0 ? j.result?.SOLUSD : bad(); return { px: middle(num(b?.bids?.[0]?.[0]), num(b?.asks?.[0]?.[0])), at: Math.max(...[...b.bids, ...b.asks].map((x: unknown[]) => num(x[2]))) * 1_000 }; } },
  bitstamp: { path: "/api/v2/ticker/solusd/", word: (j) => ({ px: middle(num(j?.bid), num(j?.ask)), at: num(j?.timestamp) * 1_000 }) },
};

/** a pool of SOL against USDC, of a kind that price/pools.ts reads, or dlmm.ts */
export type SolLeg = Omit<PoolLeg, "dex"> & { dex: string };
export interface SourceCfg { id: SourceId; /** of `pools`, or the one of a source with one */ pools?: SolLeg[]; maxSpreadBps?: number; node?: ProviderCfg; /** the line that goes into the key's header */ key?: string; /** a local chain's test only */ host?: string }
export interface Source { id: SourceId; read(): Promise<Word> }

export function makeSource(env: Env, c: SourceCfg): Source {
  const s = SOURCES[c.id], host = c.host ?? s.host, headers: Record<string, string> = c.key && s.keyHeader ? { [s.keyHeader]: c.key } : {};
  if (c.id === "pools" || s.dex) {
    // the pools through one node, in one picture with the chain's own clock: a chain that stands still, or a node that is behind, gives an old time
    const node = new Node(c.id, env, c.node!), plan = new Plan(), leg = c.pools![0]!, steps = s.dex === DLMM, m: MarketCfg = { id: "SOL-USD", pools: c.pools! as PoolLeg[], maxSpreadBps: c.maxSpreadBps!, dexVol24hUsd: 0 }, clock = SYSVAR_CLOCK_PUBKEY.toBase58();
    return { id: c.id, read: async () => {
      if (!node.may()) throw new Away(429);
      const p = await node.picture([clock, ...(steps ? [leg.pool] : plan.keys(m))]).catch(() => { throw new Away(node.code); }), t = p.at.get(clock)?.data; if (!t || t.length < 40) return bad();
      let px: number | undefined; try { px = steps ? dlmmPrice(leg, p.at as At) : says(m, p.at, plan)?.px; } catch (e) { if (!(e instanceof More)) throw e; } // (a kind of pool that is priced by its vaults needs a second look)
      if (px === undefined) return unsure(); const at = Number(t.readBigInt64LE(32)) * 1_000, now = env.now(); return { px, at: at > now && at - now <= CHAIN_AHEAD_MS ? now : at, block: p.slot };
    } };
  }
  if (c.id === "jupiter") {
    // it names a block and no time. A block counts from when it was first seen here, and the first one, of which nobody knows how old it is, does not count
    let block = 0, came = 0, since: number | undefined;
    return { id: c.id, read: async () => {
      const x = (await get(env, `${host}/price/v3?ids=${SOL_MINT}`, headers))?.[SOL_MINT], px = num(x?.usdPrice), b = num(x?.blockId);
      const now = env.now(); if (now < came) came = now; /* (the clock was set back) */ if (block && b < block && now - came > FORGET_MS) block = 0;
      if (block && b - block > JUMP + (now - came) / BLOCK_MS) return bad(); if (b > block) { since = block ? now : undefined; block = b; came = now; } if (since === undefined || b < block) return bad(); return { px, at: since, block: b };
    } };
  }
  const r = READ[c.id as keyof typeof READ]; return { id: c.id, read: async () => { const j = await get(env, `${host}${r.path}`, headers); try { return r.word(j); } catch (e) { throw e instanceof Away ? e : new Away(2); } } };
}
