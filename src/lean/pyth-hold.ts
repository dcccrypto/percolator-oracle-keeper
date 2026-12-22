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
 * reached, and no read has been rejected since the last good one" (trackFailureKind below). When Hermes answered and its price FAILED
 * the exchange cross-check, the hold is NOT served, and stays off through later Hermes failures until a read is good again: the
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
 * Wraps a pythCheckedSource so the keeper can tell WHY its reads gave no update: Hermes could not be reached ("hermes"), or Hermes
 * answered and the price failed the exchange cross-check / publish-age / confidence check ("rejected"), or the read was fine ("ok").
 * The vendored source counts both failures in `stats` and keeps `latest() === null` in both cases.
 *
 * `hermesUnreachable()` is true only when the most recent outcome is a Hermes failure AND no read has been rejected since the last
 * good read. A rejection is sticky: a failed Hermes request right after Hermes handed over a price the exchanges rejected does not
 * make the hold crank toward that price (the vendored source also drops the exchange prices it read on a Hermes error, so the
 * failure itself says nothing about the price). Only a good read clears a rejection. Outcomes are ordered by when their READ
 * STARTED, so a slow older read that ends after a newer one can neither re-open nor hide anything.
 * Nothing else about the source changes.
 */
export function trackFailureKind(src: PythCheckedSource): { source: PythCheckedSource; hermesUnreachable: () => boolean } {
  let seq = 0, okSeq = -1, rejSeq = -1, hermSeq = -1;
  const source: PythCheckedSource = {
    ...src,
    async read(nowMs: number): Promise<SourceReading | null> {
      const mine = seq++;
      const h0 = src.stats.hermesErrors, r0 = src.stats.rejected;
      const out = await src.read(nowMs);
      if (src.stats.rejected > r0) rejSeq = Math.max(rejSeq, mine);
      else if (src.stats.hermesErrors > h0) hermSeq = Math.max(hermSeq, mine);
      else if (src.latest() !== null) okSeq = Math.max(okSeq, mine);
      return out;
    },
  };
  return { source, hermesUnreachable: () => hermSeq > okSeq && rejSeq <= okSeq };
}
