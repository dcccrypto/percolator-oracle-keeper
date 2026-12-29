/**
 * Which markets are ours. Anybody can bind a pool and a relay to one of our price feeds: for a Core of his own, for an exchange of his own on OUR Core (the controller makes one for any coin, also a worthless one), or for a market
 * that he made straight in our Core. The controller and FeedRelay take all of these, so an account of theirs says nothing about whose it is, and what it says of itself is not asked here.
 *
 * Ours is what our manifests name: the Core, the exchange, and the configs of the launcher. Only the launcher writes a record of a market, and only the key that upgrades the launcher makes a config;
 * so a record under a config of ours is the proof, and it names the market, its number and its one relay. A market counts as ours if its Core and its exchange are ours, too: an address and a number can come back elsewhere.
 */
import * as fs from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { MARKET_RECORD_SIZE, parseMarketRecord } from "../rewrite/vendor/companions/launcher.js";
import { Said } from "./log.ts";

/** the programs and singletons that are the same in every manifest of one stack; `exchanges`: each with the launcher configs under which its markets are made */
export interface Stack { core: string; launcher: PublicKey; controller: PublicKey; relay: PublicKey; relayRoot: string; pushSet: string; exchanges: Map<string, Set<string>> }
interface Manifest { programs?: Record<string, { id?: string } | undefined>; singletons?: Record<string, unknown> }

/** `files`: the public manifests with commas, one for each exchange of the stack */
export function readStack(files: string): Stack {
  const all = files.split(",").map((f) => {
    const m = JSON.parse(fs.readFileSync(f.trim(), "utf8")) as Manifest, key = (v: unknown, what: string) => { try { return new PublicKey(String(v ?? "-")); } catch { throw new Error(`${f}: ${what} is no address`); } }, id = (n: string) => key(m.programs?.[n]?.id, `programs.${n}.id`), one = (n: string) => key(m.singletons?.[n], `singletons.${n}`);
    const under = Object.entries(m.singletons ?? {}).filter(([k, v]) => /^launcherCfg/.test(k) && v).map(([k]) => one(k).toBase58()); if (!under.length) throw new Error(`${f}: no singletons.launcherCfg, so no market would be ours`);
    return { core: id("percolator").toBase58(), launcher: id("launcher"), controller: id("risk_controller"), relay: id("feed_relay"), relayRoot: one("relayRoot").toBase58(), pushSet: one("pushSet").toBase58(), exchanges: new Map([[one("dex").toBase58(), new Set(under)]]) };
  }), [first, ...rest] = all, same = (s: Stack) => [s.core, s.launcher, s.controller, s.relay, s.relayRoot, s.pushSet].join();
  for (const s of rest) { if (same(s) !== same(first!)) throw new Error("the manifests are not of one stack"); for (const [dex, l] of s.exchanges) first!.exchanges.set(dex, new Set([...(first!.exchanges.get(dex) ?? []), ...l])); }
  return first!;
}

/** a market by its address and its number */ export interface Named { market: string; marketId: bigint }
type List = (program: PublicKey, o: { filters: { dataSize: number }[] }) => Promise<readonly { account: { data: Uint8Array } }[]>;
/** A record is written before the pool and the relay can be made, so the first look finds it; a node that is behind gets this many. Who has none by then is asked for in every `SELDOM`th look: anybody can make a pool that never has one */
export const LOOKS = 10, SELDOM = 20;

export class Ours {
  /** they never change and never go away, so one that was seen once stays */ private records = new Map<string, { under: string; relay: string }>();
  private vain = new Map<string, number>(); private looks = 0;
  constructor(readonly stack: Stack, private list: List, private log: (l: string) => void) {}
  /** Reads the records if one of these has none yet. Throws only when no record at all is known: then nobody can say what is ours, and the caller keeps what it has */
  async know(markets: readonly Named[]): Promise<void> {
    const without = markets.map(nameOf).filter((k) => !this.records.has(k)); this.looks++;
    for (const k of this.vain.keys()) if (this.records.has(k)) this.vain.delete(k);
    if (!without.some((k) => (this.vain.get(k) ?? 0) < LOOKS) && !(without.length && this.looks % SELDOM === 0)) return;
    try {
      for (const { account } of await this.list(this.stack.launcher, { filters: [{ dataSize: MARKET_RECORD_SIZE }] })) try { const r = parseMarketRecord(Buffer.from(account.data)); this.records.set(nameOf({ market: r.market.toBase58(), marketId: r.marketId }), { under: r.cfg.toBase58(), relay: r.adapterCfg.toBase58() }); } catch { /* not a record */ }
      for (const k of without) this.vain.set(k, (this.vain.get(k) ?? 0) + 1);
    } catch (e) { if (this.records.size) return this.log("the launcher's records were not shown: new markets wait"); throw e; }
    if (!this.records.size) throw new Said("no record of the launcher was shown");
  }
  /** the relay of this market, if a config of any exchange of ours launched it: enough to know whether its account has to be read */
  launched(m: Named): string | undefined { const r = this.records.get(nameOf(m)); return r && [...this.stack.exchanges.values()].some((l) => l.has(r.under)) ? r.relay : undefined; }
  /** the relay of this market, if it is one of ours: on `dex`, and launched under a config of that exchange */
  relayOf(m: Named, dex: string): string | undefined { const r = this.records.get(nameOf(m)); return r && this.stack.exchanges.get(dex)?.has(r.under) ? r.relay : undefined; }
}
const nameOf = (m: Named) => `${m.market}/${m.marketId}`;
