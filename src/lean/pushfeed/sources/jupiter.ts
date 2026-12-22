import { getJson, type Fetcher, type RawQuote } from "./types.ts";

export const JUPITER_BATCH = 50;
/** Jupiter Price API v3 (GET /price/v3?ids=mint,mint; up to 50 per call). The API gives no timestamp: time = when the response arrived. Tokens it flags/omits are errors. */
export const jupiterV3: Fetcher<"jupiter-v3"> = async (reqs, ctx) => {
  const out = new Map<string, RawQuote | Error>();
  for (let i = 0; i < reqs.length; i += JUPITER_BATCH) {
    const chunk = reqs.slice(i, i + JUPITER_BATCH);
    try {
      const j: any = await getJson(ctx, `${ctx.jupiter.url}/price/v3?ids=${chunk.map((r) => r.spec.mint).join(",")}`, ctx.jupiter.key ? { "x-api-key": ctx.jupiter.key } : {});
      const time = Math.floor(ctx.nowMs() / 1000);
      for (const r of chunk) { const p = Number(j?.[r.spec.mint]?.usdPrice); out.set(r.id, p > 0 && Number.isFinite(p) ? { price: p, time } : new Error("jupiter: no price for mint")); }
    } catch (e) { for (const r of chunk) out.set(r.id, e as Error); }
  }
  return out;
};
