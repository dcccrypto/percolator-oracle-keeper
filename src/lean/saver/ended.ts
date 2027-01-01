/**
 * saver/ended.ts — pools whose creator's lock ended a day and more ago (docs/creator-lock.md of percolator-lean, rule 4): from then on op 22 closes every seat, however far the mark is from the price, and nobody can open. For the helper,
 * which closes them, and the outsider, which says when one stays open. The saver does not know of it: nothing that it imports does.
 *
 * Only the RiskController of the second update has that rule. Until the own node has shown that one as the live program, no pool counts as ended.
 */
import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { RC_CFG_SIZE } from "../rewrite/vendor/companions/risk.js";
import type { Clock, Nodes } from "./nodes.js";

/** so long after the end of its creator's lock, s */ const LAST_CALL = 86_400n;
/** Which program is live is asked so often at the most, answered or not; what a node has shown counts for so long */ export const RULE_MS = 15_000; const SHOWN_MS = 60_000;
/** the sha256 of the RiskController of the second update (e6019585), and its size: the only one that is known to have the rule. Another one has to be named here before it goes live */
const NEXT = "e6019585dfe8bebf503255c0538084e2513e2ce438ebb69eb550b40e09c23d4c", NEXT_SIZE = 193_952, /** before it in the program data: what it is, the slot in which it was made live, who may change it */ HEADER = 45, LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"), WAIT_MS = 4_000;

/** The end of the creator's lock that a pool's config names, chain time in s; null: no lock, or no notice yet. (`lockOf` of companions/client/risk.ts in percolator-lean. Not taken from `vendor`: the saver imports that file, and it stays as it is) */
export function endOf(cfg: Buffer): bigint | null {
  if (cfg.length !== RC_CFG_SIZE || !(cfg[6]! & 0x80) || cfg.readBigUInt64LE(216) !== 0x31765f4b434f4c50n || cfg.readBigUInt64LE(224) !== 0xd3a97c1e5b60f284n) return null;
  const end = cfg.readBigUInt64LE(200); return end === 0xffff_ffff_ffff_ffffn ? null : end;
}
/** the fees of a market that are left when the last seat of an ended pool is closed are paid from a cent on: nobody trades there any more, so they get no larger */ export const LAST_FEES = 10_000n;

/** for so many seconds every seat of this pool can be closed, by the chain's clock; undefined: not yet */
export const lastFor = (cfg: Buffer, unix: bigint): number | undefined => { const end = endOf(cfg); return end === null || unix < end + LAST_CALL ? undefined : Number(unix - end - LAST_CALL); };

/** so far may a clock be off, s */ const HOUR = 3_600n;
/**
 * The chain's clock, s: what the newest answer showed. One that is more than an hour ahead of this machine's own is no answer, and one more than an hour behind the last counts when the next says so too: so one wrong answer changes nothing.
 * When all are ahead for a minute this machine's clock may be the wrong one (`off`): no pool counts as ended by them, and the outsider says that.
 */
export class ChainTime {
  s = 0n; private back = false; private aheadMs: number | null = null;
  /** `wall`: this machine's time, ms (tests have their own) */ constructor(private readonly clock: Clock & { wall?: () => number }) {}
  take(unix: bigint): void { if (Number(unix - HOUR) * 1_000 > (this.clock.wall?.() ?? Date.now())) { this.aheadMs ??= this.clock.now(); return; } this.aheadMs = null; if (unix + HOUR < this.s && !this.back) { this.back = true; return; } this.back = false; this.s = unix; }
  get off(): boolean { return this.aheadMs !== null && this.clock.now() - this.aheadMs >= SHOWN_MS; }
}

/** does the live RiskController have that rule? By what the own node shows */
export class Rule {
  private shownMs = -Infinity; /** when a node last showed which program is live, whichever */ private knownMs = -Infinity; private nextMs = -Infinity; /** the program that was read whole last: the slot in which it was made live, and is it that one */ private build: { slot: bigint; is: boolean } | null = null;
  constructor(private readonly nodes: Nodes, private readonly program: PublicKey, private readonly log: (l: string) => void) {}
  get on(): boolean { return this.nodes.clock.now() - this.shownMs < SHOWN_MS; }
  /** has a node shown lately which one is live? */ get known(): boolean { return this.nodes.clock.now() - this.knownMs < SHOWN_MS; }
  /** asks, when it is time to: one request, and one more for a file that it has not read. Called only while a pool is a day past its end, and nobody waits for it: a node that does not show the program is not to hold up a round */
  async learn(): Promise<void> {
    const { clock } = this.nodes; const at = clock.now(); if (at < this.nextMs) return; this.nextMs = Infinity; const was = this.on, is = await this.isNext().catch(() => null);
    if (is === undefined) this.shownMs = -Infinity; if (is !== null && is !== undefined) { this.knownMs = clock.now(); this.shownMs = is ? clock.now() : -Infinity; if (is !== was) this.log(`the RiskController ${is ? "closes" : "does not close"} every seat from a day after a pool's end on`); } this.nextMs = at + RULE_MS;
  }
  /** its header, and the whole file only when it was made live in another slot than the one read last. Undefined: the node answers, and shows no such account: then no seat is closed until it does. (No answer throws: then what was shown last counts on) */
  private async isNext(): Promise<boolean | undefined> {
    const key = PublicKey.findProgramAddressSync([this.program.toBuffer()], LOADER)[0], { nodes } = this;
    // (not through Nodes.ask: that one asks a silent node again and again, and each of those requests makes the round longer)
    const read = async (length: number) => { nodes.asked++; const r = await Promise.race([nodes.list[0]!.getMultipleAccountsInfoAndContext([key], { commitment: "confirmed", dataSlice: { offset: 0, length } }), nodes.clock.sleep(WAIT_MS).then(() => { throw new Error("no answer"); })]), d = r.value[0]?.data; return d && d.length >= HEADER ? Buffer.from(d) : null; };
    const head = await read(HEADER); if (!head) return undefined; const slot = head.readBigUInt64LE(4); if (this.build?.slot !== slot) { const all = await read(HEADER + NEXT_SIZE); if (!all) return undefined; if (all.readBigUInt64LE(4) !== slot) throw new Error("another program meanwhile"); this.build = { slot, is: createHash("sha256").update(all.subarray(HEADER)).digest("hex") === NEXT }; } return this.build.is;
  }
}

/** a seat with a position: contracts, long above 0 */ export interface Open { key: string; size: bigint }
/**
 * Who goes into the next close, up to `most`. Each close hands a position to the pool, so next comes the side that brings the pool nearer to holding nothing; when it holds nothing, the side that wins while the mark follows the price (`up`: the
 * price is above the mark), which the pool pays. The largest first. `held`: contracts of the pool.
 */
export function together(seats: readonly Open[], held: bigint, up: boolean, most: number): { group: Open[]; held: bigint } {
  const big = (a: Open, b: Open) => { const x = a.size < 0n ? -a.size : a.size, y = b.size < 0n ? -b.size : b.size; return x === y ? 0 : x > y ? -1 : 1; }, longs = seats.filter((s) => s.size > 0n).sort(big), shorts = seats.filter((s) => s.size < 0n).sort(big), group: Open[] = [];
  while (group.length < most && (longs.length || shorts.length)) { const long = held === 0n ? up : held < 0n, x = (long ? longs.shift() ?? shorts.shift() : shorts.shift() ?? longs.shift())!; group.push(x); held += x.size; } return { group, held };
}
