import { SOL_MINT } from "../user-policy.ts";
import { getJson, type Fetcher, type RawQuote } from "./types.ts";

/** mints per call: the API takes 50, one of them is SOL */
export const JUPITER_BATCH = 49;
/**
 * Jupiter Price API v3 (GET /price/v3?ids=mint,mint; up to 50 per call): the price of the token's last trade, however long ago that was (quiet tokens: hours), and `blockId`, the slot of that trade.
 * `time` = when the response arrived. SOL is asked for in every call: it trades all the time, so its slot is "now" (our own cluster's slot is no help, on devnet it is another chain). Tokens the API flags/omits are errors.
 */
export const jupiterV3: Fetcher<"jupiter-v3"> = async (reqs, ctx) => {
  const out = new Map<string, RawQuote | Error>();
  for (let i = 0; i < reqs.length; i += JUPITER_BATCH) {
    const chunk = reqs.slice(i, i + JUPITER_BATCH);
    try {
      const j: any = await getJson(ctx, `${ctx.jupiter.url}/price/v3?ids=${[...new Set([...chunk.map((r) => r.spec.mint), SOL_MINT])].join(",")}`, ctx.jupiter.key ? { "x-api-key": ctx.jupiter.key } : {});
      const time = Math.floor(ctx.nowMs() / 1000), num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x > 0 ? x : undefined), tip = num(j?.[SOL_MINT]?.blockId);
      for (const r of chunk) {
        const p = Number(j?.[r.spec.mint]?.usdPrice), block = num(j?.[r.spec.mint]?.blockId); if (!(p > 0 && Number.isFinite(p))) { out.set(r.id, new Error("jupiter: no price for mint")); continue; }
        out.set(r.id, { price: p, time, ...(block !== undefined ? { block } : {}), ...(tip !== undefined ? { tip } : {}) });
      }
    } catch (e) { for (const r of chunk) out.set(r.id, e as Error); }
  }
  return out;
};
