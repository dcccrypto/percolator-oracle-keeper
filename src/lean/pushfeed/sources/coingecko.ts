import { getJson, type Fetcher, type RawQuote } from "./types.ts";

/** CoinGecko simple/price by coin id (free tier works keyless; optional demo/pro key goes in a header). time = last_updated_at (often 30-60 s old: size maxAgeSec accordingly). */
export const coingecko: Fetcher<"coingecko"> = async (reqs, ctx) => {
  const out = new Map<string, RawQuote | Error>();
  if (!reqs.length) return out;
  const hdr = ctx.coingecko.key ? { [ctx.coingecko.plan === "pro" ? "x-cg-pro-api-key" : "x-cg-demo-api-key"]: ctx.coingecko.key } : {};
  const j: any = await getJson(ctx, `${ctx.coingecko.url}/api/v3/simple/price?ids=${reqs.map((r) => r.spec.coinId).join(",")}&vs_currencies=usd&include_last_updated_at=true&precision=full`, hdr);
  for (const r of reqs) {
    const e = j?.[r.spec.coinId], price = Number(e?.usd), time = Number(e?.last_updated_at);
    out.set(r.id, price > 0 && Number.isFinite(price) && Number.isFinite(time) ? { price, time } : new Error("coingecko: no price for coin"));
  }
  return out;
};
