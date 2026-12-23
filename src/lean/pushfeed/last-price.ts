/**
 * The last price a feed published, read from the chain's own record. A pause clears the price in the account, but not the slot and the number of the last aggregation, and the program logs every
 * aggregation it writes: `EVT_AGG price conf publishSlot aggCount`. Slot and number together name exactly one, so nothing is guessed.
 */
import type { Finality, PublicKey } from "@solana/web3.js";

const OP_POST = 3, EVT_SKIP = 164n, EVT_AGG = 165n, PAGE = 1_000, PAGES = 5;
export interface HistoryConn {
  getSignaturesForAddress(address: PublicKey, o: { limit?: number; before?: string }, commitment?: Finality): Promise<{ signature: string; slot: number; err: unknown }[]>;
  getTransaction(signature: string, o: { commitment: Finality; maxSupportedTransactionVersion: number }): Promise<PostTx | null>;
}
export interface PostTx {
  meta?: { err: unknown; logMessages?: string[] | null; loadedAddresses?: { writable: PublicKey[]; readonly: PublicKey[] } } | null;
  transaction: { message: { staticAccountKeys: PublicKey[]; compiledInstructions: { programIdIndex: number; accountKeyIndexes: number[]; data: Uint8Array }[] } };
}

/** the numbers of every log64 line the program itself wrote, one list per invocation (another program in the same transaction can print the same text) */
function eventsOf(logs: string[], program: string): bigint[][][] {
  const stack: { mine: boolean; events: bigint[][] }[] = [], out: bigint[][][] = [];
  for (const l of logs) {
    const go = /^Program (\w+) invoke \[\d+\]$/.exec(l), log = /^Program log: (0x[0-9a-f]+(?:, 0x[0-9a-f]+){4})$/.exec(l);
    if (go) { const f = { mine: go[1] === program, events: [] as bigint[][] }; stack.push(f); if (f.mine) out.push(f.events); }
    else if (/^Program \w+ (success|failed)/.test(l)) stack.pop();
    else if (log && stack.at(-1)?.mine) stack.at(-1)!.events.push(log[1]!.split(", ").map(BigInt));
  }
  return out;
}
/**
 * What this transaction says about aggregation number `count` of `feed`. `exact`: every entry of its one Post left a skip or an aggregation line, so the lines stand in the order of the feeds.
 * Otherwise (an entry without a quorum leaves no line) all prices published under that number, which can be another feed's. null = the logs are not complete and the program may have been called.
 */
export function aggregationIn(tx: PostTx, program: PublicKey, feed: PublicKey, count: bigint): { exact?: bigint; maybe: bigint[] } | null {
  const logs = tx.meta?.logMessages; if (tx.meta?.err) return { maybe: [] };
  const { staticAccountKeys, compiledInstructions } = tx.transaction.message, keys = [...staticAccountKeys, ...(tx.meta?.loadedAddresses?.writable ?? []), ...(tx.meta?.loadedAddresses?.readonly ?? [])];
  if (!keys.some((k) => k.equals(program))) return { maybe: [] }; // it cannot have called the program
  if (!logs || logs.some((l) => l.startsWith("Log truncated"))) return null;
  const ixs = compiledInstructions.filter((i) => keys[i.programIdIndex]?.equals(program)), calls = eventsOf(logs, program.toBase58());
  const lines = calls.map((c) => c.filter((e) => e[0] === EVT_SKIP || e[0] === EVT_AGG)), named = (e: bigint[]) => e[0] === EVT_AGG && e[4] === count && e[1]! > 0n;
  if (ixs.length === 1 && calls.length === 1 && ixs[0]!.data[0] === OP_POST) {
    const feeds = ixs[0]!.accountKeyIndexes.slice(2).map((i) => keys[i]!), at = feeds.findIndex((k) => k.equals(feed));
    if (at >= 0 && lines[0]!.length === feeds.length) return named(lines[0]![at]!) ? { exact: lines[0]![at]![1]!, maybe: [] } : { maybe: [] };
  }
  return { maybe: lines.flat().filter(named).map((e) => e[1]!) };
}
/** where the last search for a feed's aggregation stopped, per node: the signature before which nothing is as old as its slot. Anyone can put transactions on a feed; a search that starts over each time could be kept busy with them for good */
const reached = new WeakMap<HistoryConn, Map<string, { count: bigint; before?: string; failed: number }>>();
/**
 * undefined = the chain (as this node has it) does not say, or not yet: at most PAGES pages are read at a time and the next call goes on from there.
 * An exact line counts whatever else is in that slot. Without one all transactions of that slot on the feed must be readable, so a single "maybe" is the one that is looked for.
 */
export async function lastPublished(conn: HistoryConn, program: PublicKey, feed: PublicKey, slot: bigint, count: bigint): Promise<bigint | undefined> {
  const places = reached.get(conn) ?? new Map<string, { count: bigint; before?: string; failed: number }>(), id = feed.toBase58(); reached.set(conn, places);
  let at = places.get(id); if (at?.count !== count) places.set(id, at = { count, failed: 0 });
  const maybe: bigint[] = []; let before = at.before, unread = false;
  const settled = () => { if (!unread) places.delete(id); return !unread && maybe.length === 1 ? maybe[0] : undefined; };
  for (let page = 0; page < PAGES; page++) {
    let got; try { got = await conn.getSignaturesForAddress(feed, { limit: PAGE, ...(before ? { before } : {}) }, "confirmed"); } catch (e) { if (++at.failed >= 3) places.delete(id); throw e; } // it may be the place that the node refuses
    at.failed = 0;
    for (const s of got) {
      if (BigInt(s.slot) > slot || s.err) continue;
      if (BigInt(s.slot) < slot) return settled();
      const tx = await conn.getTransaction(s.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }), r = tx && aggregationIn(tx, program, feed, count);
      if (r?.exact !== undefined) { places.delete(id); return r.exact; }
      if (r) maybe.push(...r.maybe); else unread = true; // not served yet, or cut
    }
    if (got.length < PAGE) return settled();
    before = got.at(-1)!.signature; if (BigInt(got.at(-1)!.slot) > slot) at.before = before;
  }
  return undefined;
}
