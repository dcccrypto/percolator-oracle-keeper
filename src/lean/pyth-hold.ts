/**
 * lean/pyth-hold.ts — PythAdapterPusher whose liveness hold also works while Hermes is UNREACHABLE.
 *
 * The vendored push() checks for a fresh Hermes update before it reads `hold`, although a hold posts nothing: it cranks the
 * price already on chain, and only while that price is usable by the adapter and within `tolBps` of the hold target.
 *
 * The vendored file stays untouched (lean:vendor-check allows no local edits). For a call that carries `hold` only,
 * `source.latest()` returns a placeholder reading (fresh, priced at the hold target, newer than any on-chain feed). The vendored
 * code forces `post = false` on a hold and reads `reading.update` only when it posts, so the placeholder only gets the call past
 * the two entry checks; the hold's own checks still run on the real on-chain account. Calls without `hold` behave exactly as
 * the vendored class.
 *
 * WHEN: only while `holdAllowed()` says so. The keeper passes "the verdict of the last ANSWERED read of the Pyth source is accepted"
 * (trackVerdict below). One rule: Hermes answered and the price passed the exchange cross-check = accepted; Hermes answered and it
 * did not = rejected; a read that got no answer (Hermes error, throttled) never changes the verdict. After a restart there is no
 * verdict, so no hold is served until one read has been accepted. A rejection therefore latches until Hermes gives a price the
 * exchanges accept, and the hold never cranks toward a price they rejected. COST: rejected and then Hermes down (or restart with
 * Hermes down) means no hold: the call is the vendored refusal ("REFUSING to push: no cross-checked Pyth update") and the market can
 * age out, the same as before this change.
 *
 * When a vendor bump makes the pinned test in pyth-hold.test.ts fail, upstream changed this: delete this file.
 */
import { PythAdapterPusher, type PythAdapterPusherOptions, type PythCheckedReading, type PythCheckedSource, type SourceReading } from "./vendor/percolator-cli/lean/index.js";

const I64_MAX = (1n << 63n) - 1n;

type PushArgs = Parameters<PythAdapterPusher["push"]>[0];

export class HoldAwarePythAdapterPusher extends PythAdapterPusher {
  private readonly gate: { price: bigint | null };
  private readonly holdAllowed: () => boolean;

  constructor(o: PythAdapterPusherOptions & { holdAllowed: () => boolean }) {
    const gate: { price: bigint | null } = { price: null };
    const now = o.now ?? Date.now;
    super({
      ...o,
      source: {
        latest: (): PythCheckedReading | null => gate.price === null ? o.source.latest()
          : ({ priceE6: gate.price, confE6: 0n, fetchedMs: now(), feed: { publishTime: I64_MAX } } as unknown as PythCheckedReading),
      },
    });
    this.gate = gate;
    this.holdAllowed = o.holdAllowed;
  }

  /**
   * The placeholder is visible only inside the synchronous part of the vendored push(): that is where it reads `source.latest()`,
   * once, before its first await (when the adapter cfg is already loaded, which is made sure of first). The gate is closed again
   * before this method yields, so a second push on the same pusher can never see it, whatever it is awaiting.
   */
  override async push(a: PushArgs) {
    if (!a.hold || !this.holdAllowed()) return super.push(a);
    if (this.cfg === null) await this.init();
    this.gate.price = a.hold.price;
    let p: ReturnType<PythAdapterPusher["push"]>;
    try { p = super.push(a); } finally { this.gate.price = null; }
    return p;
  }
}

/**
 * Wraps a pythCheckedSource and keeps the verdict of the last ANSWERED read: "accepted" (Hermes answered, the price passed the
 * exchange cross-check, age and confidence checks), "rejected" (Hermes answered, a check failed) or "none" (nothing answered yet,
 * e.g. after a restart). A read that got no answer (Hermes error, 429/500, unreadable reply, throttled) leaves `latest()` null (or unchanged) and changes nothing.
 * `accepted()` is true only for "accepted". Reads are ordered by when they STARTED: a slow older read that ends after a newer one
 * cannot override it. The vendored source counts rejections in `stats.rejected`; a read is "rejected" if that moved inside its own window
 * and "accepted" if it did not and `latest()` holds a price (reads that overlap share the counter, which can only turn an accepted
 * read into a rejection, never the other way round). Nothing else about the source changes.
 */
export function trackVerdict(src: PythCheckedSource): { source: PythCheckedSource; accepted: () => boolean } {
  let seq = 0, verdictSeq = -1, verdict: "none" | "accepted" | "rejected" = "none";
  const source: PythCheckedSource = {
    ...src,
    async read(nowMs: number): Promise<SourceReading | null> {
      const mine = seq++;
      const r0 = src.stats.rejected;
      const out = await src.read(nowMs);
      let v: "accepted" | "rejected" | null = null;
      if (src.stats.rejected > r0) v = "rejected";
      else if (src.latest() !== null) v = "accepted";
      if (v !== null && mine > verdictSeq) { verdictSeq = mine; verdict = v; }
      return out;
    },
  };
  return { source, accepted: () => verdict === "accepted" };
}
