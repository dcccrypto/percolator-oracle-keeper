/**
 * rewrite/watch.ts — tells the keeper at once that a price account has changed, over one websocket.
 *
 * Closes that owners of seats ask for on the chain (wishes.ts) are one more subscription: seats whose state is 1. All feeds of our PushFeed program are ONE subscription, so that the token of a market launched a minute ago is in it from its first price on; every other price account (Pyth) has one of its own.
 * What comes is a hint and nothing more: it makes the keeper send the crank now that it would have sent in its next round, and the program reads the price itself. A socket that is silent, late or lies costs at most the fee of a
 * crank; without it the rounds find every price as before. It is no part of the request budget.
 */
import type { AccountInfo, Connection, Context, PublicKey } from "@solana/web3.js";
import { errText } from "./core.js";
import type { Acct } from "./chain.js";
import { SEAT_SIZE } from "./vendor/companions/orders.js";
import { FEED_SIZE } from "./vendor/companions/pushfeed.js";

type Conn = Pick<Connection, "onAccountChange" | "onProgramAccountChange" | "removeAccountChangeListener">;
/** other price accounts watched at most (a free endpoint allows some 100 subscriptions on a socket) */
const MOST = 50, /** the pushers post every few seconds, and a close that an owner asked for needs such a price anyway: a socket without any for so long tells us nothing about seats either */ SILENT_MS = 30_000;

export class Watch {
  readonly stats = { hits: 0, lastMs: 0, accounts: 0 };
  private readonly ids = new Map<string, number>();
  constructor(private readonly o: { conn: Conn; push: PublicKey | null; now: () => number; log: (l: string) => void; hit: (key: string, a: Acct) => void; seats?: PublicKey | null; seat?: (key: PublicKey, a: Acct) => void }) {
    this.bornMs = o.now();
    if (o.push) try { o.conn.onProgramAccountChange(o.push, (k, c) => this.hit(k.accountId.toBase58(), k.accountInfo, c), { commitment: "processed", filters: [{ dataSize: FEED_SIZE }] }); } catch (e) { o.log(`WARNING the price feeds are not watched: ${errText(e).slice(0, 160)}`); }
    if (o.seats && o.seat) try { o.conn.onProgramAccountChange(o.seats, (k, c) => o.seat!(k.accountId, { data: Buffer.from(k.accountInfo.data), owner: k.accountInfo.owner, lamports: k.accountInfo.lamports, slot: c.slot }), { commitment: "processed", filters: [{ dataSize: SEAT_SIZE }, { memcmp: { offset: 6, bytes: "2" } }] }); /* ("2" is the byte 1 in base58) */ this.seats = true; } catch (e) { o.log(`WARNING the seats are not watched: ${errText(e).slice(0, 160)}`); }
  }
  /** seats are watched, and the socket lives (or has just been opened) */ private readonly seats: boolean = false; private readonly bornMs: number; get tells(): boolean { return this.seats && this.o.now() - Math.max(this.bornMs, this.stats.lastMs) < SILENT_MS; }
  private hit(key: string, a: AccountInfo<Buffer>, c: Context): void { this.stats.hits++; this.stats.lastMs = this.o.now(); this.o.hit(key, { data: Buffer.from(a.data), owner: a.owner, lamports: a.lamports, slot: c.slot }); }
  /** the price accounts in use now: new ones are watched, the others no more */
  keep(keys: readonly PublicKey[]): void {
    const want = new Map(keys.slice(0, MOST).map((k) => [k.toBase58(), k]));
    for (const [k, id] of this.ids) if (!want.has(k)) { this.ids.delete(k); void Promise.resolve(this.o.conn.removeAccountChangeListener(id)).catch(() => undefined); }
    for (const [k, key] of want) if (!this.ids.has(k)) try { this.ids.set(k, this.o.conn.onAccountChange(key, (a, c) => this.hit(k, a, c), { commitment: "processed" })); } catch (e) { this.o.log(`WARNING the price ${k} is not watched: ${errText(e).slice(0, 160)}`); }
    this.stats.accounts = this.ids.size;
  }
}
