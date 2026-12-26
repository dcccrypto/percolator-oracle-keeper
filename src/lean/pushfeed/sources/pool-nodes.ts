/**
 * Pool reads from the first node that answers (PFP_POOL_RPC_URL=url[|accounts a call][,url...]). The free nodes refuse a host now and then for 10 s and more, or close a connection just as it is used
 * again; with one node every feed then loses readings, and a new feed waits for its first price.
 */
import type { AccountInfo, PublicKey } from "@solana/web3.js";
import type { PoolConn } from "./pool.ts";

export interface PoolNode { getMultipleAccountsInfoAndContext(keys: PublicKey[], commitment?: "confirmed"): Promise<{ context: { slot: number }; value: (AccountInfo<Buffer> | null)[] }>; /** accounts in a call; 100 when not said */ most?: number }
/** a node that refused is asked last for this long */
export const NODE_REST_MS = 15_000;
/** a node that does not answer in this time counts as failed */
export const NODE_WAIT_MS = 2_500;
/**
 * 6 s: an answer this far behind the newest one seen is no reading of now. A node that stands in for longer sets the newest slot itself; then Jupiter tells what it is
 * behind (`told` in pool.ts). Measured on 26 Dec 2026: the free nodes were 0 to 3 slots behind the paid one.
 */
export const NODE_LAG_SLOTS = 15;

export function firstOf(nodes: PoolNode[], o: { now?: () => number; log?: (l: string) => void } = {}): PoolConn {
  const now = o.now ?? Date.now, restUntil = nodes.map(() => -Infinity); let newest = 0, on = 0;
  /** some free nodes take fewer accounts in a call than the 100 of the protocol, and a refusal costs seconds: they are asked in parts */
  const call = async (i: number, keys: PublicKey[]): Promise<{ slot: number; value: (AccountInfo<Buffer> | null)[] }> => {
    const most = nodes[i]!.most ?? 100, parts: PublicKey[][] = []; for (let k = 0; k < Math.max(1, keys.length); k += most) parts.push(keys.slice(k, k + most));
    const got = await Promise.all(parts.map((p) => nodes[i]!.getMultipleAccountsInfoAndContext(p, "confirmed")));
    return { slot: Math.min(...got.map((g) => g.context.slot)), value: got.flatMap((g) => g.value) };
  };
  const ask = async (i: number, keys: PublicKey[]) => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const r = await Promise.race([call(i, keys), new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error("pool node: no answer in time")), NODE_WAIT_MS); })]);
      if (r.slot < newest - NODE_LAG_SLOTS) throw new Error(`pool node is ${newest - r.slot} slots behind`);
      newest = Math.max(newest, r.slot);
      return { context: { slot: r.slot }, value: r.value };
    } finally { clearTimeout(timer); }
  };
  /** with the slot of the answer: a reading is as old as that (pool.ts `timeOf`) */
  const first = async (keys: PublicKey[]) => {
      const t = now(), order = nodes.map((_, i) => i).sort((a, b) => Number(restUntil[a]! > t) - Number(restUntil[b]! > t) || a - b);
      let err: unknown;
      for (const i of order) {
        try {
          const v = await ask(i, keys);
          restUntil[i] = -Infinity; if (i !== on) { on = i; o.log?.(`PFP POOLNODE now=${i}`); }
          return v;
        } catch (e) {
          err ??= e;
          // a connection that was closed under us says nothing about the node
          if (!/hang up|ECONNRESET/i.test(String((e as Error)?.message))) restUntil[i] = now() + NODE_REST_MS;
        }
      }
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
