import test from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import * as net from "node:net";
import { ComputeBudgetProgram, Connection, Keypair, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { groupInstructions, feedsNeedingUpdate, PythPusher, MAX_TX_BYTES } from "./pyth-pusher.ts";
import { derivePythPriceFeedAccount, fetchHermesLatest, PRICE_UPDATE_V2_DISC } from "./vendor/percolator-cli/lean/pyth.js";

const BTC = "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";

test("feedsNeedingUpdate: only feeds Hermes has newer data for", () => {
  const feeds = [{ name: "BTC", feedId: "a", pda: "x" }, { name: "SOL", feedId: "b", pda: "y" }, { name: "ETH", feedId: "c", pda: "z" }];
  const got = feedsNeedingUpdate(feeds, { BTC: 100n, SOL: 100n, ETH: 100n }, { BTC: 90n, SOL: 100n, ETH: null });
  assert.deepEqual(got.map((f) => f.name), ["BTC", "ETH"]);
});

test("groupInstructions keeps every transaction under the packet limit and preserves order", () => {
  const p = Keypair.generate().publicKey;
  const ixs = Array.from({ length: 40 }, (_, i) => SystemProgram.transfer({ fromPubkey: p, toPubkey: Keypair.generate().publicKey, lamports: i + 1 }));
  const groups = groupInstructions(ixs, p, 600_000);
  assert.ok(groups.length > 1);
  assert.deepEqual(groups.flat().map((x) => Number(x.data.readBigUInt64LE(4))), ixs.map((_, i) => i + 1));
  assert.ok(MAX_TX_BYTES < 1232);
});

test("groupInstructions cuts BEFORE a transaction passes 1232 bytes (instructions as big as the real verify-and-update ones) and every group really serializes", () => {
  const p = Keypair.generate(), prog = Keypair.generate().publicKey;
  const big = () => new TransactionInstruction({ programId: prog, keys: Array.from({ length: 7 }, () => ({ pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true })), data: Buffer.alloc(376, 1) });
  const ixs = [big(), big(), big(), big()];
  const groups = groupInstructions(ixs, p.publicKey, 315_000); // 3 of these together are ~1295 bytes: the old size check threw instead of cutting
  assert.ok(groups.length >= 2);
  for (const g of groups) {
    const t = new Transaction({ feePayer: p.publicKey, blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: 315_000 }), ...g);
    t.sign(p);
    assert.ok(t.serialize().length <= 1232);
  }
});

test("the pusher refuses a feed account that is not the shard push-oracle account", () => {
  const good = derivePythPriceFeedAccount(0, BTC).toBase58();
  assert.doesNotThrow(() => new PythPusher({ conn: {} as never, payer: Keypair.generate(), feeds: [{ name: "BTC", feedId: BTC, pda: good }] }));
  assert.throws(() => new PythPusher({ conn: {} as never, payer: Keypair.generate(), feeds: [{ name: "BTC", feedId: BTC, pda: Keypair.generate().publicKey.toBase58() }] }), /not the shard-0/);
});

// ---- one feed Hermes will not serve (403 Not entitled) must not stop the others
const SOLID = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", ETHID = "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace", WIFID = "4ca4beeca86f0d164160323817a4e42b10010a724c2217c6ee41b54cd4cc61fc";
function perFeedHarness(onBatch?: () => void) {
  const feeds = [["BTC", BTC], ["SOL", SOLID], ["WIF", WIFID], ["ETH", ETHID]].map(([name, feedId]) => ({ name: name!, feedId: feedId!, pda: derivePythPriceFeedAccount(0, feedId!).toBase58() }));
  const calls: string[][] = [];
  const hermesFetch = (async (ids: (string | Buffer)[]) => {
    const l = ids.map((i) => String(i)); calls.push(l);
    if (l.length > 1) onBatch?.();
    if (l.includes(WIFID)) throw new Error("hermes: HTTP 403");
    return { binary: Buffer.alloc(0), fetchedMs: 0, update: { vaa: Buffer.alloc(100, 1), guardianSetIndex: 0, numSignatures: 1,
      updates: l.map((id) => ({ feedId: Buffer.from(id, "hex"), message: Buffer.alloc(85), proof: [], price: 1n, conf: 1n, expo: 0, publishTime: 1_000n, prevPublishTime: 0n, priceE6: 1n, confE6: 1n })) } };
  }) as never;
  const sent: number[] = [];
  const conn = {
    getMultipleAccountsInfo: async (k: unknown[]) => k.map(() => null), getAccountInfo: async () => null, getMinimumBalanceForRentExemption: async () => 1_000_000,
    getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 }),
    sendRawTransaction: async () => { sent.push(1); return "sig"; }, getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed" }] }),
  } as never;
  return { feeds, calls, sent, hermesFetch, conn };
}

test("one feed 403 (not entitled): the other feeds are posted every cycle, the failure is reported by name, no memory between cycles", async () => {
  const h = perFeedHarness();
  const p = new PythPusher({ conn: h.conn, payer: Keypair.generate(), feeds: h.feeds, hermesFetch: h.hermesFetch, now: () => 2_000_000 });
  for (let c = 0; c < 3; c++) {
    h.calls.length = 0;
    const r = await p.pushOnce();
    assert.deepEqual(r.posted.sort(), ["BTC", "ETH", "SOL"], `cycle ${c}`);
    assert.deepEqual(Object.keys(r.feedErrors), ["WIF"]);
    assert.match(r.feedErrors.WIF!, /403/);
    assert.equal(h.calls.length, 1 + h.feeds.length + 1, "failed batch + one probe each + one batch of the rest: the cost of a never-entitled feed (take it out of PUSH_FEEDS)");
  }
  assert.ok(h.sent.length >= 1);
});

// ---- stateless cycles: a transient error costs a healthy feed about one cycle BY CONSTRUCTION (council r1b MED1, r2 MED1; seat repros B1 B2 B3 B5 R3 R4)
type Rig = { run(n: number): Promise<{ posted: string[]; threw: boolean }[]>; calls: string[][] };
function rig(names: string[], fault: (ids: string[], cycle: number) => string | null): Rig {
  const all: Record<string, string> = { BTC, SOL: SOLID, ETH: ETHID, WIF: WIFID };
  const feeds = names.map((n) => ({ name: n, feedId: all[n]!, pda: derivePythPriceFeedAccount(0, all[n]!).toBase58() }));
  const calls: string[][] = []; let cycle = 0;
  const h = r2Harness(() => {}); // only for its conn
  const hermesFetch = (async (ids: string[]) => {
    const l = ids.map(String); calls.push(l);
    const nm = l.map((i) => names.find((n) => all[n] === i)!);
    const f = fault(nm, cycle); if (f) throw new Error(f);
    return { binary: Buffer.alloc(0), fetchedMs: 0, update: { vaa: Buffer.alloc(100, 1), guardianSetIndex: 0, numSignatures: 1,
      updates: l.map((id) => ({ feedId: Buffer.from(id, "hex"), message: Buffer.alloc(85), proof: [], price: 1n, conf: 1n, expo: 0, publishTime: 1_000n, prevPublishTime: 0n, priceE6: 1n, confE6: 1n })) } };
  }) as never;
  const p = new PythPusher({ conn: h.conn, payer: Keypair.generate(), feeds, hermesFetch, now: () => 2_000_000 });
  return { calls, async run(n) { const out = []; for (cycle = 0; cycle < n; cycle++) { try { out.push({ posted: (await p.pushOnce()).posted, threw: false }); } catch { out.push({ posted: [], threw: true }); } } return out; } };
}
const missed = (rs: { posted: string[] }[], name: string) => rs.filter((r) => !r.posted.includes(name)).length;

test("B1: one blip (batch 404, BTC and ETH probes 404, SOL probe ok), healthy ever after: BTC and ETH miss exactly that one cycle", async () => {
  const rs = await rig(["BTC", "SOL", "ETH"], (n, c) => c === 0 && !(n.length === 1 && n[0] === "SOL") ? "hermes: HTTP 404" : null).run(18);
  assert.equal(missed(rs, "BTC"), 1); assert.equal(missed(rs, "ETH"), 1); assert.equal(missed(rs, "SOL"), 0);
});

test("B2: WIF 403 for ever + one transient 404 on BTC's own probe in cycle 0: BTC misses only cycle 0, SOL and ETH never miss", async () => {
  const rs = await rig(["BTC", "SOL", "ETH", "WIF"], (n, c) => n.includes("WIF") ? "hermes: HTTP 403" : c === 0 && n.length === 1 && n[0] === "BTC" ? "hermes: HTTP 404" : null).run(18);
  assert.equal(missed(rs, "BTC"), 1); assert.equal(missed(rs, "SOL"), 0); assert.equal(missed(rs, "ETH"), 0);
});

test("B3: WIF 403 and the good feeds' probes are rate limited (429): the good feeds are still served by the batch of the rest, every cycle", async () => {
  const r = rig(["BTC", "SOL", "ETH", "WIF"], (n) => n.includes("WIF") ? "hermes: HTTP 403" : n.length === 1 ? "hermes: HTTP 429" : null);
  const rs = await r.run(16);
  assert.equal(missed(rs, "BTC"), 0); assert.equal(missed(rs, "SOL"), 0); assert.equal(missed(rs, "ETH"), 0);
});

test("B5: a 401 outage of 3 cycles (every feed, batch and probes), then healthy: nobody is parked, the very next cycle posts all", async () => {
  const rs = await rig(["BTC", "SOL", "ETH"], (_n, c) => c < 3 ? "hermes: HTTP 401" : null).run(6);
  assert.deepEqual(rs.map((r) => r.threw), [true, true, true, false, false, false]);
  assert.deepEqual(rs[3]!.posted.sort(), ["BTC", "ETH", "SOL"]);
});

test("R3: one transient 404 for BTC alone in one cycle (with and without a permanently 403 WIF): BTC misses only that cycle", async () => {
  for (const wif of [true, false]) {
    const names = wif ? ["BTC", "SOL", "ETH", "WIF"] : ["BTC", "SOL", "ETH"];
    const rs = await rig(names, (n, c) => n.includes("WIF") ? "hermes: HTTP 403" : c === 2 && n.includes("BTC") && n.length <= 2 && !n.includes("SOL") ? "hermes: HTTP 404" : null).run(12);
    assert.ok(missed(rs, "BTC") <= 1, `wif=${wif}: BTC missed ${missed(rs, "BTC")}`);
    assert.equal(missed(rs, "SOL"), 0);
  }
});

test("R4: partial outage, 401 on the BTC and SOL probes, ETH served, one cycle: BTC and SOL are back the next cycle", async () => {
  const rs = await rig(["BTC", "SOL", "ETH"], (n, c) => c === 0 && (n.length > 1 || n[0] !== "ETH") ? "hermes: HTTP 401" : null).run(8);
  assert.deepEqual(rs[0]!.posted, ["ETH"]);
  for (const n of ["BTC", "SOL"]) assert.equal(missed(rs, n), 1);
});

test("property: random transient 403/404 faults on single probes, any pattern: after the faults stop, the NEXT cycle posts every feed with one batch", async () => {
  let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let round = 0; round < 40; round++) {
    const names = ["BTC", "SOL", "WIF"]; let faulty = new Set<string>(); let healthy = false;
    const r = rig(names, (n) => {
      if (healthy) return null;
      const bad = n.filter((x) => faulty.has(x));
      return bad.length ? (rnd() < 0.5 ? "hermes: HTTP 404" : "hermes: HTTP 403") : null;
    });
    // drive cycles by hand: rig.run resets its counter, so use one cycle per call on a fresh pusher is wrong; run 8 faulty cycles through run(1) loops
    for (let c = 0; c < 8; c++) { faulty = new Set(names.filter(() => rnd() < 0.5)); if (faulty.size === names.length) faulty.delete("SOL"); await r.run(1); }
    healthy = true; faulty = new Set(); r.calls.length = 0;
    const last = await r.run(1);
    assert.deepEqual(last[0]!.posted.sort(), ["BTC", "SOL", "WIF"], `round ${round}`);
    assert.equal(r.calls.length, 1, `round ${round}: one batch`);
  }
});

test("every feed failing with 4xx, or a non-4xx error, still throws (no silent success)", async () => {
  const h = perFeedHarness();
  const all = new PythPusher({ conn: h.conn, payer: Keypair.generate(), feeds: h.feeds.filter((f) => f.name === "WIF"), hermesFetch: h.hermesFetch });
  await assert.rejects(all.pushOnce(), /every feed failed/);
  const net = new PythPusher({ conn: h.conn, payer: Keypair.generate(), feeds: h.feeds, hermesFetch: (async () => { throw new Error("hermes: HTTP 503"); }) as never });
  await assert.rejects(net.pushOnce(), /503/);
});

// ---- round 2: one long-lived instance across cycles, 429 / timeout are not per-feed, recovery
function r2Harness(behave: (ids: string[]) => void) {
  const h = perFeedHarness();
  const feeds = h.feeds.filter((f) => f.name !== "ETH"); // BTC, SOL, WIF
  const calls: string[][] = [];
  const hermesFetch = (async (ids: (string | Buffer)[]) => {
    const l = ids.map((i) => String(i)); calls.push(l); behave(l);
    return { binary: Buffer.alloc(0), fetchedMs: 0, update: { vaa: Buffer.alloc(100, 1), guardianSetIndex: 0, numSignatures: 1,
      updates: l.map((id) => ({ feedId: Buffer.from(id, "hex"), message: Buffer.alloc(85), proof: [], price: 1n, conf: 1n, expo: 0, publishTime: 1_000n, prevPublishTime: 0n, priceE6: 1n, confE6: 1n })) } };
  }) as never;
  return { feeds, calls, hermesFetch, conn: h.conn };
}

test("429 on the batch: nobody is marked bad, the cycle throws, and the next cycle posts everything", async () => {
  let limited = true;
  const h = r2Harness(() => { if (limited) throw new Error("hermes: HTTP 429"); });
  let t = 2_000_000;
  const p = new PythPusher({ conn: h.conn, payer: Keypair.generate(), feeds: h.feeds, hermesFetch: h.hermesFetch, now: () => t });
  await assert.rejects(p.pushOnce(), /429/);
  assert.equal(h.calls.length, 1, "no probes while rate limited");
  limited = false; t += 20_000; h.calls.length = 0;
  const r = await p.pushOnce();
  assert.deepEqual(r.posted.sort(), ["BTC", "SOL", "WIF"]);
  assert.deepEqual(r.feedErrors, {});
});

test("one probe timing out does not drop the good feed: it stays in the batch of the rest (the batch decides), WIF is reported", async () => {
  const h = r2Harness((l) => {
    if (l.includes(WIFID)) throw new Error("hermes: HTTP 403");
    if (l.length === 1 && l[0] === SOLID) throw new Error("hermes: timeout after 5000 ms");
  });
  const p = new PythPusher({ conn: h.conn, payer: Keypair.generate(), feeds: h.feeds, hermesFetch: h.hermesFetch, now: () => 2_000_000 });
  const r = await p.pushOnce();
  assert.deepEqual(r.posted.sort(), ["BTC", "SOL"]);
  assert.deepEqual(Object.keys(r.feedErrors), ["WIF"]);
});
test("a failing feed keeps its on-chain age in ageSec", async () => {
  const h = r2Harness((l) => { if (l.includes(WIFID)) throw new Error("hermes: HTTP 403"); });
  const conn = { ...(h.conn as object), getMultipleAccountsInfo: async (k: unknown[]) => k.map(() => null) } as never;
  const p = new PythPusher({ conn, payer: Keypair.generate(), feeds: h.feeds, hermesFetch: h.hermesFetch, now: () => 2_000_000 });
  const r = await p.pushOnce();
  assert.ok("WIF" in r.feedErrors && !("WIF" in r.ageSec), "unknown chain age: absent, but visible in feedErrors");
});

test("a 200 that lacks one feed ('missing feed') isolates that feed like a 403: the others are posted", async () => {
  const h = r2Harness((l) => { if (l.includes(WIFID)) throw new Error(`hermes: missing feed ${WIFID}`); });
  const p = new PythPusher({ conn: h.conn, payer: Keypair.generate(), feeds: h.feeds, hermesFetch: h.hermesFetch, now: () => 2_000_000 });
  const r = await p.pushOnce();
  assert.deepEqual(r.posted.sort(), ["BTC", "SOL"]);
  assert.match(r.feedErrors.WIF!, /missing feed/);
});

/** a fully verified PriceUpdateV2 account with the given publishTime (layout: disc 0, level byte 40 = 1, then feedId, price..., publishTime at 41 + 52) */
function chainAcct(publishTime: bigint): { data: Buffer } {
  const d = Buffer.alloc(134); d.writeBigUInt64LE(PRICE_UPDATE_V2_DISC, 0); d[40] = 1; d.writeBigInt64LE(publishTime, 41 + 52);
  return { data: d };
}

test("each feed is judged by its OWN Hermes publishTime (updates in another order, distinct times): only the feed Hermes has newer data for is posted", async () => {
  // Hermes returns updates REVERSED and with distinct times: BTC 5000, SOL 2000, ETH 9000. Chain: BTC 4000 (older -> post), SOL 2000 (equal -> skip), ETH 9500 (newer on chain -> skip)
  const h = r2Harness(() => {});
  const feeds = h.feeds.filter((f) => f.name !== "WIF").concat(perFeedHarness().feeds.filter((f) => f.name === "ETH"));
  const times: Record<string, bigint> = { [BTC]: 5000n, [SOLID]: 2000n, [ETHID]: 9000n };
  const hermesFetch = (async (ids: string[]) => ({ binary: Buffer.alloc(0), fetchedMs: 0, update: { vaa: Buffer.alloc(100, 1), guardianSetIndex: 0, numSignatures: 1,
    updates: ids.map((id) => ({ feedId: Buffer.from(id, "hex"), message: Buffer.alloc(85), proof: [], price: 1n, conf: 1n, expo: 0, publishTime: times[id]!, prevPublishTime: 0n, priceE6: 1n, confE6: 1n })).reverse() } })) as never;
  const chain: Record<string, bigint> = { BTC: 4000n, SOL: 2000n, ETH: 9500n };
  const conn = { ...(h.conn as object), getMultipleAccountsInfo: async (k: { toBase58(): string }[]) => k.map((key) => { const f = feeds.find((x) => x.pda === key.toBase58()); return f ? chainAcct(chain[f.name]!) : null; }) } as never;
  const p = new PythPusher({ conn, payer: Keypair.generate(), feeds, hermesFetch, now: () => 10_000_000 });
  const r = await p.pushOnce();
  assert.deepEqual(r.posted, ["BTC"]);
  assert.deepEqual(r.skipped.sort(), ["ETH", "SOL"]);
});

test("a failing feed keeps the ON-CHAIN age it has (not just absent)", async () => {
  const h = r2Harness((l) => { if (l.includes(WIFID)) throw new Error("hermes: HTTP 403"); });
  const wif = h.feeds.find((f) => f.name === "WIF")!;
  const conn = { ...(h.conn as object), getMultipleAccountsInfo: async (k: { toBase58(): string }[]) => k.map((key) => (key.toBase58() === wif.pda ? chainAcct(1_999_000n) : null)) } as never;
  const p = new PythPusher({ conn, payer: Keypair.generate(), feeds: h.feeds, hermesFetch: h.hermesFetch, now: () => 2_000_000_000 });
  const r = await p.pushOnce();
  assert.equal(r.ageSec.WIF, 1000, "now 2000000 s minus chain publishTime 1999000 s");
  assert.match(r.feedErrors.WIF!, /403/);
});

test("an upper-case feed id in the manifest still matches Hermes' lower-case id (council r1b LOW 5)", async () => {
  const h = r2Harness(() => {});
  const feeds = h.feeds.map((f) => f.name === "BTC" ? { ...f, feedId: f.feedId.toUpperCase() } : f);
  const p = new PythPusher({ conn: h.conn, payer: Keypair.generate(), feeds, hermesFetch: h.hermesFetch, now: () => 2_000_000 });
  const r = await p.pushOnce();
  assert.ok(!r.skipped.includes("BTC"), "BTC has a newer Hermes price than the chain (none): it must be due, not silently skipped");
  assert.equal(r.ageSec.BTC, 1000, "now 2000 s minus Hermes publishTime 1000 s");
});

test("dry-run switch: a dry pusher signs and sends nothing (council keeper-stack-r1 note 5)", async () => {
  const good = derivePythPriceFeedAccount(0, BTC).toBase58(), lines: string[] = [];
  const boom = () => { throw new Error("a dry pusher touched the chain"); };
  const conn = { getLatestBlockhash: boom, sendRawTransaction: boom, getSignatureStatuses: boom } as never;
  const p = new PythPusher({ conn, payer: Keypair.generate(), feeds: [{ name: "BTC", feedId: BTC, pda: good }], dry: true, log: (l) => lines.push(l) });
  assert.equal(await (p as unknown as { send(i: TransactionInstruction[]): Promise<string> }).send([]), "dry-run");
  assert.match(lines.join("\n"), /DRY would send/);
  const live = new PythPusher({ conn, payer: Keypair.generate(), feeds: [{ name: "BTC", feedId: BTC, pda: good }] });
  await assert.rejects(() => (live as unknown as { send(i: TransactionInstruction[]): Promise<string> }).send([]), /touched the chain/);
});

// ---- claim (a) & (b): hung RPC node, silent price host, and plain-http hermesUrl with key
async function beforeWatchdog<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`still pending after ${ms} ms`)), ms); }),
    ]);
  } finally {
    if (t !== undefined) clearTimeout(t);
  }
}

async function silentTcpServer(): Promise<{ url: string; close: () => void }> {
  const sockets = new Set<net.Socket>();
  const srv = net.createServer((s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  srv.unref();
  return {
    url: `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`,
    close: () => { for (const s of sockets) s.destroy(); srv.close(); },
  };
}

test("claim (a) price host (FALSE): a Hermes host that accepts TCP and never answers (or stalls body after 200) aborts at timeoutMs and does NOT stall the pusher", async () => {
  const tcp = await silentTcpServer();
  const bodySrv = http.createServer((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.write("{\"binary\":"); });
  await new Promise<void>((r) => bodySrv.listen(0, "127.0.0.1", () => r()));
  bodySrv.unref();
  const bodyUrl = `http://127.0.0.1:${(bodySrv.address() as net.AddressInfo).port}`;
  try {
    await assert.rejects(() => beforeWatchdog(fetchHermesLatest([BTC], { url: tcp.url, timeoutMs: 150 }), 1_000), /timed out|timeout/i);
    await assert.rejects(() => beforeWatchdog(fetchHermesLatest([BTC], { url: bodyUrl, timeoutMs: 150 }), 1_000), /timed out|timeout/i);
    // PythPusher itself passes timeoutMs: 5_000 to fetchHermesLatest
    let seenTimeout: number | undefined;
    const h = perFeedHarness();
    const p = new PythPusher({
      conn: h.conn, payer: Keypair.generate(), feeds: h.feeds.filter((f) => f.name === "BTC"), hermesUrl: tcp.url,
      hermesFetch: (async (_ids: (string | Buffer)[], opts?: { url?: string; apiKey?: string; timeoutMs?: number }) => {
        seenTimeout = opts?.timeoutMs;
        return fetchHermesLatest([BTC], { ...opts, timeoutMs: 150 });
      }) as never,
    });
    await assert.rejects(() => beforeWatchdog(p.pushOnce(), 1_000), /timed out|timeout/i);
    assert.equal(seenTimeout, 5_000, "PythPusher enforces a 5 s Hermes timeout");
  } finally {
    tcp.close();
    bodySrv.close(); bodySrv.closeAllConnections();
  }
});

test("claim (a) RPC node (TRUE): every hung RPC call in PythPusher times out instead of stalling pushOnce forever", async () => {
  const h = perFeedHarness();
  const feeds = h.feeds.filter((f) => f.name === "BTC");
  const methods = [
    "getMultipleAccountsInfo",
    "getAccountInfo",
    "getMinimumBalanceForRentExemption",
    "getLatestBlockhash",
    "sendRawTransaction",
    "getSignatureStatuses",
  ] as const;
  for (const method of methods) {
    let rejectLate: ((e: Error) => void) | undefined;
    const hungConn = {
      ...(h.conn as object),
      [method]: () => new Promise((_, rej) => { rejectLate = rej; }),
    } as never;
    const p = new PythPusher({
      conn: hungConn, payer: Keypair.generate(), feeds, hermesFetch: h.hermesFetch, now: () => 2_000_000,
      rpcTimeoutMs: 60, confirmTimeoutMs: 60,
    });
    await assert.rejects(() => beforeWatchdog(p.pushOnce(), 1_000), /timed out|not confirmed in time/, `hung ${method}`);
    // a late rejection from the abandoned RPC call must not surface as an unhandled rejection
    rejectLate?.(new Error(`late socket close on ${method}`));
    await new Promise((r) => setTimeout(r, 10));
  }
  // polling null statuses also caps inter-poll sleep at remaining confirmTimeoutMs
  const waits: number[] = [];
  const nullConn = { ...(h.conn as object), getSignatureStatuses: async () => ({ value: [null] }) } as never;
  const p2 = new PythPusher({
    conn: nullConn, payer: Keypair.generate(), feeds, hermesFetch: h.hermesFetch, now: () => 2_000_000, confirmTimeoutMs: 80,
    sleep: (ms) => { waits.push(ms); return new Promise((r) => setTimeout(r, ms)); },
  });
  await assert.rejects(() => beforeWatchdog(p2.pushOnce(), 1_000), /not confirmed in time/);
  assert.ok(waits.every((w) => w <= 80), `sleep must not exceed remaining deadline, got ${JSON.stringify(waits)}`);
});

test("claim (a) real TCP blackhole RPC node: Connection against a node that accepts TCP and never answers does not stall pushOnce", async () => {
  const tcp = await silentTcpServer();
  const h = perFeedHarness();
  const feeds = h.feeds.filter((f) => f.name === "BTC");
  try {
    const p = new PythPusher({
      conn: new Connection(tcp.url, "confirmed"), payer: Keypair.generate(), feeds, hermesFetch: h.hermesFetch, now: () => 2_000_000,
      rpcTimeoutMs: 100, confirmTimeoutMs: 100,
    });
    await assert.rejects(() => beforeWatchdog(p.pushOnce(), 1_000), /timed out/);
  } finally {
    tcp.close();
  }
});

test("claim (b) PythPusher: plain http:// hermesUrl with a hermesKey is refused for non-loopback hosts (loopback and https allowed)", () => {
  const good = derivePythPriceFeedAccount(0, BTC).toBase58();
  const feeds = [{ name: "BTC", feedId: BTC, pda: good }];
  for (const url of ["http://hermes.provider.example", "http://localhost.example.com", "ftp://hermes.example"]) {
    assert.throws(
      () => new PythPusher({ conn: {} as never, payer: Keypair.generate(), feeds, hermesUrl: url, hermesKey: "super-secret-token" }),
      (e: Error) => /hermesUrl (must be https|is not a URL)/.test(e.message) && !e.message.includes("super-secret-token") && !e.message.includes(url),
      url,
    );
  }
  for (const url of ["https://hermes.provider.example", "http://127.0.0.1:8080", "http://localhost:8080"]) {
    assert.doesNotThrow(() => new PythPusher({ conn: {} as never, payer: Keypair.generate(), feeds, hermesUrl: url, hermesKey: "super-secret-token" }), url);
  }
});
