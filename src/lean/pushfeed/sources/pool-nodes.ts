/**
 * Pool reads from the first node that answers (PFP_POOL_RPC_URL=url[|accounts a call][,url...]). The free nodes refuse a host now and then for 10 s and more, or close a connection just as it is used
 * again; with one node every feed then loses readings, and a new feed waits for its first price.
 */
import type { AccountInfo, PublicKey } from "@solana/web3.js";
import type { PoolConn } from "./pool.ts";
import { NODE_LAG_SLOTS } from "./slot-line.ts";

export interface PoolNode { getMultipleAccountsInfoAndContext(keys: PublicKey[], commitment?: "confirmed"): Promise<{ context: { slot: number }; value: (AccountInfo<Buffer> | null)[] }>; /** accounts in a call; 100 when not said */ most?: number }
/** a node that refused is asked last for this long; one that hangs for twice as long each time it goes on, up to REST_MOST_MS: to ask it costs NODE_WAIT_MS */
export const NODE_REST_MS = 15_000, REST_MOST_MS = 120_000;
/** a node that does not answer in this time counts as failed */
export const NODE_WAIT_MS = 2_500;
export { NODE_LAG_SLOTS };

const HANGS = new Error("pool node: no answer in time");
export function firstOf(nodes: PoolNode[], o: { now?: () => number; log?: (l: string) => void } = {}): PoolConn {
  // The looks between the beats (PoolReader.glance) go to the nodes that take a whole call, never to one that is asked in parts: publicnode refused this Mac when a look came 3 s after a beat of ten parts (26 Dec 2026).
  // They have a list of their own, so that a look that is refused changes nothing for the beats
  const whole = nodes.filter((n) => (n.most ?? 100) >= 100);
  return { ...chosen(nodes, o), look: whole.length ? chosen(whole, { ...(o.now ? { now: o.now } : {}) }).getMultipleAccountsInfoAndContext : null };
}
function chosen(nodes: PoolNode[], o: { now?: () => number; log?: (l: string) => void }): Required<Pick<PoolConn, "getMultipleAccountsInfo" | "getMultipleAccountsInfoAndContext">> {
  const now = o.now ?? Date.now, restUntil = nodes.map(() => -Infinity), bad = nodes.map(() => 0); let newest = 0, on = 0;
  /** some free nodes take fewer accounts in a call than the 100 of the protocol, and a refusal costs seconds: they are asked in parts */
  const call = async (i: number, keys: PublicKey[], sizes?: number[]): Promise<{ slot: number; slots?: number[]; value: (AccountInfo<Buffer> | null)[] }> => {
    // accounts that belong together (`sizes`) in one part, so that they are of one moment; only a group larger than a part is cut
    const most = nodes[i]!.most ?? 100, parts: PublicKey[][] = [[]]; let k = 0; for (const n of sizes ?? keys.map(() => 1)) { if (parts[parts.length - 1]!.length + n > most && parts[parts.length - 1]!.length) parts.push([]); for (const end = k + n; k < end; k++) { if (parts[parts.length - 1]!.length === most) parts.push([]); parts[parts.length - 1]!.push(keys[k]!); } }
    const got = await Promise.all(parts.map((p) => nodes[i]!.getMultipleAccountsInfoAndContext(p, "confirmed")));
    return { slot: Math.min(...got.map((g) => g.context.slot)), ...(parts.length > 1 ? { slots: got.flatMap((g, j) => parts[j]!.map(() => g.context.slot)) } : {}), value: got.flatMap((g) => g.value) };
  };
  const ask = async (i: number, keys: PublicKey[], sizes?: number[]) => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const r = await Promise.race([call(i, keys, sizes), new Promise<never>((_, no) => { timer = setTimeout(() => no(HANGS), NODE_WAIT_MS); })]);
      return { context: { slot: r.slot, ...(r.slots ? { slots: r.slots } : {}) }, value: r.value };
    } finally { clearTimeout(timer); }
  };
  /** with the slot of the answer: a reading is as old as that (pool.ts `timeOf`) */
  const first = async (keys: PublicKey[], _c?: unknown, sizes?: number[]) => {
      const t = now(), rested = (i: number) => Number(restUntil[i]! > t), all = nodes.map((_, i) => i).sort((a, b) => rested(a) - rested(b) || a - b), was = on;
      // after the first one the one that answered last: with two that hang, a round waits for one of them, not for both
      const order = [all[0]!, ...all.slice(1).sort((a, b) => Number(b === was) - Number(a === was))], rest = (i: number, hangs = false) => { restUntil[i] = now() + (hangs ? Math.min(REST_MOST_MS, NODE_REST_MS * 2 ** bad[i]!++) : NODE_REST_MS); };
      let err: unknown, late: { i: number; v: Awaited<ReturnType<typeof ask>> } | undefined;
      const take = (i: number) => { restUntil[i] = -Infinity; bad[i] = 0; if (i !== on) { on = i; o.log?.(`PFP POOLNODE now=${i}`); } };
      for (const i of order) {
        try {
          const v = await ask(i, keys, sizes);
          if (v.context.slot < newest - NODE_LAG_SLOTS) { rest(i); if (!late || v.context.slot > late.v.context.slot) late = { i, v }; continue; }
          newest = Math.max(newest, v.context.slot); take(i); return v;
        } catch (e) {
          err ??= e;
          // a connection that was closed under us says nothing about the node
          if (!/hang up|ECONNRESET/i.test(String((e as Error)?.message))) rest(i, e === HANGS);
        }
      }
      // none is near the newest slot: the good one is silent, or that slot never was (a node behind the one address named it). The best of them, with its own slot: the reader knows how old that is
      if (late) { newest = late.v.context.slot; take(late.i); return late.v; }
      throw err;
  };
  return { getMultipleAccountsInfoAndContext: first, getMultipleAccountsInfo: async (keys) => (await first(keys)).value };
}
/** `url[|accounts a call][,url...]` */
export const poolNodeUrls = (v: string): { url: string; most?: number }[] => v.split(",").map((x) => x.trim()).filter(Boolean).map((x) => {
  const [url, n] = x.split("|"), most = Number(n);
  if (n !== undefined && !(Number.isInteger(most) && most >= 1 && most <= 100)) throw new Error("PFP_POOL_RPC_URL: the number after | is the accounts a call, 1 to 100");
  return { url: url!, ...(n === undefined ? {} : { most }) };
});
