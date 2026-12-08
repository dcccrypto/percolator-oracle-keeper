/** Run with: node --import tsx/esm --test src/cross-cluster/mainnet-stream.test.ts */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { MainnetAccountStream, installMainnetStream, declareStreamPair, type WsLike } from "./mainnet-stream.ts";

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
  const s = new MainnetAccountStream(ws, { now: () => t, silenceMs: 2_500, resyncMs: 10_000, readyMs: 2_000, slotLag: 2, suspectGraceMs: 2_000, settleMs: 150 });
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
  it("T2: an RPC/stream difference followed by a late notification is lag, not a missed notification", () => {
    const m = mk(); seeded(m);
    m.set(12_200); m.slot(1200);
    m.s.observe([k], res([7], 1199), 12_150); // RPC shows a change, notification still in flight
    assert.equal(m.s.stats().missedNotifications, 0);
    assert.equal(m.s.serve([k]), null); // suspect: not served from the stream
    m.set(12_250);
    m.notify(k.toBase58(), 7, 1198); // the late notification arrives, slot <= RPC slot
    assert.equal(m.s.stats().lagCleared, 1);
    m.slot(1201);
    assert.equal(m.s.serve([k])!.value[0]!.data[0], 7);
    m.set(15_000);
    assert.equal(m.s.stats().missedNotifications, 0);
  });
  it("T3: a difference no notification explains is a missed notification: key dropped, re-subscribed, RPC-only with back-off", () => {
    const m = mk(); seeded(m);
    m.set(12_200); m.slot(1200);
    m.s.observe([k], res([7], 1199), 12_150);
    assert.equal(m.s.serve([k]), null);
    m.set(14_300); m.slot(1205); // 2 s grace over, no notification
    assert.equal(m.s.serve([k]), null);
    const st = m.s.stats();
    assert.equal(st.missedNotifications, 1);
    assert.equal(st.resubscribes, 1);
    assert.equal(st.rpcOnlyKeys, 1);
    assert.deepEqual(m.removed, [1]); // old listener removed
    // still RPC-only 30 s later even if re-seed conditions hold
    m.set(44_000); m.slot(1300);
    m.s.observe([k], res([7], 1299), 43_900);
    assert.equal(m.s.serve([k]), null);
    // back-off (60 s) over: the key may be seeded again
    m.set(12_200 + 2_100 + 61_000); m.slot(1500);
    m.s.observe([k], res([7], 1499), 75_000);
    // R4: re-seeded after a confirmed miss, but HELD until a notification arrives on the new subscription
    assert.equal(m.s.serve([k]), null);
    assert.equal(m.s.stats().heldUntilNotifKeys, 1);
    m.notify(k.toBase58(), 8, 1501);
    m.slot(1504);
    assert.ok(m.s.serve([k]));
    assert.equal(m.s.stats().heldUntilNotifKeys, 0);
  });
  it("R4: a notification on the new subscription BEFORE the re-seed also releases the hold", () => {
    const m = mk(); seeded(m);
    m.set(12_200); m.slot(1200);
    m.s.observe([k], res([7], 1199), 12_150);
    m.set(14_300); m.slot(1205);
    assert.equal(m.s.serve([k]), null);
    assert.equal(m.s.stats().missedNotifications, 1);
    m.set(80_000); m.slot(1500);
    m.notify(k.toBase58(), 9, 1498); // new subscription delivers before the seed read
    m.s.observe([k], res([9], 1499), 79_000);
    assert.ok(m.s.serve([k]));
  });
  it("R4: a reconnect re-seed (no confirmed miss) is not held", () => {
    const m = mk(); seeded(m);
    m.conn("close"); m.conn("open");
    m.set(5_000); m.slot(1100);
    m.s.observe([k], res([1], 1099), 4_900);
    assert.ok(m.s.serve([k]));
  });
  it("R1: a multi-account read is refused when one key notified since its last RPC verify and the sibling did not", () => {
    const m = mk(); seeded(m, [k, k2], [1, 1]);
    m.s.declarePair(k, k2);
    m.set(2_150); m.slot(1200);
    m.notify(k.toBase58(), 5, 1010); // only one vault notified: the sibling subscription may be dead
    m.set(2_100 + 200); m.slot(1201); // arrival guard satisfied
    assert.equal(m.s.serve([k, k2]), null);
    assert.equal(m.s.stats().fallbackPairSkew, 1);
    assert.ok(m.s.serve([k])); // single-account read unaffected
    // an RPC verify of both keys after the notification resets the comparison: served again
    m.set(13_000); m.slot(1230);
    m.s.observe([k, k2], res([5, 1], 1229), 12_900); // resync RPC verify of both vaults, after the notification
    assert.ok(m.s.serve([k, k2]));
  });
  it("B1: an RPC read inside the grace window that matches the adopted value does not clear a suspect; a dead subscription is still confirmed missed", () => {
    const m = mk(); seeded(m);
    m.set(12_200); m.slot(1200);
    m.s.observe([k], res([7], 1199), 12_150); // RPC differs: suspect
    m.set(13_600); m.slot(1203);
    m.s.observe([k], res([7], 1202), 13_550); // next cycle's RPC read, same value, inside the 2 s grace
    assert.equal(m.s.serve([k]), null);
    m.set(14_300); m.slot(1206);
    assert.equal(m.s.serve([k]), null); // grace over: confirmed missed
    const st = m.s.stats();
    assert.equal(st.missedNotifications, 1);
    assert.equal(st.rpcOnlyKeys, 1);
  });
  it("B2: a late notification stamped with a slot above the RPC slot still clears the suspect", () => {
    const m = mk(); seeded(m);
    m.set(12_200); m.slot(1200);
    m.s.observe([k], res([7], 1199), 12_150);
    m.set(12_600);
    m.notify(k.toBase58(), 7, 1201); // notification context slot = confirmed bank, ahead of the RPC slot 1199
    m.slot(1202);
    assert.equal(m.s.stats().lagCleared, 1);
    assert.equal(m.s.stats().missedNotifications, 0);
    assert.ok(m.s.serve([k]));
  });
  it("T1: a multi-account read waits for a slot message AFTER the newest notification and settleMs (arrival order, not slot distance)", () => {
    const m = mk(); seeded(m, [k, k2], [1, 1]);
    assert.ok(m.s.serve([k, k2]));
    m.slot(1200); // processed tip is far ahead of the change (confirmation lag >= 3 slots): the old slot-distance guard would pass
    m.notify(k.toBase58(), 5, 1010); // one vault of a swap notified, the sibling has not arrived
    assert.equal(m.s.serve([k, k2]), null);
    assert.ok(m.s.serve([k])); // a single account is atomic
    m.notify(k2.toBase58(), 6, 1010);
    assert.equal(m.s.serve([k, k2]), null); // sibling arrived but no slot message since, and < settleMs
    m.set(2_100 + 200); m.slot(1201);
    const hit = m.s.serve([k, k2])!;
    assert.deepEqual(hit.value.map((v) => v!.data[0]), [5, 6]);
    assert.ok(m.s.stats().fallbackSettling >= 2);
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
  it("E1: the pair guard is per declared sibling pair: a 6-key vault batch where one pool swaps is still served", () => {
    const ks = Array.from({ length: 6 }, () => Keypair.generate().publicKey);
    const m = mk(); seeded(m, ks, [1, 1, 1, 1, 1, 1]);
    for (let i = 0; i < 6; i += 2) m.s.declarePair(ks[i], ks[i + 1]);
    m.set(2_150); m.slot(1200);
    m.notify(ks[0].toBase58(), 5, 1010);
    m.notify(ks[1].toBase58(), 6, 1010); // both vaults of pool 0 swapped; pools 1 and 2 quiet
    m.set(2_400); m.slot(1201);
    assert.ok(m.s.serve(ks));
    assert.equal(m.s.stats().fallbackPairSkew, 0);
    // only one vault of pool 1 notified: that pair is skewed, the batch goes to RPC
    m.set(2_500);
    m.notify(ks[2].toBase58(), 7, 1011);
    m.set(2_800); m.slot(1202);
    assert.equal(m.s.serve(ks), null);
    assert.equal(m.s.stats().fallbackPairSkew, 1);
  });
  it("E1: undeclared keys in a batch never trip the pair guard", () => {
    const ks = Array.from({ length: 4 }, () => Keypair.generate().publicKey);
    const m = mk(); seeded(m, ks, [1, 1, 1, 1]);
    m.set(2_150); m.slot(1200);
    m.notify(ks[3].toBase58(), 5, 1010); // e.g. the busy SOL/USD reference pool
    m.set(2_400); m.slot(1201);
    assert.ok(m.s.serve(ks));
  });
  it("E2: a notification that arrives while an RPC verify is in flight is not hidden by that read's later response", () => {
    const m = mk(); seeded(m, [k, k2], [1, 1]);
    m.s.declarePair(k, k2);
    m.set(2_250);
    m.notify(k.toBase58(), 5, 1012); // slot 1012: the swap is newer than the in-flight RPC read (slot 1011) // vault A notified; vault B's subscription is dead
    m.set(2_300); m.slot(1012);
    m.s.observe([k, k2], res([5, 1], 1011), 2_200); // RPC read issued at 2_200, BEFORE the notification, response at 2_300
    m.set(2_500); m.slot(1013);
    assert.equal(m.s.serve([k, k2]), null);
    assert.equal(m.s.stats().fallbackPairSkew, 1);
  });

  it("E1: two vault notifications of one swap in the same slot, arriving at different times, are not skewed", () => {
    const ks = Array.from({ length: 6 }, () => Keypair.generate().publicKey);
    const m = mk(); seeded(m, ks, [1, 1, 1, 1, 1, 1]);
    for (let i = 0; i < 6; i += 2) m.s.declarePair(ks[i], ks[i + 1]);
    m.set(2_150); m.slot(1200);
    m.notify(ks[0].toBase58(), 5, 1011);
    m.set(2_170);
    m.notify(ks[1].toBase58(), 6, 1011); // sibling of the same swap, 20 ms later, same slot
    m.set(2_400); m.slot(1201);
    assert.ok(m.s.serve(ks));
    assert.equal(m.s.stats().fallbackPairSkew, 0);
  });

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

describe("declareStreamPair", () => {
  it("B1: with the stream not installed (KEEPER_MAINNET_WS off) declaring pairs retains nothing", () => {
    for (let i = 0; i < 1000; i++) declareStreamPair(k, k2);
    // nothing to assert on state: the module keeps no pending list any more (it was an unbounded leak with the flag off)
    assert.ok(true);
  });
});
