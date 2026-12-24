/**
 * The keeper's price loop end to end: the real LeanKeeper.buildPriceLoop (keeper.ts wiring, the vendored QuoteKeeper, pythCheckedSource,
 * Hermes/Coinbase/Kraken readers, the pusher). Only global fetch and the Connection are stubs: no network, no chain.
 * Pins WHEN the liveness hold cranks: only while the verdict of the last ANSWERED read is "accepted" (a failed read never changes it; a
 * rejection latches until an accepted read; after a restart no hold until one read was accepted). Never toward a price the exchanges rejected.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { LeanKeeper } from "./keeper.ts";
import { AdapterOff, MktOff, MAGIC, FEED_TYPE, ADAPTER_CFG_SIZE } from "./vendor/percolator-cli/lean/constants.js";
import { deriveOracleAuth } from "./vendor/percolator-cli/lean/instructions.js";
import { parseMarket } from "./vendor/percolator-cli/lean/index.js";
import { adapterCrankStep, derivePythPriceFeedAccount, PYTH_RECEIVER_PROGRAM_ID } from "./vendor/percolator-cli/lean/pyth.js";
import { mockPythBytes } from "./mock-feed.ts";
const realFetch = globalThis.fetch;
const FIX = JSON.parse(readFileSync(new URL("./__fixtures__/local-opened.json", import.meta.url), "utf8"));
const BTC = "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43", K = () => Keypair.generate().publicKey;
const P0 = 100_000_000_000n, bp = (n: number) => P0 + P0 * BigInt(n) / 10_000n;
const pnau = (priceE6: bigint) => { const m = Buffer.alloc(85); Buffer.from(BTC, "hex").copy(m, 1); m.writeBigInt64BE(priceE6 * 100n, 33); m.writeBigUInt64BE(1_000n, 41); m.writeInt32BE(-8, 49);
  const s = BigInt(Math.floor(Date.now() / 1000)); m.writeBigInt64BE(s, 53); m.writeBigInt64BE(s - 1n, 61);
  const vaa = Buffer.alloc(100); vaa[0] = 1; const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
  return Buffer.concat([Buffer.from("PNAU"), Buffer.from([1, 0, 0, 0]), u16(vaa.length), vaa, Buffer.from([1]), u16(85), m, Buffer.from([0])]).toString("base64"); };
type H = "ok" | "rej" | "500" | "429" | "net" | "malformed200" | "notAccumulator200";
let H: H = "ok";
(globalThis as any).fetch = async (u: any) => { const url = String(u);
  const js = (o: any, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  if (/coinbase/.test(url)) return js({ bid: "99999", ask: "100001", time: new Date().toISOString() });
  if (/kraken/.test(url)) return js({ error: [], result: { XXBTZUSD: { b: ["99999"], a: ["100001"] } } });
  if (H === "net") throw new Error("ECONNRESET"); if (H === "500") return js({}, 500); if (H === "429") return js({}, 429); if (H === "malformed200") return js({ hello: 1 });
  if (H === "notAccumulator200") return js({ binary: { data: [Buffer.from("not a pnau blob").toString("base64")] } });
  return js({ binary: { data: [pnau(H === "ok" ? P0 : bp(90))] } }); };
async function build() {
  const payer = Keypair.generate(), ap = K(), ac = K(), pc = K(), mk = K(), shard = 0, feed = derivePythPriceFeedAccount(shard, Buffer.from(BTC, "hex")), [auth, bump] = deriveOracleAuth(ap, ac);
  const cfgB = Buffer.alloc(ADAPTER_CFG_SIZE); const mg: any = (MAGIC as any).ADAPTER; if (Buffer.isBuffer(mg)) mg.copy(cfgB); else if (typeof mg === "bigint") cfgB.writeBigUInt64LE(mg); else if (typeof mg === "string") cfgB.write(mg, "latin1"); else cfgB.writeUInt32LE(mg);
  const O: any = AdapterOff; cfgB[O.pdaBump] = bump; cfgB[O.feedType] = FEED_TYPE.PYTH_V2; cfgB[O.flags] = 2; pc.toBuffer().copy(cfgB, O.percProg); mk.toBuffer().copy(cfgB, O.market); feed.toBuffer().copy(cfgB, O.feedAccount);
  PYTH_RECEIVER_PROGRAM_ID.toBuffer().copy(cfgB, O.feedOwner); Buffer.from(BTC, "hex").copy(cfgB, O.feedId); cfgB.writeBigUInt64LE(60n, O.maxFeedAge); cfgB.writeBigUInt64LE(100n, O.maxConfBps);
  const mb = Buffer.from((FIX.accounts as any[]).find((r) => r.address === FIX.markets.BTC.market)!.b64, "base64"); let slot = 1_000_000; let feedP = P0; const sent: string[] = [];
  auth.toBuffer().copy(mb, MktOff.oracleAuth); mb.writeBigUInt64LE(P0, MktOff.markPrice); mb.writeBigUInt64LE(BigInt(slot - 1), MktOff.lastOracleSlot); mb.writeBigUInt64LE(300n, MktOff.maxStaleness); mb.writeBigUInt64LE(5n, MktOff.maxMoveBps); mb[MktOff.status] = 0; mb.writeBigUInt64LE(1n, MktOff.oiLong); mb.writeBigUInt64LE(1n, MktOff.oiShort);
  const fa = () => ({ data: mockPythBytes({ authority: payer.publicKey, feedId: BTC, priceE6: feedP, confE6: 1000n, publishTime: BigInt(Math.floor(Date.now() / 1000) - 2), postedSlot: BigInt(slot - 5) }), owner: PYTH_RECEIVER_PROGRAM_ID, lamports: 1, executable: false });
  const acc = (k: PublicKey) => k.equals(ac) ? { data: cfgB, owner: ap, lamports: 1, executable: false } : k.equals(mk) ? { data: mb, owner: pc, lamports: 1, executable: false } : k.equals(feed) ? fa() : null;
  const conn: any = { getAccountInfo: async (k: PublicKey) => acc(k), getAccountInfoAndContext: async (k: PublicKey) => ({ context: { slot }, value: acc(k) }), getMultipleAccountsInfo: async (ks: PublicKey[]) => ks.map(acc),
    getMinimumBalanceForRentExemption: async () => 1_000_000, getLatestBlockhashAndContext: async () => ({ context: { slot }, value: { blockhash: "11111111111111111111111111111111" } }), simulateTransaction: async () => ({ context: { slot }, value: { err: null, logs: [] } }),
    sendRawTransaction: async (raw: Buffer) => { const tx = Transaction.from(raw); sent.push(`${tx.instructions.filter((i) => i.programId.equals(ap)).length} crank / ${tx.instructions.length} ix / ${tx.signatures.length} sig`);
      const m = parseMarket(mb), st = adapterCrankStep({ mark: m.markPrice, feedPrice: feedP, maxMoveBps: m.maxMoveBps, landingSlot: BigInt(slot + 1), lastOracleSlot: m.lastOracleSlot, isEmpty: false }); mb.writeBigUInt64LE(st.price, MktOff.markPrice); mb.writeBigUInt64LE(BigInt(++slot), MktOff.lastOracleSlot); return "sig" + sent.length; },
    getSignatureStatuses: async () => ({ value: [{ err: null, confirmationStatus: "confirmed", slot }] }) };
  const logs: string[] = [];
  const market = { symbol: "BTC", market: mk, adapterCfg: ac, feedAccount: feed, feedId: BTC, shardId: shard };
  const lk = new LeanKeeper({ cfg: { name: "x", cluster: "local", role: "price", priceSource: "pyth", percolator: pc, oracleAdapter: ap, markets: [market], relay: null, rc: null, pricePollMs: 20, pollMs: 1000, takeoverPortfolios: [] } as any, conn, payer, live: true, env: {}, log: (l: string) => logs.push(l) } as any);
  const qk = await lk.buildPriceLoop(market as any);
  const mark = () => ((Number(parseMarket(mb).markPrice) / Number(P0) - 1) * 1e4).toFixed(1);
  return { step: async (h: H, slots = 150) => { H = h; slot += slots; await new Promise((r) => setTimeout(r, 60)); const n = sent.length, r = await qk.tick(); return `${h.padEnd(18)} -> ${r.kind}:${r.reason}, sent ${sent.length - n}${sent.length > n ? ` [${sent.at(-1)}]` : ""}, mark ${mark()} bps`; }, setFeed: (p: bigint) => { feedP = p; }, logs };
}

const sentCount = (r: string) => Number(/sent (\d+)/.exec(r)![1]);
const markBps = (r: string) => Number(/mark (-?[\d.]+) bps/.exec(r)![1]);

async function scenario(feed: bigint, seq: H[]) {
  const e = await build(); await e.step("ok", 0); e.setFeed(feed);
  const out: string[] = []; for (const h of seq) out.push(await e.step(h)); return { out, logs: e.logs };
}
test.after(() => { (globalThis as any).fetch = realFetch; });

test("loop: Hermes unreachable, on-chain feed honest: the hold cranks (liveness kept)", async () => {
  const { out } = await scenario(P0, ["net", "net"]);
  assert.ok(out.every((r) => sentCount(r) === 1), out.join("\n"));
});

test("loop: every Hermes price rejected by the exchanges (feed carries the rejected price): 0 cranks, mark unchanged", async () => {
  const { out, logs } = await scenario(bp(90), ["rej", "rej", "rej"]);
  assert.ok(out.every((r) => sentCount(r) === 0 && markBps(r) === 0), out.join("\n"));
  assert.ok(logs.some((l) => /REFUSING/.test(l)), "the refusal is logged");
});

for (const fail of ["net", "500", "429", "malformed200", "notAccumulator200"] as const) {
  test(`loop: a rejected price, then Hermes failure (${fail}), then rejected again: still 0 cranks, mark unchanged`, async () => {
    const { out } = await scenario(bp(90), ["rej", fail, "rej", fail, fail]);
    assert.ok(out.every((r) => sentCount(r) === 0 && markBps(r) === 0), out.join("\n"));
  });
}

test("loop: a rejected price, then Hermes down for good: still no crank (the rejection is only cleared by a good read)", async () => {
  const { out } = await scenario(bp(90), ["rej", "net", "net", "net", "net"]);
  assert.ok(out.every((r) => sentCount(r) === 0 && markBps(r) === 0), out.join("\n"));
});

test("loop: after a restart (nothing answered yet) with Hermes down: no hold, no crank; after one accepted read the hold works again", async () => {
  const e = await build();   // no "ok" step first: this keeper has never had an answered read
  const r1 = await e.step("net"), r2 = await e.step("net");
  assert.ok(sentCount(r1) === 0 && sentCount(r2) === 0, `${r1}\n${r2}`);
  const r3 = await e.step("ok", 0), r4 = await e.step("net");
  assert.equal(sentCount(r4), 1, `${r3}\n${r4}`);
});

test("loop: rejected, then a good read, then Hermes down: the hold cranks again (the good read cleared the rejection)", async () => {
  const e = await build(); await e.step("ok", 0);
  e.setFeed(bp(90)); const r1 = await e.step("rej"); assert.equal(sentCount(r1), 0, r1);
  e.setFeed(P0); const r2 = await e.step("ok", 0);
  const r3 = await e.step("net"); assert.equal(sentCount(r3), 1, `${r2}\n${r3}`);
});

test("loop: Hermes failure first, then a rejection: no crank after the rejection", async () => {
  const e = await build(); await e.step("ok", 0); e.setFeed(bp(90));
  const r1 = await e.step("net"); const r2 = await e.step("rej"); const r3 = await e.step("net");
  assert.equal(sentCount(r2), 0, `${r1}\n${r2}`); assert.equal(sentCount(r3), 0, r3);
});
