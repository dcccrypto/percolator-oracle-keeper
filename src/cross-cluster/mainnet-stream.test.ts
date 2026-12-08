/** Run with: node --import tsx/esm --test src/cross-cluster/mainnet-stream.test.ts */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { MainnetAccountStream, installMainnetStream, type WsLike } from "./mainnet-stream.ts";

const acct = (n: number) => ({ data: Buffer.from([n]), executable: false, lamports: 1, owner: Keypair.generate().publicKey, rentEpoch: 0 });
function mk() {
  let t = 0;
  const subs = new Map<string, (i: ReturnType<typeof acct>, c: { slot: number }) => void>();
  let slotCb: ((u: { slot: number }) => void) | null = null;
  const ws: WsLike = {
    onAccountChange: (pk, cb) => (subs.set(pk.toBase58(), cb as never), subs.size),
    onSlotChange: (cb) => ((slotCb = cb), 1),
  };
  const s = new MainnetAccountStream(ws, { now: () => t, silenceMs: 2_500, resyncMs: 30_000, readyMs: 1_500, slotLag: 2 });
  s.start();
  return { s, subs, set: (x: number) => (t = x), slot: (n: number) => slotCb!({ slot: n }), notify: (pk: string, n: number, slot: number) => subs.get(pk)!(acct(n), { slot }) };
}
const k = Keypair.generate().publicKey;
const res = (n: number, slot: number) => ({ context: { slot }, value: [acct(n)] });

describe("MainnetAccountStream", () => {
  it("first read subscribes; a read >= readyMs later seeds; then reads are served from the stream", () => {
    const m = mk();
    m.slot(1000);
    assert.equal(m.s.serve([k]), null); // not seeded
    m.s.observe([k], res(1, 990)); // t=0: subscribe only
    assert.equal(m.s.stats().subscribed, 1);
    m.set(1_000); m.slot(1002);
    m.s.observe([k], res(1, 1000)); // too early to seed
    assert.equal(m.s.serve([k]), null);
    m.set(1_600); m.slot(1004);
    m.s.observe([k], res(1, 1003)); // seeds
    const hit = m.s.serve([k])!;
    assert.equal(hit.value[0]!.data[0], 1);
    assert.equal(hit.context.slot, 1002); // lastSlot 1004 - lag 2
  });
  it("a notification updates the served value; an older one does not", () => {
    const m = mk();
    m.slot(1000); m.s.observe([k], res(1, 990)); m.set(1_600); m.slot(1010); m.s.observe([k], res(1, 1008));
    m.notify(k.toBase58(), 2, 1009);
    assert.equal(m.s.serve([k])!.value[0]!.data[0], 2);
    m.notify(k.toBase58(), 9, 1005); // older slot: ignored
    assert.equal(m.s.serve([k])!.value[0]!.data[0], 2);
  });
  it("falls back to RPC when the slot stream is silent, when a key is unseeded, at resync, and below the caller's minContextSlot", () => {
    const m = mk();
    m.slot(1000); m.s.observe([k], res(1, 990)); m.set(1_600); m.slot(1010); m.s.observe([k], res(1, 1008));
    assert.ok(m.s.serve([k]));
    assert.equal(m.s.serve([k], 1009), null); // watermark above the claimed slot (1008)
    assert.ok(m.s.serve([k], 1008));
    assert.equal(m.s.serve([k, Keypair.generate().publicKey]), null); // second key unseeded
    m.set(1_600 + 2_501); // slot messages stopped
    assert.equal(m.s.serve([k]), null);
    m.slot(1100); // stream back
    assert.ok(m.s.serve([k]));
    m.set(1_600 + 30_001); m.slot(1200);
    assert.equal(m.s.serve([k]), null); // resync due
    m.s.observe([k], res(5, 1199)); // re-verified
    assert.equal(m.s.serve([k])!.value[0]!.data[0], 5);
    const st = m.s.stats();
    assert.ok(st.fallbackMinSlot >= 1 && st.fallbackNotSeeded >= 1 && st.fallbackNotLive >= 1 && st.fallbackResync >= 1);
  });
});

/* eslint-disable @typescript-eslint/no-explicit-any */
describe("installMainnetStream", () => {
  it("does nothing unless KEEPER_MAINNET_WS=on", () => {
    const conn = { getMultipleAccountsInfoAndContext: async () => res(1, 1), getAccountInfoAndContext: async () => ({ context: { slot: 1 }, value: acct(1) }) };
    const before = conn.getMultipleAccountsInfoAndContext;
    assert.equal(installMainnetStream(conn as never, { onAccountChange: () => 1, onSlotChange: () => 1 }, {}), null);
    assert.equal(conn.getMultipleAccountsInfoAndContext, before);
  });
  it("wrapped reads hit RPC until seeded, then the stream; non-confirmed commitments always go to RPC", async () => {
    let rpc = 0;
    const conn: any = {
      rpcEndpoint: "x",
      getMultipleAccountsInfoAndContext: async (keys: unknown[]) => (rpc++, { context: { slot: 1010 }, value: keys.map(() => acct(1)) }),
      getAccountInfoAndContext: async () => (rpc++, { context: { slot: 1010 }, value: acct(1) }),
    };
    let slotCb: ((u: { slot: number }) => void) | null = null;
    const s = installMainnetStream(conn as never, { onAccountChange: () => 1, onSlotChange: (cb) => ((slotCb = cb), 1) }, { KEEPER_MAINNET_WS: "on" })!;
    slotCb!({ slot: 1012 });
    await conn.getMultipleAccountsInfoAndContext([k] as never, { commitment: "confirmed" } as never); // subscribes
    await new Promise((r) => setTimeout(r, 1_600));
    slotCb!({ slot: 1014 });
    await conn.getMultipleAccountsInfoAndContext([k] as never, { commitment: "confirmed" } as never); // seeds
    const before = rpc;
    const r = await conn.getMultipleAccountsInfoAndContext([k] as never, { commitment: "confirmed" } as never);
    assert.equal(rpc, before); // served from the stream
    assert.equal(r.context.slot, 1012);
    await conn.getMultipleAccountsInfoAndContext([k] as never, { commitment: "finalized" } as never);
    assert.equal(rpc, before + 1); // other commitment: RPC
    const one = await conn.getAccountInfoAndContext(k as never, { commitment: "confirmed" } as never);
    assert.equal(rpc, before + 1); // single read also served
    assert.equal(one.value!.data[0], 1);
    assert.ok(s.stats().servedReads >= 2);
  });
});
