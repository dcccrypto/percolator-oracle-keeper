/**
 * Concurrent readAtWatermark calls on one endpoint (issue #269).
 *
 * A: a read that started at an older watermark and resolves after a concurrent read raised the watermark must not hand
 *    its older observation to the caller; it is re-read at the current watermark.
 * B: min-slot failures of attempts that started before a newer successful read must not count toward the
 *    poisoned-watermark reset, or three of them clear a watermark that was just proven good.
 *
 * Run with: node --import tsx/esm --test src/cross-cluster/slot-watermark-concurrency.test.ts
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Connection, RpcResponseAndContext } from "@solana/web3.js";
import { readAtWatermark, resetSlotWatermarksForTests } from "./price-reader.ts";

beforeEach(() => {
  resetSlotWatermarksForTests();
});

function ctx<T>(slot: number, value: T): RpcResponseAndContext<T> {
  return { context: { slot }, value };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const behindErr = () => new Error("Minimum context slot has not been reached");
const tick = () => new Promise((r) => setImmediate(r));

describe("readAtWatermark under concurrency (#269)", () => {
  it("A: an older response that resolves after a newer one is not returned; it is re-read at the new watermark", async () => {
    const conn = { rpcEndpoint: "https://ep-a" } as Connection;
    await readAtWatermark(conn, () => Promise.resolve(ctx(50, "init")));

    const slow = deferred<RpcResponseAndContext<string>>();
    const seenA: Array<number | undefined> = [];
    const a = readAtWatermark(conn, (mcs) => {
      seenA.push(mcs);
      return seenA.length === 1 ? slow.promise : Promise.resolve(ctx(201, "fresh"));
    });
    // B starts at the same watermark (50), answers first at slot 200.
    assert.equal(await readAtWatermark(conn, () => Promise.resolve(ctx(200, "b"))), "b");
    // A's first response arrives late, served at slot 100 < 200.
    slow.resolve(ctx(100, "stale"));
    assert.equal(await a, "fresh");
    assert.deepEqual(seenA, [50, 200]);

    // The watermark never went backwards either.
    const seen: Array<number | undefined> = [];
    await readAtWatermark(conn, (mcs) => (seen.push(mcs), Promise.resolve(ctx(202, 0))));
    assert.deepEqual(seen, [201]);
  });

  it("A: a late older response that never catches up fails the read instead of returning the past", async () => {
    const conn = { rpcEndpoint: "https://ep-a" } as Connection;
    await readAtWatermark(conn, () => Promise.resolve(ctx(50, "init")));
    const slow = deferred<RpcResponseAndContext<string>>();
    let calls = 0;
    const a = readAtWatermark(conn, () => {
      calls++;
      return calls === 1 ? slow.promise : Promise.resolve(ctx(100, "still-stale"));
    });
    await readAtWatermark(conn, () => Promise.resolve(ctx(200, "b")));
    slow.resolve(ctx(100, "stale"));
    await assert.rejects(a, /[Mm]inimum context slot/);
    assert.equal(calls, 3);
  });

  it("B: failures of attempts that started before a newer success do not clear the new watermark", async () => {
    const conn = { rpcEndpoint: "https://ep-a" } as Connection;
    await readAtWatermark(conn, () => Promise.resolve(ctx(200, "init")));

    // Three reads whose final attempt is in flight at watermark 200 when a fourth read succeeds at 300.
    const finals = [deferred<RpcResponseAndContext<number>>(), deferred<RpcResponseAndContext<number>>(), deferred<RpcResponseAndContext<number>>()];
    const finalStarted = finals.map(() => deferred<void>());
    const stale = finals.map((d, i) => {
      let n = 0;
      return readAtWatermark(conn, (mcs) => {
        n++;
        if (n < 3) return Promise.reject(behindErr());
        assert.equal(mcs, 200);
        finalStarted[i].resolve();
        return d.promise;
      });
    });
    await Promise.all(finalStarted.map((d) => d.promise));

    await readAtWatermark(conn, () => Promise.resolve(ctx(300, 0)));

    for (const d of finals) d.reject(behindErr());
    for (const p of stale) await assert.rejects(p, /[Mm]inimum context slot/);
    await tick();

    // The watermark proven at 300 survives; the next read still demands it.
    const seen: Array<number | undefined> = [];
    await readAtWatermark(conn, (mcs) => (seen.push(mcs), Promise.resolve(ctx(301, 0))));
    assert.deepEqual(seen, [300]);
  });

  it("B: a slot-100 response after those stale failures is still rejected (no stale price accepted)", async () => {
    const conn = { rpcEndpoint: "https://ep-a" } as Connection;
    await readAtWatermark(conn, () => Promise.resolve(ctx(200, "init")));
    const finals = [0, 1, 2].map(() => deferred<RpcResponseAndContext<string>>());
    const started = finals.map(() => deferred<void>());
    const stale = finals.map((d, i) => {
      let n = 0;
      return readAtWatermark(conn, () => {
        n++;
        if (n < 3) return Promise.reject(behindErr());
        started[i].resolve();
        return d.promise;
      });
    });
    await Promise.all(started.map((d) => d.promise));
    await readAtWatermark(conn, () => Promise.resolve(ctx(300, "new")));
    for (const d of finals) d.reject(behindErr());
    for (const p of stale) await assert.rejects(p);

    await assert.rejects(
      readAtWatermark(conn, () => Promise.resolve(ctx(100, "old-price"))),
      /[Mm]inimum context slot/,
    );
  });

  it("poisoned-watermark recovery still works when the failures are against the current watermark", async () => {
    const conn = { rpcEndpoint: "https://ep-a" } as Connection;
    await readAtWatermark(conn, () => Promise.resolve(ctx(999_999_999, 0)));
    // Three concurrent reads, all started after the poisoned success, all fail.
    const all = [0, 1, 2].map(() => readAtWatermark(conn, () => Promise.reject(behindErr())));
    for (const p of all) await assert.rejects(p);
    const seen: Array<number | undefined> = [];
    assert.equal(await readAtWatermark(conn, (mcs) => (seen.push(mcs), Promise.resolve(ctx(500, "ok")))), "ok");
    assert.deepEqual(seen, [undefined]);
  });
});
