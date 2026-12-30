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

/** a market as anybody can name it */ export interface Named { market: string; marketId: bigint }
/** a market of ours, as its record names it; and what was seen of it since. Kept as JSON */
export interface Mine { market: string; marketId: string; dex: string; relay: string; /** the price feed that its relay follows */ feed?: string; pools: { id: string; lp: string }[] }
type List = (program: PublicKey, o: { filters: { dataSize: number }[] }) => Promise<readonly { account: { data: Uint8Array } }[]>;
/** Who has no record yet is asked for in its first `LOOKS` looks, and then in every `SELDOM`th: anybody can make a pool or a relay that never has one */
export const LOOKS = 10, SELDOM = 20;

/**
 * The markets that are proven ours. Only a record proves one, and nothing disproves it: an answer adds what it shows, and what it does not show (none, a part, an old state, a refusal) says nothing and changes nothing.
 * Who has no record is "not yet" ours: not served, and asked for again. One read of the records answers for all of them together, so however many a stranger makes, a launch waits for nobody.
 */
export class Ours {
  private mine = new Map<string, Mine>(); private tries = new Map<string, number>(); private looks = 0; private kept = ""; private unwritten = false;
  /** `file`: every proof is in it before it is used (if it can be written), so a start begins with what was known. */
  constructor(readonly stack: Stack, private list: List, private log: (l: string) => void, private file: string) {
    if (!fs.existsSync(file)) { log("no file of the markets that are ours: it is made anew"); return; }
    try { const text = fs.readFileSync(file, "utf8"), d = JSON.parse(text) as { launcher: string; core: string; mine: Mine[] }; if (d.launcher !== stack.launcher.toBase58() || d.core !== stack.core) throw new Error(); this.mine = new Map(d.mine.filter((m) => stack.exchanges.has(m.dex)).map((m) => [keyOf(m, m.dex), { ...m, pools: [...m.pools] }])); this.kept = text; } catch { log("the file of the markets that are ours is broken or of another stack: it is made anew"); }
  }
  all(): Iterable<Mine> { return this.mine.values(); }
  get(m: Named, dex: string): Mine | undefined { return this.mine.get(keyOf(m, dex)); }
  /** a proven market. The same address and number can be on two exchanges (closed on one, made again on the other): these are two */
  add(m: Named, dex: string, relay: string): Mine { let e = this.get(m, dex); if (e?.relay !== relay) this.mine.set(keyOf(m, dex), e = { market: m.market, marketId: `${m.marketId}`, dex, relay, pools: [] }); return e; }
  /** Asks for the records of these, if it is their time. Did it bring anything? `seldom`: 1 for one who looks once a minute */
  async ask(without: readonly Named[], seldom = SELDOM): Promise<boolean> {
    const names = [...new Set(without.map(nameOf))], now = new Set(names), was = this.mine.size; this.looks++; for (const k of this.tries.keys()) if (!now.has(k)) this.tries.delete(k);
    if (!names.some((k) => (this.tries.get(k) ?? 0) < LOOKS) && !(names.length && this.looks % seldom === 0)) return false;
    for (const { account } of await this.list(this.stack.launcher, { filters: [{ dataSize: MARKET_RECORD_SIZE }] })) try {
      const r = parseMarketRecord(Buffer.from(account.data)), under = r.cfg.toBase58(); for (const [dex, configs] of this.stack.exchanges) if (configs.has(under)) this.add({ market: r.market.toBase58(), marketId: r.marketId }, dex, r.adapterCfg.toBase58());
    } catch { /* not a record */ }
    const first = new Set(names.filter((k) => !this.tries.has(k))); for (const k of names) this.tries.set(k, (this.tries.get(k) ?? 0) + 1);
    this.save(); const strange = without.filter((m) => first.has(nameOf(m)) && ![...this.stack.exchanges.keys()].some((dex) => this.get(m, dex))).map((m) => m.market); if (strange.length) this.log(`without a record of our launcher: ${strange.slice(0, 5).join(", ")}${strange.length > 5 ? ` and ${strange.length - 5} more` : ""}`);
    return this.mine.size > was;
  }
  /** A file that can not be written (a full disk) holds nobody up: what is known stays in memory, it is said once, and every call tries again */
  save() {
    const text = JSON.stringify({ launcher: this.stack.launcher.toBase58(), core: this.stack.core, mine: [...this.mine.values()] }); if (text === this.kept) return;
    try { fs.writeFileSync(`${this.file}.new`, text); fs.renameSync(`${this.file}.new`, this.file); this.kept = text; this.unwritten = false; } catch (e) { if (!this.unwritten) this.log(`the file of the markets that are ours can not be written (${(e as NodeJS.ErrnoException).code}): a start would not know the newest`); this.unwritten = true; }
  }
}
const nameOf = (m: { market: string; marketId: bigint | string }) => `${m.market}/${m.marketId}`, keyOf = (m: { market: string; marketId: bigint | string }, dex: string) => `${nameOf(m)}/${dex}`;
