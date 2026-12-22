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
 * WHEN: only while `holdAllowed()` says so. The keeper passes "the last read of the Pyth source failed because Hermes could not be
 * reached" (trackFailureKind below). When Hermes answered but its price FAILED the exchange cross-check, the hold is NOT served: the
 * call is the vendored one and is refused ("REFUSING to push: no cross-checked Pyth update"), as before. Cranking toward a price the
 * exchanges disagree with, even within the hold tolerance, is a decision this change does not make.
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
 * Wraps a pythCheckedSource so the keeper can tell WHY its last read gave no update: Hermes could not be reached ("hermes"), or Hermes
 * answered and the price failed the exchange cross-check / publish-age / confidence check ("rejected"), or the read was fine ("ok").
 * The vendored source counts both in `stats` and keeps `latest() === null` in both cases; the kind of the most recent failure is
 * what `hermesUnreachable()` reports. Nothing else about the source changes.
 */
export function trackFailureKind(src: PythCheckedSource): { source: PythCheckedSource; hermesUnreachable: () => boolean } {
  let kind: "none" | "ok" | "hermes" | "rejected" = "none";
  const source: PythCheckedSource = {
    ...src,
    async read(nowMs: number): Promise<SourceReading | null> {
      const h0 = src.stats.hermesErrors, r0 = src.stats.rejected;
      const out = await src.read(nowMs);
      if (src.stats.rejected > r0) kind = "rejected";
      else if (src.stats.hermesErrors > h0) kind = "hermes";
      else if (src.latest() !== null) kind = "ok";
      return out;
    },
  };
  return { source, hermesUnreachable: () => kind === "hermes" };
}
