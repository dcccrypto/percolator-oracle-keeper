import { SOL_MINT } from "../user-policy.ts";
import { getJson, type Fetcher, type RawQuote } from "./types.ts";

/** mints per call: the API takes 50, one of them is SOL */
export const JUPITER_BATCH = 49;
/** an estimate that is only used for a trade that was already old when this pusher first saw it */
const SLOT_SEC = 0.4;
/**
 * Jupiter Price API v3 (GET /price/v3?ids=mint,mint; up to 50 per call): the price of the token's last trade, however long ago that was (quiet tokens: hours), and `blockId`, the slot of that trade.
 * `time` = when the response arrived; `madeSec` = when the trade was made. SOL is asked for in every call: it trades all the time, so its slot is "now" (our own cluster's slot is no help, on devnet it is another chain),
 * and its price tells what an old trade against SOL is worth today. Tokens the API flags/omits are errors.
 */
export const jupiterV3: Fetcher<"jupiter-v3"> = async (reqs, ctx) => {
  const out = new Map<string, RawQuote | Error>();
  for (let i = 0; i < reqs.length; i += JUPITER_BATCH) {
    const chunk = reqs.slice(i, i + JUPITER_BATCH);
    try {
      const j: any = await getJson(ctx, `${ctx.jupiter.url}/price/v3?ids=${[...new Set([...chunk.map((r) => r.spec.mint), SOL_MINT])].join(",")}`, ctx.jupiter.key ? { "x-api-key": ctx.jupiter.key } : {});
      const time = Math.floor(ctx.nowMs() / 1000), num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x > 0 ? x : undefined), sol = num(j?.[SOL_MINT]?.usdPrice), top = num(j?.[SOL_MINT]?.blockId);
      for (const r of chunk) {
        const p = Number(j?.[r.spec.mint]?.usdPrice), block = num(j?.[r.spec.mint]?.blockId); if (!(p > 0 && Number.isFinite(p))) { out.set(r.id, new Error("jupiter: no price for mint")); continue; }
        const madeSec = time - (block !== undefined && top !== undefined && top > block ? Math.round((top - block) * SLOT_SEC) : 0);
        out.set(r.id, { price: p, time, madeSec, ...(block !== undefined ? { block } : {}), ...(top !== undefined ? { tip: top } : {}), ...(sol !== undefined ? { sol, solThen: sol } : {}) });
      }
    } catch (e) { for (const r of chunk) out.set(r.id, e as Error); }
  }
  return out;
};
/** `next` is the same trade as `prev` (the same slot, or the same price when the API names none): then it was made no later than we first thought, and SOL's price from then stands. While the chain or Jupiter's
 *  own index stands still every slot looks young: what counts is since when we have seen this trade */
export function sameTrade(prev: RawQuote | undefined, next: RawQuote): RawQuote {
  if (!prev || next.madeSec === undefined || prev.madeSec === undefined || (next.block !== undefined || prev.block !== undefined ? next.block !== prev.block : next.price !== prev.price)) return next;
  return { ...next, madeSec: Math.min(prev.madeSec, next.madeSec), ...(prev.solThen !== undefined ? { solThen: prev.solThen } : {}) };
}
