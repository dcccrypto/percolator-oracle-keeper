/**
 * Pool reads from the first node that answers (PFP_POOL_RPC_URL=url[|accounts a call][,url...]). The free nodes refuse a host now and then for 10 s and more, or close a connection just as it is used
 * again; with one node every feed then loses readings, and a new feed waits for its first price.
 */
import type { AccountInfo, PublicKey } from "@solana/web3.js";
import type { PoolConn } from "./pool.ts";
import { Chain } from "./chain.ts";
import { NODE_LAG_SLOTS } from "./slot-line.ts";

export interface PoolNode { getMultipleAccountsInfoAndContext(keys: PublicKey[], commitment?: "confirmed"): Promise<{ context: { slot: number }; value: (AccountInfo<Buffer> | null)[] }>; /** accounts in a call; 100 when not said */ most?: number; /** asked every round, so that this node has a voice too (chain.ts) */ getSlot?(commitment: "confirmed"): Promise<number> }
/** a node that refused is asked last for this long; one that hangs for twice as long each time it goes on, up to REST_MOST_MS: to ask it costs NODE_WAIT_MS */
export const NODE_REST_MS = 15_000, REST_MOST_MS = 120_000;
/** a node that does not answer in this time counts as failed */
export const NODE_WAIT_MS = 2_500;
export { NODE_LAG_SLOTS };
const NOT_THE_CHAIN = "pool node: its slot is not known to be the chain's";

const HANGS = new Error("pool node: no answer in time");
export function firstOf(nodes: PoolNode[], o: { now?: () => number; log?: (l: string) => void; /** one for all connections of the process */ chain?: Chain } = {}): PoolConn {
  const chain = o.chain ?? new Chain(), now = o.now ?? Date.now;
  // The looks between the beats (PoolReader.glance) go to the nodes that take a whole call, never to one that is asked in parts: publicnode refused this Mac when a look came 3 s after a beat of ten parts (26 Dec 2026).
  // They have a list of their own, so that a look that is refused changes nothing for the beats
  const whole = nodes.filter((n) => (n.most ?? 100) >= 100);
  const who = (n: PoolNode) => `node ${nodes.indexOf(n)}`, hear = (n: PoolNode, slot: number) => chain.hear(slot, now(), who(n));
  const beats = chosen(nodes, { now, chain, hear, ...(o.log ? { log: o.log } : {}) }), looks = chosen(whole, { now, chain, hear });
  // the nodes that a round does not read from say where the chain is; no answer is no word
  const round: typeof beats.getMultipleAccountsInfoAndContext = (keys, c, sizes) => { nodes.forEach((n, i) => { if (i !== beats.on() && !beats.rests(i)) n.getSlot?.("confirmed").then((slot) => { hear(n, slot); }, () => {}); }); return beats.getMultipleAccountsInfoAndContext(keys, c, sizes); };
  return { chain, getMultipleAccountsInfoAndContext: round, getMultipleAccountsInfo: async (keys) => (await round(keys)).value, look: whole.length ? looks.getMultipleAccountsInfoAndContext : null };
}
function chosen(nodes: PoolNode[], o: { now: () => number; log?: (l: string) => void; chain: Chain; hear: (n: PoolNode, slot: number) => boolean | undefined }) {
  const now = o.now, restUntil = nodes.map(() => -Infinity), bad = nodes.map(() => 0); let on = 0;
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
  /** with the slot of the answer: a reading is as old as that */
  const first: NonNullable<PoolConn["getMultipleAccountsInfoAndContext"]> = async (keys, _c, sizes) => {
      const t = now(), rested = (i: number) => Number(restUntil[i]! > t), all = nodes.map((_, i) => i).sort((a, b) => rested(a) - rested(b) || a - b), was = on;
      // after the first one the one that answered last: with two that hang, a round waits for one of them, not for both
      const order = [all[0]!, ...all.slice(1).sort((a, b) => Number(b === was) - Number(a === was))], rest = (i: number, hangs = false) => { restUntil[i] = now() + (hangs ? Math.min(REST_MOST_MS, NODE_REST_MS * 2 ** bad[i]!++) : NODE_REST_MS); };
      let err: unknown, late: { i: number; v: Awaited<ReturnType<typeof ask>> } | undefined;
      const take = (i: number) => { restUntil[i] = -Infinity; bad[i] = 0; if (i !== on) { on = i; o.log?.(`PFP POOLNODE now=${i}`); } };
      for (const i of order) {
        try {
          const v = await ask(i, keys, sizes);
          // a slot that is not the chain's: what came with it has no age. The next node is asked in the same round
          const known = o.hear(nodes[i]!, v.context.slot); if (!known) { err ??= new Error(NOT_THE_CHAIN); if (known === false) rest(i); continue; }
          if (v.context.slot < o.chain.top!.slot - NODE_LAG_SLOTS) { rest(i); if (!late || v.context.slot > late.v.context.slot) late = { i, v }; continue; }
          take(i); return v;
        } catch (e) {
          err ??= e;
          // a connection that was closed under us says nothing about the node
          if (!/hang up|ECONNRESET/i.test(String((e as Error)?.message))) rest(i, e === HANGS);
        }
      }
      // none is near the chain's slot. The best of them, with its own slot: the reader knows how old that is
      if (late) { take(late.i); return late.v; }
      throw err;
  };
  return { getMultipleAccountsInfoAndContext: first, on: () => on, rests: (i: number) => restUntil[i]! > now() };
}
/** `url[|accounts a call][,url...]` */
export const poolNodeUrls = (v: string): { url: string; most?: number }[] => v.split(",").map((x) => x.trim()).filter(Boolean).map((x) => {
  const [url, n] = x.split("|"), most = Number(n);
  if (n !== undefined && !(Number.isInteger(most) && most >= 1 && most <= 100)) throw new Error("PFP_POOL_RPC_URL: the number after | is the accounts a call, 1 to 100");
  return { url: url!, ...(n === undefined ? {} : { most }) };
});
