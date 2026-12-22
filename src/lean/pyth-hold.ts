/**
 * lean/pyth-hold.ts — PythAdapterPusher whose liveness hold also works when no cross-checked Hermes update is available.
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
 * When a vendor bump makes the pinned test in pyth-hold.test.ts fail, upstream changed this: delete this file.
 */
import { PythAdapterPusher, type PythAdapterPusherOptions, type PythCheckedReading } from "./vendor/percolator-cli/lean/index.js";

const I64_MAX = (1n << 63n) - 1n;

type PushArgs = Parameters<PythAdapterPusher["push"]>[0];

export class HoldAwarePythAdapterPusher extends PythAdapterPusher {
  private readonly gate: { price: bigint | null };

  constructor(o: PythAdapterPusherOptions) {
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
  }

  /**
   * The placeholder is visible only inside the synchronous part of the vendored push(): that is where it reads `source.latest()`,
   * once, before its first await (when the adapter cfg is already loaded, which is made sure of first). The gate is closed again
   * before this method yields, so a second push on the same pusher can never see it, whatever it is awaiting.
   */
  override async push(a: PushArgs) {
    if (!a.hold) return super.push(a);
    if (this.cfg === null) await this.init();
    this.gate.price = a.hold.price;
    let p: ReturnType<PythAdapterPusher["push"]>;
    try { p = super.push(a); } finally { this.gate.price = null; }
    return p;
  }
}
