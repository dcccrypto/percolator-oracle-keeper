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
 * Otherwise (an entry without a quorum leaves no line) all prices published under that number, which can be another feed's. null = the logs are not complete.
 */
export function aggregationIn(tx: PostTx, program: PublicKey, feed: PublicKey, count: bigint): { exact?: bigint; maybe: bigint[] } | null {
  const logs = tx.meta?.logMessages; if (tx.meta?.err) return { maybe: [] };
  if (!logs || logs.some((l) => l.startsWith("Log truncated"))) return null;
  const { staticAccountKeys, compiledInstructions } = tx.transaction.message, keys = [...staticAccountKeys, ...(tx.meta?.loadedAddresses?.writable ?? []), ...(tx.meta?.loadedAddresses?.readonly ?? [])];
  const ixs = compiledInstructions.filter((i) => keys[i.programIdIndex]?.equals(program)), calls = eventsOf(logs, program.toBase58());
  const lines = calls.map((c) => c.filter((e) => e[0] === EVT_SKIP || e[0] === EVT_AGG)), named = (e: bigint[]) => e[0] === EVT_AGG && e[4] === count && e[1]! > 0n;
  if (ixs.length === 1 && calls.length === 1 && ixs[0]!.data[0] === OP_POST) {
    const feeds = ixs[0]!.accountKeyIndexes.slice(2).map((i) => keys[i]!), at = feeds.findIndex((k) => k.equals(feed));
    if (at >= 0 && lines[0]!.length === feeds.length) return named(lines[0]![at]!) ? { exact: lines[0]![at]![1]!, maybe: [] } : { maybe: [] };
  }
  return { maybe: lines.flat().filter(named).map((e) => e[1]!) };
}
/** undefined = the chain (as this node has it) does not say. All transactions of that slot on the feed are looked at, so a single "maybe" is the one that is looked for. */
export async function lastPublished(conn: HistoryConn, program: PublicKey, feed: PublicKey, slot: bigint, count: bigint): Promise<bigint | undefined> {
  const maybe: bigint[] = []; let before: string | undefined, found = false;
  for (let page = 0; page < PAGES; page++) {
    const got = await conn.getSignaturesForAddress(feed, { limit: PAGE, ...(before ? { before } : {}) }, "confirmed");
    for (const s of got) {
      if (BigInt(s.slot) > slot || s.err) continue;
      if (BigInt(s.slot) < slot) return found && maybe.length === 1 ? maybe[0] : undefined;
      const tx = await conn.getTransaction(s.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }), r = tx && aggregationIn(tx, program, feed, count);
      if (!r) return undefined; // not served yet, or cut: asked again later
      if (r.exact !== undefined) return r.exact;
      found = true; maybe.push(...r.maybe);
    }
    if (got.length < PAGE) return found && maybe.length === 1 ? maybe[0] : undefined;
    before = got.at(-1)!.signature;
  }
  return undefined;
}
