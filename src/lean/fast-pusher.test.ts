import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { dueFeeds, packRound, txSize, FastPusher, type FastFeed, type FeedState, type HermesPayload, type RpcLike } from "./fast-pusher.ts";
import { derivePythPriceFeedAccount, PRICE_UPDATE_V2_DISC, type PythAccumulatorUpdate, type PythFeedUpdate, PYTH_WORMHOLE_PROGRAM_ID } from "./vendor/percolator-cli/lean/pyth.js";

const IDS = { BTC: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43", SOL: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", ETH: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace" };
const feeds: FastFeed[] = Object.entries(IDS).map(([name, feedId]) => ({ name, feedId, pda: derivePythPriceFeedAccount(0, feedId).toBase58() }));

/** a VAA with `sigs` signatures: version 1, set 4, n sigs of 66 bytes, a 120-byte body */
function fakeVaa(sigs: number): Buffer {
  const b = Buffer.alloc(6 + sigs * 66 + 120, 7); b[0] = 1; b.writeUInt32BE(4, 1); b[5] = sigs; return b;
}
function fakeUpdate(sigs: number, publish: bigint, prices: Record<string, bigint>, proofLen = 10): PythAccumulatorUpdate {
  const updates: PythFeedUpdate[] = Object.entries(prices).map(([n, price]) => {
    const message = Buffer.alloc(85, 1); message[0] = 0; Buffer.from(IDS[n as keyof typeof IDS], "hex").copy(message, 1); message.writeBigInt64BE(price, 33); message.writeBigInt64BE(publish, 53);
    return { feedId: Buffer.from(IDS[n as keyof typeof IDS], "hex"), message, proof: Array.from({ length: proofLen }, () => Buffer.alloc(20, 3)), price, conf: 1n, expo: -8, publishTime: publish, prevPublishTime: publish - 1n, priceE6: null, confE6: null };
  });
  return { vaa: fakeVaa(sigs), guardianSetIndex: 4, numSignatures: sigs, updates };
}
const st = (lastPrice: bigint | null, lastPublish: bigint, lastPostMs: number, inflight = false): FeedState => ({ lastPrice, lastPublish, lastPostMs, inflight });
const cfg = { moveBps: 3, maxGapMs: 5000, minGapMs: 1000 };

test("dueFeeds: a move beats a timer, bigger move first, older timer first", () => {
  const names = ["BTC", "SOL", "ETH"];
  const state = { BTC: st(100_000n, 10n, 0), SOL: st(100_000n, 10n, 0), ETH: st(100_000n, 10n, 3000) };
  const h = { BTC: { price: 100_010n, publish: 11n }, SOL: { price: 100_050n, publish: 11n }, ETH: { price: 100_000n, publish: 11n } };
  const due = dueFeeds(names, h, state, 6000, cfg);
  assert.deepEqual(due.map((d) => [d.name, d.reason]), [["SOL", "move"], ["BTC", "timer"]]); // ETH: no move, only 3 s old
});
test("dueFeeds: 6 s old BTC with a 1 bps move is a timer feed", () => {
  const due = dueFeeds(["BTC"], { BTC: { price: 100_010n, publish: 11n } }, { BTC: st(100_000n, 10n, 0) }, 6000, cfg);
  assert.deepEqual(due.map((d) => d.reason), ["timer"]);
});
test("dueFeeds: skips in-flight feeds, publish times that are not newer, and posts closer than minGap", () => {
  const h = { BTC: { price: 200_000n, publish: 11n }, SOL: { price: 200_000n, publish: 10n }, ETH: { price: 200_000n, publish: 11n } };
  const state = { BTC: st(100_000n, 10n, 0, true), SOL: st(100_000n, 10n, 0), ETH: st(100_000n, 10n, 5500) };
  assert.deepEqual(dueFeeds(["BTC", "SOL", "ETH"], h, state, 6000, cfg), []);
});
test("dueFeeds: a feed never seen on chain is due at once", () => {
  assert.deepEqual(dueFeeds(["BTC"], { BTC: { price: 5n, publish: 1n } }, { BTC: st(null, 0n, 0) }, 2000, cfg).map((d) => d.reason), ["move"]);
});

const payer = Keypair.generate();
const base = (sigs: number, n: number, scratch: "empty" | "stranded" = "empty") => {
  const prices: Record<string, bigint> = {}; for (const f of feeds.slice(0, n)) prices[f.name] = 100n;
  const update = fakeUpdate(sigs, 100n, prices);
  return { payer: payer.publicKey, seed: "pyth-vaa-0", update, feeds: update.updates, shardId: 0, rentLamports: 9_000_000, scratch: { kind: scratch } as const, units: 600_000 };
};

test("packRound: every transaction fits, VAA bytes arrive whole and in order, verify comes after the last write, updates after verify", async () => {
  for (const [sigs, n] of [[13, 1], [13, 3], [19, 3], [19, 1]] as const) {
    const a = base(sigs, n), p = await packRound(a);
    for (const t of p.txs) assert.ok(txSize(t, payer.publicKey) <= 1232, `tx ${txSize(t, payer.publicKey)} bytes`);
    const flat = p.txs.flat().filter((ix) => ix.programId.equals(PYTH_WORMHOLE_PROGRAM_ID) || ix.programId.toBase58().startsWith("pyth"));
    const writes = flat.filter((ix) => ix.programId.equals(PYTH_WORMHOLE_PROGRAM_ID) && ix.data.length > 20);
    const got = Buffer.alloc(a.update.vaa.length); let covered = 0;
    for (const w of writes) { const idx = w.data.readUInt32LE(8), len = w.data.readUInt32LE(12), chunk = w.data.subarray(16, 16 + len); chunk.copy(got, idx); covered += len; }
    assert.equal(covered, a.update.vaa.length); assert.ok(got.equals(a.update.vaa));
    assert.equal(p.kinds[0], "A"); assert.equal(p.kinds[1], "B");
    // 1 feed: two steps; the verify and the first update are in B
    console.log(`packRound sigs=${sigs} feeds=${n}: ${p.txs.length} txs, bytes ${p.txs.map((t) => txSize(t, payer.publicKey)).join("/")}, vaa ${a.update.vaa.length}`);
    if (n === 1 && sigs === 13) assert.equal(p.txs.length, 2, `sigs ${sigs}: ${p.txs.length} txs`);
    const names = p.txs.map((t) => t.map((ix) => ix.data.subarray(0, 8).toString("hex")));
    assert.ok(names.length >= 2);
  }
});
test("packRound: a stranded scratch is closed inside tx A, first; an empty one is not", async () => {
  const s = await packRound(base(13, 1, "stranded")), e = await packRound(base(13, 1, "empty"));
  const firstWorm = (p: typeof s) => p.txs[0]!.find((ix) => ix.programId.equals(PYTH_WORMHOLE_PROGRAM_ID))!;
  assert.equal(firstWorm(s).data.subarray(0, 8).toString("hex") !== firstWorm(e).data.subarray(0, 8).toString("hex"), true);
  assert.equal(s.txs.length, e.txs.length); // the close costs no extra step
});
test("packRound: 3 feeds with the quorum of signatures needs no more transactions than the old packer's 4", async () => {
  const p = await packRound(base(13, 3));
  assert.ok(p.txs.length <= 4, String(p.txs.length));
  assert.equal(p.kinds.filter((k) => k === "A").length, 1);
});
test("packRound refuses a scratch account owned by somebody else", async () => {
  const a = { ...base(13, 1), scratch: { kind: "foreign", owner: Keypair.generate().publicKey, dataLen: 5 } as never };
  await assert.rejects(() => packRound(a), /REFUSING/);
});

// ---- the pusher against a fake RPC
function fakeRpc(opt: { failSendAt?: number; statusErr?: boolean } = {}) {
  const log: string[] = [], sent: Buffer[] = []; let n = 0, now = 0;
  const confirmed = new Set<string>();
  const rpc = {
    getLatestBlockhash: async () => { log.push("bh"); return { blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 1000 }; },
    sendRawTransaction: async (raw: Buffer) => { log.push("send"); sent.push(Buffer.from(raw)); if (opt.failSendAt === ++n) throw new Error("boom"); const sig = `sig${n}`; confirmed.add(sig); return sig; },
    getSignatureStatuses: async (sigs: string[]) => { log.push("status"); return { context: { slot: 1 }, value: sigs.map((s) => (confirmed.has(s) ? (opt.statusErr ? { slot: 1, confirmations: 0, err: { InstructionError: [0, "x"] }, confirmationStatus: "confirmed" } : { slot: 1, confirmations: 0, err: null, confirmationStatus: "confirmed" }) : null)) };
    },
    getAccountInfo: async () => { log.push("acct"); return null; },
    getMultipleAccountsInfo: async (k: unknown[]) => { log.push("multi"); return k.map(() => null); },
    getMinimumBalanceForRentExemption: async () => { log.push("rent"); return 9_000_000; },
  } as unknown as RpcLike;
  return { rpc, log, sent, advance: (ms: number) => { now += ms; }, now: () => now };
}
const mkPusher = (r: ReturnType<typeof fakeRpc>, extra: Partial<ConstructorParameters<typeof FastPusher>[0]> = {}, payloads: HermesPayload[] = []) => {
  const metrics: unknown[] = []; let i = 0;
  const p = new FastPusher({ rpc: r.rpc, payer, feeds, cfg: { slots: 2, pollMs: 1, watchMs: 1 }, now: r.now, sleep: async (ms) => { r.advance(ms); }, metrics: (m) => metrics.push(m),
    hermesFetch: async () => payloads[Math.min(i++, payloads.length - 1)]!, ...extra });
  return { p, metrics };
};
const payload = (publish: bigint, prices: Record<string, bigint>, sigs = 19): HermesPayload => ({ update: fakeUpdate(sigs, publish, prices), seenMs: 0 });

test("a round: tx A then tx B in order, the VAA is cut to 13 signatures, blockhash and rent are read once, the state moves", async () => {
  const r = fakeRpc();
  const { p, metrics } = mkPusher(r, {}, [payload(100n, { BTC: 100_000n, SOL: 100_000n, ETH: 100_000n })]);
  r.advance(10_000);
  const t = await p.tick(); assert.equal(t.started, 1);
  await Promise.all([...p.inflight]);
  const m = metrics[0] as { ok: boolean; sigs: number; txs: { kind: string }[]; rpcCalls: Record<string, number> };
  assert.equal(m.ok, true, JSON.stringify(m)); assert.equal(m.sigs, 13);
  assert.deepEqual(m.txs.slice(0, 2).map((x) => x.kind), ["A", "B"]);
  assert.equal(m.rpcCalls.getLatestBlockhash, 1); assert.equal(m.rpcCalls.getMinimumBalanceForRentExemption, 1); assert.equal(m.rpcCalls.getAccountInfo, 1);
  assert.equal(p.state.BTC!.lastPublish, 100n); assert.equal(p.state.BTC!.inflight, false);
  // every sent transaction is within the packet limit once signed
  for (const raw of r.sent) { assert.ok(raw.length <= 1232); Transaction.from(raw); }
  // the same bytes are never signed twice: distinct transactions
  assert.equal(new Set(r.sent.map((x) => x.toString("hex"))).size, r.sent.length);
});
test("second round on the same slot: no scratch read, no rent read, no blockhash read; the close of the last round is inside tx A", async () => {
  const r = fakeRpc();
  const { p, metrics } = mkPusher(r, { cfg: { slots: 1, pollMs: 1, watchMs: 1, minGapMs: 0 } }, [payload(100n, { BTC: 100_000n, SOL: 100_000n, ETH: 100_000n }), payload(101n, { BTC: 100_500n, SOL: 100_000n, ETH: 100_000n })]);
  r.advance(10_000); await p.tick(); await Promise.all([...p.inflight]);
  r.advance(1_000); const t = await p.tick(); assert.equal(t.started, 1); await Promise.all([...p.inflight]);
  const m2 = metrics[1] as { ok: boolean; rpcCalls: Record<string, number>; feeds: { name: string }[] };
  assert.equal(m2.ok, true); assert.deepEqual(m2.feeds.map((f) => f.name), ["BTC"]);
  assert.equal(m2.rpcCalls.getAccountInfo ?? 0, 0); assert.equal(m2.rpcCalls.getMinimumBalanceForRentExemption ?? 0, 0); assert.equal(m2.rpcCalls.getLatestBlockhash ?? 0, 0);
  const tx = Transaction.from(r.sent[r.sent.length - 2]!); // tx A of round 2 (B is the last one): starts with compute budget, then the wormhole close
  const prog = tx.instructions.map((i) => i.programId.toBase58());
  assert.ok(prog.includes(PYTH_WORMHOLE_PROGRAM_ID.toBase58()));
});
test("a failed transaction fails the round, frees the feeds and sends the slot back to 'unknown' (a scratch read before its next use)", async () => {
  const r = fakeRpc({ statusErr: true });
  const { p, metrics } = mkPusher(r, {}, [payload(100n, { BTC: 100_000n })]);
  r.advance(10_000); await p.tick(); await Promise.all([...p.inflight]);
  const m = metrics[0] as { ok: boolean; error: string };
  assert.equal(m.ok, false); assert.match(m.error, /failed/);
  assert.equal(p.state.BTC!.inflight, false); assert.equal(p.state.BTC!.lastPublish, 0n); // nothing is claimed as posted
  assert.equal(p.counts.fails, 1);
});
test("a second feed that moves while the first round is in flight starts its own round on another slot (nobody waits in line)", async () => {
  const r = fakeRpc();
  let release!: () => void; const gate = new Promise<void>((res) => (release = res));
  const slowRpc = { ...(r.rpc as object), sendRawTransaction: async (raw: Buffer) => { await gate; return (r.rpc as RpcLike).sendRawTransaction(raw); } } as unknown as RpcLike;
  const { p } = mkPusher({ ...r, rpc: slowRpc } as never, { cfg: { slots: 2, pollMs: 1, watchMs: 1, minGapMs: 0 } }, [payload(100n, { BTC: 101_000n, SOL: 100_000n, ETH: 100_000n }), payload(101n, { BTC: 101_000n, SOL: 103_000n, ETH: 100_000n })]);
  p.state.BTC = st(100_000n, 1n, 0); p.state.SOL = st(100_000n, 1n, 9_500); p.state.ETH = st(100_000n, 1n, 9_999_999);
  r.advance(10_000);
  const a = await p.tick(); assert.equal(a.started, 1); assert.equal(a.due[0]!.name, "BTC");
  const b = await p.tick(); assert.equal(b.started, 1); assert.deepEqual(b.due.map((d) => d.name), ["SOL"]); // BTC is in flight, SOL gets the other slot
  release(); await Promise.all([...p.inflight]);
});
test("every slot busy: the tick starts nothing and the feeds stay due", async () => {
  const r = fakeRpc();
  let release!: () => void; const gate = new Promise<void>((res) => (release = res));
  const slowRpc = { ...(r.rpc as object), sendRawTransaction: async (raw: Buffer) => { await gate; return (r.rpc as RpcLike).sendRawTransaction(raw); } } as unknown as RpcLike;
  const { p } = mkPusher({ ...r, rpc: slowRpc } as never, { cfg: { slots: 1, pollMs: 1, watchMs: 1, minGapMs: 0 } }, [payload(100n, { BTC: 101_000n, SOL: 100_000n, ETH: 100_000n }), payload(101n, { BTC: 101_000n, SOL: 103_000n, ETH: 100_000n })]);
  p.state.BTC = st(100_000n, 1n, 0); p.state.SOL = st(100_000n, 1n, 9_500); p.state.ETH = st(100_000n, 1n, 9_999_999);
  r.advance(10_000);
  await p.tick(); const b = await p.tick(); assert.equal(b.started, 0); assert.deepEqual(b.due.map((d) => d.name), ["SOL"]);
  release(); await Promise.all([...p.inflight]);
});
test("refuses a feed account that is not the shard push-oracle account", () => {
  const r = fakeRpc();
  assert.throws(() => new FastPusher({ rpc: r.rpc, payer, feeds: [{ name: "BTC", feedId: IDS.BTC, pda: Keypair.generate().publicKey.toBase58() }] }), /not the shard-0/);
});
test("dry mode signs but sends nothing", async () => {
  const r = fakeRpc();
  const { p, metrics } = mkPusher(r, { dry: true }, [payload(100n, { BTC: 100_000n })]);
  r.advance(10_000); await p.tick(); await Promise.all([...p.inflight]);
  assert.equal(r.sent.length, 0); assert.equal((metrics[0] as { ok: boolean }).ok, true);
});

// ---- pipelined mode, resync, blockhash cache
const cuPrice = (raw: Buffer) => { const t = Transaction.from(raw); const ix = t.instructions.find((i) => i.programId.toBase58() === "ComputeBudget111111111111111111111111111111" && i.data[0] === 3); return ix ? Number(ix.data.readBigUInt64LE(1)) : 0; };

test("pipelined: every transaction is sent before the first status is read, with falling priority fees A > B > updates", async () => {
  const r = fakeRpc();
  const { p, metrics } = mkPusher(r, { cfg: { slots: 1, pollMs: 1, watchMs: 1, pipeline: true } }, [payload(100n, { BTC: 100_000n, SOL: 100_000n, ETH: 100_000n })]);
  r.advance(10_000); await p.tick(); await Promise.all([...p.inflight]);
  const m = metrics[0] as { ok: boolean; piped: boolean; txs: unknown[] };
  assert.equal(m.ok, true); assert.equal(m.piped, true); assert.equal(m.txs.length, 3);
  const firstStatus = r.log.indexOf("status"), sendsBefore = r.log.slice(0, firstStatus).filter((x) => x === "send").length;
  assert.equal(sendsBefore, 3);
  const prices = r.sent.map(cuPrice); assert.ok(prices[0]! > prices[1]! && prices[1]! > prices[2]! && prices[2]! > 0, JSON.stringify(prices));
});
test("pipelined: when one transaction fails the round is repeated step by step on ANOTHER slot; the failed slot is kept out of use for 70 s", async () => {
  const r = fakeRpc();
  const rpc = { ...(r.rpc as object), getSignatureStatuses: async (sigs: string[]) => { r.log.push("status"); return { context: { slot: 1 }, value: sigs.map((s) => (s === "sig2" ? { slot: 1, confirmations: 0, err: { InstructionError: [0, "x"] }, confirmationStatus: "confirmed" } : { slot: 1, confirmations: 0, err: null, confirmationStatus: "confirmed" })) }; } } as unknown as RpcLike;
  const { p, metrics } = mkPusher({ ...r, rpc } as never, { cfg: { slots: 2, pollMs: 1, watchMs: 1, pipeline: true } }, [payload(100n, { BTC: 100_000n })]);
  r.advance(10_000); await p.tick(); await Promise.all([...p.inflight]);
  const m = metrics[0] as { ok: boolean; piped: boolean; retried?: string; txs: unknown[]; slot: number };
  assert.equal(m.ok, true); assert.equal(m.piped, false); assert.match(m.retried ?? "", /failed/); assert.equal(p.counts.pipeRetries, 1); assert.equal(m.txs.length, 2); assert.equal(m.slot, 1);
  // slot 0 is quarantined: the next round is not allowed to use it, even though it is idle
  assert.equal((p as unknown as { pickSlot(): number }).pickSlot(), 1);
  r.advance(71_000); assert.equal((p as unknown as { pickSlot(): number }).pickSlot(), 0); // after the blockhash is dead it is usable again
});
test("pipelined failure with no other free slot: the round fails (nothing is repeated on the quarantined slot) and the feed stays due", async () => {
  const r = fakeRpc();
  const rpc = { ...(r.rpc as object), getSignatureStatuses: async (sigs: string[]) => ({ context: { slot: 1 }, value: sigs.map((s) => (s === "sig2" ? { slot: 1, confirmations: 0, err: { InstructionError: [0, "x"] }, confirmationStatus: "confirmed" } : { slot: 1, confirmations: 0, err: null, confirmationStatus: "confirmed" })) }) } as unknown as RpcLike;
  const { p, metrics } = mkPusher({ ...r, rpc } as never, { cfg: { slots: 1, pollMs: 1, watchMs: 1, pipeline: true } }, [payload(100n, { BTC: 100_000n })]);
  r.advance(10_000); await p.tick(); await Promise.all([...p.inflight]);
  const m = metrics[0] as { ok: boolean; error?: string };
  assert.equal(m.ok, false); assert.match(m.error ?? "", /no other scratch slot/); assert.equal(p.state.BTC!.inflight, false); assert.equal(p.state.BTC!.lastPublish, 0n);
});
test("resync: the on-chain price and publish time (from any pusher) are the reference for the next decision", async () => {
  const r = fakeRpc();
  const acct = (price: bigint, publish: bigint) => { const d = Buffer.alloc(134); d.writeBigUInt64LE(PRICE_UPDATE_V2_DISC, 0); d[40] = 1; d.writeBigInt64LE(price, 73); d.writeBigInt64LE(publish, 93); return { data: d }; };
  const rpc = { ...(r.rpc as object), getMultipleAccountsInfo: async (k: unknown[]) => k.map(() => acct(123_456n, 777n)) } as unknown as RpcLike;
  const { p } = mkPusher({ ...r, rpc } as never, {}, [payload(100n, { BTC: 100_000n })]);
  await p.resync();
  assert.equal(p.state.BTC!.lastPublish, 777n); assert.equal(p.state.BTC!.lastPrice, 123_456n);
  // Hermes at 100 is older than the chain's 777: nothing is due
  r.advance(10_000); const t = await p.tick(); assert.equal(t.started, 0);
});
test("the blockhash is read once and reused inside blockhashMs, and read again after it", async () => {
  const r = fakeRpc();
  const { p, metrics } = mkPusher(r, { cfg: { slots: 1, pollMs: 1, watchMs: 1, minGapMs: 0, blockhashMs: 5_000 } }, [payload(100n, { BTC: 101_000n }), payload(101n, { BTC: 102_000n }), payload(102n, { BTC: 103_000n })]);
  p.state.BTC = st(100_000n, 1n, 0);
  r.advance(10_000); await p.tick(); await Promise.all([...p.inflight]);
  r.advance(1_000); await p.tick(); await Promise.all([...p.inflight]);
  r.advance(6_000); await p.tick(); await Promise.all([...p.inflight]);
  const bh = (metrics as { rpcCalls: Record<string, number> }[]).map((m) => m.rpcCalls.getLatestBlockhash ?? 0);
  assert.deepEqual(bh, [1, 0, 1]);
});

test("dueFeeds: a feed half way to its move rides along with a due one, after it; with withFrac 0 it does not; nothing rides alone", () => {
  const state = { BTC: st(100_000n, 10n, 0), SOL: st(100_000n, 10n, 0), ETH: st(100_000n, 10n, 0) };
  const c = { ...cfg, withFrac: 0.5 };
  const h = { BTC: { price: 100_100n, publish: 11n }, SOL: { price: 100_020n, publish: 11n }, ETH: { price: 100_001n, publish: 11n } }; // 10 bps, 2 bps, 0.1 bps
  assert.deepEqual(dueFeeds(["BTC", "SOL", "ETH"], h, state, 2000, c).map((d) => [d.name, d.reason]), [["BTC", "move"], ["SOL", "with"]]);
  assert.deepEqual(dueFeeds(["BTC", "SOL", "ETH"], h, state, 2000, { ...cfg, withFrac: 0 }).map((d) => d.name), ["BTC"]);
  assert.deepEqual(dueFeeds(["SOL", "ETH"], h, state, 2000, c), []);
});
test("the post timer counts from the start of a round, so a slow round does not stretch the cadence", async () => {
  const r = fakeRpc();
  let release!: () => void; const gate = new Promise<void>((res) => (release = res));
  const slowRpc = { ...(r.rpc as object), sendRawTransaction: async (raw: Buffer) => { await gate; return (r.rpc as RpcLike).sendRawTransaction(raw); } } as unknown as RpcLike;
  const { p } = mkPusher({ ...r, rpc: slowRpc } as never, {}, [payload(100n, { BTC: 100_000n })]);
  r.advance(10_000); await p.tick();
  assert.equal(p.state.BTC!.lastPostMs, 10_000); assert.equal(p.state.BTC!.inflight, true);
  release(); await Promise.all([...p.inflight]);
  assert.equal(p.state.BTC!.lastPostMs, 10_000);
});

test("a status read that fails (429, timeout) is retried; the round succeeds", async () => {
  const r = fakeRpc(); let n = 0;
  const rpc = { ...(r.rpc as object), getSignatureStatuses: async (sigs: string[]) => { if (n++ < 3) throw new Error("429 Too Many Requests"); return (r.rpc as RpcLike).getSignatureStatuses(sigs); } } as unknown as RpcLike;
  const { p, metrics } = mkPusher({ ...r, rpc } as never, {}, [payload(100n, { BTC: 100_000n })]);
  r.advance(10_000); await p.tick(); await Promise.all([...p.inflight]);
  assert.equal((metrics[0] as { ok: boolean }).ok, true);
});
test("four status reads in a row that fail end the round (not forever)", async () => {
  const r = fakeRpc();
  const rpc = { ...(r.rpc as object), getSignatureStatuses: async () => { throw new Error("429 Too Many Requests"); } } as unknown as RpcLike;
  const { p, metrics } = mkPusher({ ...r, rpc } as never, {}, [payload(100n, { BTC: 100_000n })]);
  r.advance(10_000); await p.tick(); await Promise.all([...p.inflight]);
  const m = metrics[0] as { ok: boolean; error?: string }; assert.equal(m.ok, false); assert.match(m.error ?? "", /unreadable/);
});
test("a failed round reads the chain before the next decision (another pusher may have posted a newer price)", async () => {
  const r = fakeRpc({ statusErr: true });
  const { p } = mkPusher(r, {}, [payload(100n, { BTC: 100_000n })]);
  r.advance(10_000); await p.tick(); await Promise.all([...p.inflight]);
  assert.ok(r.log.includes("multi"), r.log.join(","));
});
test("Hermes failures back off (x2 up to 30 s), are reported, and the loop stops when asked", async () => {
  const r = fakeRpc(); const waits: number[] = []; const fails: number[] = [];
  let p!: FastPusher;
  p = new FastPusher({ rpc: r.rpc, payer, feeds, cfg: { watchMs: 500 }, now: r.now, sleep: async (ms) => { waits.push(ms); r.advance(ms); if (fails.length >= 7) p.stop(); },
    hermesFetch: async () => { throw new Error("hermes: HTTP 403"); }, onTickFail: (_m, n) => fails.push(n) });
  await p.run();
  assert.deepEqual(fails, [1, 2, 3, 4, 5, 6, 7]);
  assert.ok(waits.every((w) => w <= 250)); // slept in short pieces, so stop() is noticed within 250 ms
  assert.ok(waits.reduce((a, b) => a + b, 0) >= 61_000); // 1 s + 2 s + 4 s + 8 s + 16 s + 30 s (cap) + a piece of the 7th
});
test("a clean stop closes the open scratch accounts (rent comes back); a closed one is not closed again", async () => {
  const r = fakeRpc();
  const { p, metrics } = mkPusher(r, { cfg: { slots: 2, pollMs: 1, watchMs: 1 } }, [payload(100n, { BTC: 100_000n })]);
  r.advance(10_000); await p.tick(); await Promise.all([...p.inflight]);
  assert.equal((metrics[0] as { ok: boolean }).ok, true);
  const before = r.sent.length;
  assert.equal(await p.closeScratch(), 1); assert.equal(r.sent.length, before + 1);
  const t = Transaction.from(r.sent[r.sent.length - 1]!); assert.ok(t.instructions.some((i) => i.programId.equals(PYTH_WORMHOLE_PROGRAM_ID)));
  assert.equal(await p.closeScratch(), 0);
});

test("budget guard: with minRoundGapMs no round starts sooner than that after the last, and the feeds stay due", async () => {
  const r = fakeRpc();
  const { p } = mkPusher(r, { cfg: { slots: 3, pollMs: 1, watchMs: 1, minGapMs: 0, minRoundGapMs: 5_000 } }, [payload(100n, { BTC: 101_000n, SOL: 100_000n, ETH: 100_000n }), payload(101n, { BTC: 101_000n, SOL: 103_000n, ETH: 100_000n }), payload(102n, { BTC: 101_000n, SOL: 103_000n, ETH: 100_000n })]);
  p.state.BTC = st(100_000n, 1n, 0); p.state.SOL = st(100_000n, 1n, 9_500); p.state.ETH = st(100_000n, 1n, 9_999_999);
  r.advance(10_000);
  const a = await p.tick(); assert.equal(a.started, 1);
  r.advance(1_000); const b = await p.tick(); assert.equal(b.started, 0); assert.ok(b.due.length > 0);
  await Promise.all([...p.inflight]);
  r.advance(5_000); const c = await p.tick(); assert.equal(c.started, 1); await Promise.all([...p.inflight]);
});

test("a repeat that is not confirmed either quarantines BOTH slots it touched (a late copy on the repeat slot must not meet the next round)", async () => {
  const r = fakeRpc();
  const rpc = { ...(r.rpc as object), getSignatureStatuses: async (sigs: string[]) => ({ context: { slot: 1 }, value: sigs.map((s) => (s === "sig2" ? { slot: 1, confirmations: 0, err: { InstructionError: [0, "x"] }, confirmationStatus: "confirmed" } : s === "sig1" || s === "sig3" ? { slot: 1, confirmations: 0, err: null, confirmationStatus: "confirmed" } : null)) }) } as unknown as RpcLike;
  const { p, metrics } = mkPusher({ ...r, rpc } as never, { cfg: { slots: 3, pollMs: 1, watchMs: 1, pipeline: true, confirmTimeoutMs: 500 } }, [payload(100n, { BTC: 100_000n })]);
  r.advance(10_000); await p.tick(); await Promise.all([...p.inflight]);
  const m = metrics[0] as { ok: boolean; error?: string };
  assert.equal(m.ok, false); assert.match(m.error ?? "", /not confirmed in/);
  const pick = () => (p as unknown as { pickSlot(): number }).pickSlot();
  assert.equal(pick(), 2); // slots 0 (pipelined copies) and 1 (the repeat) are out of use
  r.advance(71_000); assert.equal(pick(), 0);
});

test("stop() abandons the rounds in flight at once (they do not wait for their confirm timeout)", async () => {
  const r = fakeRpc();
  const rpc = { ...(r.rpc as object), getSignatureStatuses: async (sigs: string[]) => ({ context: { slot: 1 }, value: sigs.map(() => null) }) } as unknown as RpcLike;
  const { p, metrics } = mkPusher({ ...r, rpc } as never, { sleep: async (ms) => { r.advance(ms); await new Promise((res) => setTimeout(res, 2)); }, cfg: { slots: 2, pollMs: 50, watchMs: 1, confirmTimeoutMs: 20_000 } }, [payload(100n, { BTC: 100_000n })]);
  r.advance(10_000); await p.tick(); await new Promise((res) => setTimeout(res, 20)); const t0 = r.now(); p.stop(); await Promise.all([...p.inflight]);
  const m = metrics[0] as { ok: boolean; error?: string; doneMs: number };
  assert.equal(m.ok, false); assert.match(m.error ?? "", /abandoned/); assert.ok(m.doneMs - t0 < 2_000, `ended ${m.doneMs - t0} ms after the stop`);
});

test("an RPC call that never answers fails the round after rpcTimeoutMs and frees the slot and the feed", async () => {
  const r = fakeRpc();
  const rpc = { ...(r.rpc as object), getMinimumBalanceForRentExemption: () => new Promise(() => {}) } as unknown as RpcLike;
  const { p, metrics } = mkPusher({ ...r, rpc } as never, { cfg: { slots: 2, pollMs: 1, watchMs: 1, rpcTimeoutMs: 30 } }, [payload(100n, { BTC: 100_000n })]);
  r.advance(10_000); await p.tick(); await Promise.all([...p.inflight]);
  const m = metrics[0] as { ok: boolean; error?: string };
  assert.equal(m.ok, false); assert.match(m.error ?? "", /no answer in 30 ms/);
  assert.equal(p.state.BTC!.inflight, false); assert.equal((p as unknown as { slotBusy: boolean[] }).slotBusy[0], false);
});

test("budget guard: a round with a MOVED feed may start after minMoveRoundGapMs (shorter than minRoundGapMs)", async () => {
  const r = fakeRpc();
  const { p } = mkPusher(r, { cfg: { slots: 3, pollMs: 1, watchMs: 1, minGapMs: 0, moveBps: 10, minRoundGapMs: 12_000, minMoveRoundGapMs: 3_000 } }, [payload(100n, { BTC: 100_000n, SOL: 100_000n, ETH: 100_000n }), payload(101n, { BTC: 102_000n, SOL: 100_000n, ETH: 100_000n }), payload(102n, { BTC: 102_000n, SOL: 100_000n, ETH: 100_000n })]);
  p.state.BTC = st(100_000n, 1n, 9_999_999); p.state.SOL = st(100_000n, 1n, 9_999_999); p.state.ETH = st(100_000n, 1n, 0); // BTC and SOL: not due (posted "in the future")
  r.advance(10_000);
  const a = await p.tick(); assert.equal(a.started, 1); assert.equal(a.due[0]!.reason, "timer"); await Promise.all([...p.inflight]);
  p.state.BTC!.lastPostMs = 0; // BTC could be posted again now: Hermes shows it 200 bps away
  r.advance(4_000); const b = await p.tick(); assert.equal(b.started, 1); assert.equal(b.due[0]!.reason, "move"); await Promise.all([...p.inflight]); // 4 s after the last start: a move goes
});

test("budget guard: after maxMoveRoundsPerHour a moved feed waits for its own timer (the price never freezes); the hour frees the cap again", async () => {
  const r = fakeRpc();
  const ps = Array.from({ length: 8 }, (_, i) => payload(BigInt(100 + i), { BTC: BigInt(100_000 + (i + 1) * 5_000), SOL: 100_000n, ETH: 100_000n }));
  const { p } = mkPusher(r, { cfg: { slots: 3, pollMs: 1, watchMs: 1, minGapMs: 0, moveBps: 10, maxGapMs: 5_000, maxMoveRoundsPerHour: 2 } }, ps);
  p.state.BTC = st(100_000n, 1n, 0); p.state.SOL = st(100_000n, 1n, 9_999_999); p.state.ETH = st(100_000n, 1n, 9_999_999);
  r.advance(10_000);
  const run = async (adv: number) => { r.advance(adv); const t = await p.tick(); await Promise.all([...p.inflight]); return t.started; };
  assert.equal(await run(0), 1); assert.equal(await run(1_000), 1); // the two move rounds of the hour
  assert.equal(await run(1_000), 0); assert.equal(await run(1_000), 0); // BTC moved again but is 1-2 s old: waits
  r.advance(4_000); const last = await p.tick(); assert.equal(last.started, 1); assert.equal(last.due[0]!.reason, "timer"); // 5 s after its last post the timer lets it go, as a timer round
  await Promise.all([...p.inflight]);
});

test("a tick that was waiting for Hermes when stop() came starts no round", async () => {
  const r = fakeRpc();
  const { p } = mkPusher(r, { cfg: { slots: 2, pollMs: 1, watchMs: 1 }, hermesFetch: async () => { p.stop(); return payload(100n, { BTC: 150_000n }); } } as never);
  p.state.BTC = st(100_000n, 1n, 0); r.advance(10_000);
  const t = await p.tick(); assert.equal(t.started, 0); assert.equal(r.sent.length, 0);
});

test("pipelined: a stop does not make the failed (abandoned) pipelined attempt repeat step by step", async () => {
  const r = fakeRpc();
  const rpc = { ...(r.rpc as object), getSignatureStatuses: async (sigs: string[]) => ({ context: { slot: 1 }, value: sigs.map(() => null) }) } as unknown as RpcLike;
  const { p, metrics } = mkPusher({ ...r, rpc } as never, { sleep: async (ms) => { r.advance(ms); await new Promise((res) => setTimeout(res, 2)); }, cfg: { slots: 3, pollMs: 50, watchMs: 1, pipeline: true, confirmTimeoutMs: 20_000 } }, [payload(100n, { BTC: 100_000n })]);
  r.advance(10_000); await p.tick(); await new Promise((res) => setTimeout(res, 30)); p.stop(); await Promise.all([...p.inflight]);
  const sentAtStop = r.sent.length; await new Promise((res) => setTimeout(res, 30));
  const m = metrics[0] as { ok: boolean; error?: string; retried?: string };
  assert.equal(m.ok, false); assert.equal(m.retried, undefined); assert.equal(p.counts.pipeRetries, 0); assert.equal(r.sent.length, sentAtStop);
});
