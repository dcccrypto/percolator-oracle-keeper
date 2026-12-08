/** Run with: node --import tsx/esm --test src/cross-cluster/mainnet-stream.test.ts */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { MainnetAccountStream, installMainnetStream, type WsLike } from "./mainnet-stream.ts";

const owner = Keypair.generate().publicKey;
const acct = (n: number) => ({ data: Buffer.from([n]), executable: false, lamports: 1, owner, rentEpoch: 0 });
const res = (vals: number[], slot: number) => ({ context: { slot }, value: vals.map(acct) });

function mk() {
  let t = 0;
  const subs = new Map<string, (i: ReturnType<typeof acct>, c: { slot: number }) => void>();
  const removed: number[] = [];
  let slotCb: ((u: { slot: number }) => void) | null = null;
  let connCb: ((ev: "open" | "close") => void) | null = null;
  let ids = 0;
  const ws: WsLike = {
    onAccountChange: (pk, cb) => (subs.set(pk.toBase58(), cb as never), ++ids),
    onSlotChange: (cb) => ((slotCb = cb), 1),
    removeAccountChangeListener: (id) => void removed.push(id),
    onConnectionEvent: (cb) => void (connCb = cb),
  };
  const s = new MainnetAccountStream(ws, { now: () => t, silenceMs: 2_500, resyncMs: 10_000, readyMs: 2_000, slotLag: 2, distrustMs: 60_000 });
  s.start();
  return {
    s, removed, set: (x: number) => (t = x), slot: (n: number) => slotCb!({ slot: n }), conn: (e: "open" | "close") => connCb!(e),
    notify: (pk: string, n: number, slot: number) => subs.get(pk)!(acct(n), { slot }),
  };
}
const k = Keypair.generate().publicKey;
const k2 = Keypair.generate().publicKey;

/** subscribe at t=0, seed at t=2100 from a read issued at t=2050. Leaves t=2100 and the slot stream at 1010. */
function seeded(m: ReturnType<typeof mk>, keys = [k], vals = [1], rpcSlot = 1005) {
  m.slot(1000);
  m.s.observe(keys, res(vals, 990), 0);
  m.set(2_100); m.slot(1010);
  m.s.observe(keys, res(vals, rpcSlot), 2_050);
}

describe("MainnetAccountStream", () => {
  it("subscribes on the first read, seeds only from a read issued >= readyMs after, then serves", () => {
    const m = mk();
    m.slot(1000);
    assert.equal(m.s.serve([k]), null);
    m.s.observe([k], res([1], 990), 0);
    m.set(1_000); m.slot(1002);
    m.s.observe([k], res([1], 1000), 900); // issued too early: not seeded
    assert.equal(m.s.serve([k]), null);
    m.set(2_100); m.slot(1010);
    m.s.observe([k], res([1], 1005), 1_900); // issued 1.9 s after subscribing: still too early
    assert.equal(m.s.serve([k]), null);
    m.s.observe([k], res([1], 1006), 2_050); // issued >= 2 s: seeds
    const hit = m.s.serve([k])!;
    assert.equal(hit.value[0]!.data[0], 1);
    assert.equal(hit.context.slot, 1006); // min(lastSlot 1010 - 2, newest real RPC slot 1006): never ahead of the RPC endpoint
  });
  it("applies notifications in slot order and never claims a slot ahead of the RPC endpoint", () => {
    const m = mk(); seeded(m);
    m.notify(k.toBase58(), 2, 1009);
    assert.equal(m.s.serve([k])!.value[0]!.data[0], 2);
    m.notify(k.toBase58(), 9, 1005); // older: ignored
    assert.equal(m.s.serve([k])!.value[0]!.data[0], 2);
    m.slot(1100);
    assert.equal(m.s.serve([k])!.context.slot, 1005);
    assert.equal(m.s.serve([k], 1006), null); // watermark ahead of the claim: bypass to RPC
  });
  it("falls back when the slot stream is silent, at resync, and for unseeded keys; resync re-verifies", () => {
    const m = mk(); seeded(m);
    assert.ok(m.s.serve([k]));
    assert.equal(m.s.serve([k, k2]), null);
    m.set(2_100 + 2_501);
    assert.equal(m.s.serve([k]), null);
    m.slot(1100);
    assert.ok(m.s.serve([k]));
    m.set(2_100 + 10_001); m.slot(1200);
    assert.equal(m.s.serve([k]), null); // 10 s resync due
    m.s.observe([k], res([1], 1199), 12_100);
    assert.ok(m.s.serve([k]));
  });
  it("a websocket close/open invalidates everything: keys must re-seed from a read issued after the re-subscription", () => {
    const m = mk(); seeded(m);
    assert.ok(m.s.serve([k]));
    m.conn("close");
    assert.equal(m.s.serve([k]), null);
    m.set(3_000); m.conn("open"); m.slot(1100);
    assert.equal(m.s.serve([k]), null); // entry dropped
    m.s.observe([k], res([1], 1090), 3_100); // issued < 2 s after the reopen: not a seed
    assert.equal(m.s.serve([k]), null);
    m.set(5_200); m.slot(1120);
    m.s.observe([k], res([1], 1119), 5_050); // issued >= 2 s after the reopen: seeds
    assert.ok(m.s.serve([k]));
    assert.equal(m.s.stats().reconnects, 2);
  });
  it("a missed notification (resync read differs after many silent slots) distrusts the stream for a minute", () => {
    const m = mk(); seeded(m);
    m.set(12_200); m.slot(1200);
    m.s.observe([k], res([7], 1199), 12_150); // value changed, silent since slot 1005
    assert.equal(m.s.stats().missedNotifications, 1);
    assert.equal(m.s.serve([k]), null);
    m.set(12_200 + 59_000); m.slot(1500);
    assert.equal(m.s.serve([k]), null);
    assert.equal(m.s.stats().fallbackDistrust >= 2, true);
  });
  it("a changed value that is only a slot or two ahead of the last notification is not a missed notification", () => {
    const m = mk(); seeded(m);
    m.notify(k.toBase58(), 2, 1100);
    m.set(12_200); m.slot(1103);
    m.s.observe([k], res([3], 1102), 12_150); // changed at 1101-1102, notification still in flight
    assert.equal(m.s.stats().missedNotifications, 0);
    assert.equal(m.s.serve([k])!.value[0]!.data[0], 3);
  });
  it("a multi-account read waits until the newest change has settled (no torn vault pair)", () => {
    const m = mk(); seeded(m, [k, k2], [1, 1]);
    assert.ok(m.s.serve([k, k2]));
    m.notify(k.toBase58(), 5, 1010); // one vault of a swap notified, the sibling has not yet
    m.slot(1011);
    assert.equal(m.s.serve([k, k2]), null);
    assert.ok(m.s.serve([k])); // a single account is atomic
    m.notify(k2.toBase58(), 6, 1010);
    m.slot(1014);
    const hit = m.s.serve([k, k2])!;
    assert.deepEqual(hit.value.map((v) => v!.data[0]), [5, 6]);
    assert.ok(m.s.stats().fallbackSettling >= 1);
  });
  it("unsubscribes and drops keys that are no longer read", () => {
    const m = mk(); seeded(m);
    m.set(2_100 + 61_000); m.slot(2000);
    m.s.observe([k2], res([1], 1999), 63_000); // another key's read triggers the prune pass
    assert.equal(m.s.stats().pruned, 1);
    assert.deepEqual(m.removed, [1]);
    assert.equal(m.s.serve([k]), null);
  });
});

/* eslint-disable @typescript-eslint/no-explicit-any */
describe("installMainnetStream", () => {
  it("does nothing unless KEEPER_MAINNET_WS=on", () => {
    const conn = { getMultipleAccountsInfoAndContext: async () => res([1], 1), getAccountInfoAndContext: async () => ({ context: { slot: 1 }, value: acct(1) }) };
    const before = conn.getMultipleAccountsInfoAndContext;
    assert.equal(installMainnetStream(conn as never, { onAccountChange: () => 1, onSlotChange: () => 1 }, {}), null);
    assert.equal(conn.getMultipleAccountsInfoAndContext, before);
  });
  it("wrapped reads hit RPC until seeded, then the stream; other commitments always go to RPC", async () => {
    let rpc = 0;
    let t = 0;
    const conn: any = {
      rpcEndpoint: "x",
      getMultipleAccountsInfoAndContext: async (keys: unknown[]) => (rpc++, { context: { slot: 1010 }, value: keys.map(() => acct(1)) }),
      getAccountInfoAndContext: async () => (rpc++, { context: { slot: 1010 }, value: acct(1) }),
    };
    let slotCb: ((u: { slot: number }) => void) | null = null;
    const s = installMainnetStream(conn, { onAccountChange: () => 1, onSlotChange: (cb) => ((slotCb = cb), 1) }, { KEEPER_MAINNET_WS: "on" }, { now: () => t })!;
    slotCb!({ slot: 1012 });
    await conn.getMultipleAccountsInfoAndContext([k], { commitment: "confirmed" }); // subscribes
    t = 2_100; slotCb!({ slot: 1014 });
    await conn.getMultipleAccountsInfoAndContext([k], { commitment: "confirmed" }); // seeds (issued at t=2100 >= 2000)
    const before = rpc;
    const r = await conn.getMultipleAccountsInfoAndContext([k], { commitment: "confirmed" });
    assert.equal(rpc, before);
    assert.equal(r.context.slot, 1010);
    await conn.getMultipleAccountsInfoAndContext([k], { commitment: "finalized" });
    assert.equal(rpc, before + 1);
    const one = await conn.getAccountInfoAndContext(k, { commitment: "confirmed" });
    assert.equal(rpc, before + 1);
    assert.equal(one.value!.data[0], 1);
    assert.ok(s.stats().servedReads >= 2);
  });
});
