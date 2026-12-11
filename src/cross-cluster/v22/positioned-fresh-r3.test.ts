/**
 * J12 r3 (620ac55): the positioned set is classified on FRESH bytes. getProgramAccounts stays the discovery step; the bytes
 * that decide positioned / flat are re-read with getMultipleAccounts at minContextSlot = the market read slot. A failed or
 * wrong-shaped re-read keeps the gPA bytes (old behaviour).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { loadV22Positioned, positionedFreshReadEnabled, positionedFreshness, refreshPortfolioData } from "./positioned.ts";
import { key, portfolioBytes } from "./test-helpers.ts";

const MARKET = key(300);
const LP = key(301);
const USER = key(302);
const A = key(310);
const LEN = 10607;

function ctx(readSlot: number): never {
  return { market: MARKET, marketAddress: MARKET.toBase58(), label: "T/FRESH", readSlot, layout: { portfolioAccountLen: LEN }, lpPortfolio: LP } as never;
}

function fakeConn(gpa: Uint8Array, gma: ((keys: PublicKey[]) => Array<{ data: Buffer } | null>) | "throw") {
  const calls: Array<{ keys: string[]; minContextSlot?: number; commitment?: string }> = [];
  const conn = {
    getProgramAccounts: async () => [{ pubkey: A, account: { data: Buffer.from(gpa) } }],
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[], cfg: { minContextSlot?: number; commitment?: string }) => {
      calls.push({ keys: keys.map((k) => k.toBase58()), minContextSlot: cfg.minContextSlot, commitment: cfg.commitment });
      if (gma === "throw") throw new Error("Minimum context slot has not been reached");
      return { context: { slot: 1 }, value: gma(keys) };
    },
  };
  return { conn: conn as never, calls };
}

const flat = portfolioBytes({ owner: USER });
const positioned = portfolioBytes({ owner: USER, legs: [{ side: 0, basis: 5n }] });

describe("J12 r3 positioned set on fresh bytes (620ac55)", () => {
  it("gPA serves STALE flat bytes, the fresh re-read shows a position: the account IS a counterparty (re-read at minContextSlot = readSlot)", async () => {
    const before = { ...positionedFreshness };
    const f = fakeConn(flat, () => [{ data: Buffer.from(positioned) }]);
    const r = await loadV22Positioned(f.conn, ctx(5000));
    assert.ok(r);
    assert.equal(r.counterparties.length, 1, "classified on the fresh bytes");
    assert.ok(r.counterparties[0].pubkey.equals(A));
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0].keys, [A.toBase58()]);
    assert.equal(f.calls[0].minContextSlot, 5000);
    assert.equal(f.calls[0].commitment, "processed");
    assert.equal(positionedFreshness.changed - before.changed, 1);
    assert.equal(positionedFreshness.refreshed - before.refreshed, 1);
  });
  it("gPA serves STALE positioned bytes of a liquidated (now flat) account: not a counterparty any more", async () => {
    const f = fakeConn(positioned, () => [{ data: Buffer.from(flat) }]);
    const r = await loadV22Positioned(f.conn, ctx(5000));
    assert.ok(r);
    assert.equal(r.counterparties.length, 0);
  });
  it("negative control: the re-read throws -> the gPA bytes are used (old behaviour), counted failed", async () => {
    const before = positionedFreshness.failed;
    const f = fakeConn(positioned, "throw");
    const r = await loadV22Positioned(f.conn, ctx(5000));
    assert.ok(r);
    assert.equal(r.counterparties.length, 1);
    assert.equal(positionedFreshness.failed - before, 1);
  });
  it("negative control: a re-read of another shape (closed / other magic / other length) is ignored", async () => {
    const otherMagic = Buffer.from(flat);
    otherMagic[0] ^= 0xff;
    for (const bad of [otherMagic, Buffer.from(flat).subarray(0, LEN - 1), null]) {
      const f = fakeConn(positioned, () => [bad === null ? null : { data: bad }]);
      const r = await loadV22Positioned(f.conn, ctx(5000));
      assert.ok(r);
      assert.equal(r.counterparties.length, 1, "kept the gPA bytes");
    }
  });
  it("readSlot 0 sends no minContextSlot; more than 100 keys are chunked", async () => {
    const keys = Array.from({ length: 150 }, (_, i) => key(1000 + i));
    const sizes: number[] = [];
    let mcs: number | undefined = -1;
    const conn = {
      getMultipleAccountsInfoAndContext: async (ks: PublicKey[], cfg: { minContextSlot?: number }) => {
        sizes.push(ks.length);
        mcs = cfg.minContextSlot;
        return { context: { slot: 1 }, value: ks.map(() => ({ data: Buffer.from(flat) })) };
      },
    };
    const out = await refreshPortfolioData(conn as never, keys, 0);
    assert.deepEqual(sizes, [100, 50]);
    assert.equal(mcs, undefined);
    assert.equal(out.size, 150);
  });
});

describe("KEEPER_V22_POSITIONED_FRESH_READ (round-2 finding 5 rollback)", () => {
  it("default on; only the value \"off\" disables it", () => {
    assert.equal(positionedFreshReadEnabled({}), true);
    assert.equal(positionedFreshReadEnabled({ KEEPER_V22_POSITIONED_FRESH_READ: "on" }), true);
    assert.equal(positionedFreshReadEnabled({ KEEPER_V22_POSITIONED_FRESH_READ: " OFF " }), false);
    assert.equal(positionedFreshReadEnabled({ KEEPER_V22_POSITIONED_FRESH_READ: "0" }), true, "not a boolean parse: only off");
  });
  it("=off: no getMultipleAccounts call, classified on the gPA bytes (stale flat stays flat: the pre-620ac55 behaviour)", async () => {
    const prev = process.env.KEEPER_V22_POSITIONED_FRESH_READ;
    process.env.KEEPER_V22_POSITIONED_FRESH_READ = "off";
    try {
      const f = fakeConn(flat, () => [{ data: Buffer.from(positioned) }]);
      const r = await loadV22Positioned(f.conn, ctx(5000));
      assert.ok(r);
      assert.equal(f.calls.length, 0);
      assert.equal(r.counterparties.length, 0);
    } finally {
      if (prev === undefined) delete process.env.KEEPER_V22_POSITIONED_FRESH_READ;
      else process.env.KEEPER_V22_POSITIONED_FRESH_READ = prev;
    }
  });
});
