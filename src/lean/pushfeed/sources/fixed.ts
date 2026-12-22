import type { Fetcher } from "./types.ts";

/** Tests only (the entry point refuses it unless PFP_ALLOW_FIXED=1): a constant price, `ageSec` seconds old. */
export const fixed: Fetcher<"fixed"> = async (reqs, ctx) => {
  if (!ctx.allowFixed) throw new Error("fixed source is not allowed");
  return new Map(reqs.map((r) => [r.id, { price: r.spec.price, time: Math.floor(ctx.nowMs() / 1000) - (r.spec.ageSec ?? 0) }]));
};
