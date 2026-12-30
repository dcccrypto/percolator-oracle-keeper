/**
 * Which markets are ours. Anybody can bind a pool and a relay to one of our price feeds: for a Core of his own, for an exchange of his own on OUR Core (the controller makes one for any coin, also a worthless one), or for a market
 * that he made straight in our Core. The controller and FeedRelay take all of these, so an account of theirs says nothing about whose it is, and what it says of itself is not asked here.
 *
 * Ours is what our manifests name: the Core, the exchange, and the configs of the launcher. Only the launcher writes a record of a market, and only the key that upgrades the launcher makes a config;
 * so a record under a config of ours is the proof, and it names the market, its number and its one relay. A market counts as ours if its Core and its exchange are ours, too: an address and a number can come back elsewhere.
 */
import * as fs from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { MARKET_RECORD_SIZE, parseLauncherCfg, parseMarketRecord } from "../rewrite/vendor/companions/launcher.js";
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
type Accounts = (keys: PublicKey[]) => Promise<readonly ({ owner: PublicKey; data: Uint8Array } | null)[]>;
interface Kept { launcher: string; counted: [string, number][]; records: [string, { under: string; relay: string }][] }

export class Ours {
  /** they never change and never go away, so one that was seen once stays */ private records = new Map<string, { under: string; relay: string }>();
  /** how many markets each config has counted so far: it never counts fewer again, so a node that says fewer is behind */ private counted = new Map<string, number>();
  /** all records there were at that moment have been seen once */ ready = false; private kept = 0;
  /** `file`: keeps what was seen, so that a start begins with it. Written only when it is whole */
  constructor(readonly stack: Stack, private read: { list: List; accounts: Accounts }, private file?: string) {
    try { const d = JSON.parse(fs.readFileSync(file!, "utf8")) as Kept; if (d.launcher !== stack.launcher.toBase58() || !this.configs().every((k) => d.counted.some(([c]) => c === k))) return; const records = new Map(d.records), counted = new Map(d.counted); this.records = records; this.counted = counted; this.kept = this.records.size; this.ready = true; } catch { /* none yet, or not one of ours: it is made anew */ }
  }
  private configs() { return [...new Set([...this.stack.exchanges.values()].flatMap((l) => [...l]))]; }
  /** how many records are still to be seen */
  private short(): number { const have = new Map<string, number>(); for (const r of this.records.values()) have.set(r.under, (have.get(r.under) ?? 0) + 1); return this.configs().reduce((n, k) => n + Math.max(0, this.counted.get(k)! - (have.get(k) ?? 0)), 0); }
  /**
   * After this, who of these has no record is not ours. It throws when that can not be said: then nothing is known of the new ones, and the caller changes nothing for them.
   *
   * A node that shows no records, or some of them, says it with the same words as one that shows all. But each config counts the markets that were launched under it, and only a launch writes there: as many records as it counts are all of them.
   * So a pool or a relay without a record, which anybody can make, costs one small read a look, and not the whole list.
   */
  async know(markets: readonly Named[]): Promise<void> {
    if (markets.every((m) => this.records.has(nameOf(m)))) return;
    const configs = this.configs(), got = await this.read.accounts(configs.map((k) => new PublicKey(k)));
    configs.forEach((k, i) => { const a = got[i]; if (!a?.owner.equals(this.stack.launcher)) throw new Said("a config of the launcher was not shown"); this.counted.set(k, Math.max(this.counted.get(k) ?? 0, Number(parseLauncherCfg(Buffer.from(a.data)).marketCount))); });
    if (this.short()) for (const { account } of await this.read.list(this.stack.launcher, { filters: [{ dataSize: MARKET_RECORD_SIZE }] })) try { const r = parseMarketRecord(Buffer.from(account.data)); this.records.set(nameOf({ market: r.market.toBase58(), marketId: r.marketId }), { under: r.cfg.toBase58(), relay: r.adapterCfg.toBase58() }); } catch { /* not a record */ }
    if (this.short()) throw new Said(`${this.short()} records of the launcher were not shown`); this.ready = true;
    if (this.file && this.kept !== this.records.size) { fs.writeFileSync(`${this.file}.new`, JSON.stringify({ launcher: this.stack.launcher.toBase58(), counted: [...this.counted], records: [...this.records] } satisfies Kept)); fs.renameSync(`${this.file}.new`, this.file); this.kept = this.records.size; }
  }
  /** the relay of this market, if a config of any exchange of ours launched it: enough to know whether its account has to be read */
  launched(m: Named): string | undefined { const r = this.records.get(nameOf(m)); return r && this.configs().includes(r.under) ? r.relay : undefined; }
  /** the relay of this market, if it is one of ours: on `dex`, and launched under a config of that exchange */
  relayOf(m: Named, dex: string): string | undefined { const r = this.records.get(nameOf(m)); return r && this.stack.exchanges.get(dex)?.has(r.under) ? r.relay : undefined; }
}
const nameOf = (m: Named) => `${m.market}/${m.marketId}`;
