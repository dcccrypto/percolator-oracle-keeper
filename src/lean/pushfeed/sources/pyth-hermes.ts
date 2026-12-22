import { getJson, type Fetcher, type RawQuote } from "./types.ts";

/** Pyth Hermes latest price: one request for all feed ids. time = the feed's publish_time. Bearer key optional (public Hermes answers 401 without one). */
export const pythHermes: Fetcher<"pyth-hermes"> = async (reqs, ctx) => {
  const out = new Map<string, RawQuote | Error>();
  if (!reqs.length) return out;
  const q = reqs.map((r) => `ids[]=0x${r.spec.feedId.replace(/^0x/, "").toLowerCase()}`).join("&");
  const j: any = await getJson(ctx, `${ctx.hermes.url}/v2/updates/price/latest?${q}&parsed=true&encoding=hex`, ctx.hermes.key ? { Authorization: `Bearer ${ctx.hermes.key}` } : {});
  const parsed: any[] = Array.isArray(j?.parsed) ? j.parsed : [];
  for (const r of reqs) {
    const id = r.spec.feedId.replace(/^0x/, "").toLowerCase();
    const p = parsed.find((x) => String(x?.id).replace(/^0x/, "").toLowerCase() === id)?.price;
    const price = Number(p?.price) * 10 ** Number(p?.expo), time = Number(p?.publish_time);
    out.set(r.id, p && price > 0 && Number.isFinite(price) && Number.isFinite(time) ? { price, time } : new Error("hermes: no price for feed"));
  }
  return out;
};
