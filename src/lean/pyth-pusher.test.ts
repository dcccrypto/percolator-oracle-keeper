import test from "node:test";
import assert from "node:assert/strict";
import { ComputeBudgetProgram, Keypair, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { groupInstructions, feedsNeedingUpdate, PythPusher, MAX_TX_BYTES } from "./pyth-pusher.ts";
import { derivePythPriceFeedAccount, PRICE_UPDATE_V2_DISC } from "./vendor/percolator-cli/lean/pyth.js";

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

test("one feed 403 (not entitled): the other feeds are still posted and the failure is reported by name", async () => {
  const h = perFeedHarness();
  let t = 0;
  const p = new PythPusher({ conn: h.conn, payer: Keypair.generate(), feeds: h.feeds, hermesFetch: h.hermesFetch, now: () => 2_000_000 + t });
  const r = await p.pushOnce();
  assert.deepEqual(r.posted.sort(), ["BTC", "ETH", "SOL"]);
  assert.deepEqual(Object.keys(r.feedErrors), ["WIF"]);
  assert.match(r.feedErrors.WIF!, /403/);
  assert.ok(h.sent.length >= 1);
  assert.match(r.feedErrors.WIF!, /1st strike/);
  // second strike in a row: parked
  t = 10_000; await p.pushOnce();
  // next cycle: the bad feed is not in the batch (no failed batch, no delay), and is still reported
  h.calls.length = 0; t = 20_000;
  const r2 = await p.pushOnce();
  assert.ok(h.calls.every((c) => !c.includes(WIFID)), "bad feed must not be requested again inside the retry window");
  assert.equal(h.calls.length, 1);
  assert.deepEqual(Object.keys(r2.feedErrors), ["WIF"]);
  // after the retry window it is probed again alone, and the good feeds are still not blocked
  h.calls.length = 0; t = 400_000;
  const r3 = await p.pushOnce();
  assert.ok(h.calls.some((c) => c.length === 1 && c[0] === WIFID));
  assert.deepEqual(Object.keys(r3.feedErrors), ["WIF"]);
  assert.equal(r3.feedErrors.WIF && r3.posted.includes("WIF"), false);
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

test("long-lived instance across cycles: a bad feed costs 1 request next cycle and is re-probed after 5 min (injected clock)", async () => {
  const h = r2Harness((l) => { if (l.includes(WIFID)) throw new Error("hermes: HTTP 403"); });
  let t = 2_000_000;
  const p = new PythPusher({ conn: h.conn, payer: Keypair.generate(), feeds: h.feeds, hermesFetch: h.hermesFetch, now: () => t });
  await p.pushOnce();
  t += 20_000; await p.pushOnce(); // second strike in a row: parked
  h.calls.length = 0; t += 20_000;
  const r2 = await p.pushOnce();
  assert.equal(h.calls.length, 1);
  assert.ok(!h.calls[0]!.includes(WIFID));
  assert.match(r2.feedErrors.WIF!, /403/);
  h.calls.length = 0; t += 20_000 * 3;
  await p.pushOnce();
  assert.equal(h.calls.length, 1, "still inside the 5 min window");
  h.calls.length = 0; t += 300_000;
  await p.pushOnce();
  assert.ok(h.calls.some((c) => c.length === 1 && c[0] === WIFID), "re-probed after the window");
});

test("shared memory survives a rebuilt pusher (RPC failover)", async () => {
  const h = r2Harness((l) => { if (l.includes(WIFID)) throw new Error("hermes: HTTP 403"); });
  const memory = { badSince: new Map<string, number>(), lastErr: new Map<string, string>(), strikes: new Map<string, number>() };
  const mk = () => new PythPusher({ conn: h.conn, payer: Keypair.generate(), feeds: h.feeds, hermesFetch: h.hermesFetch, now: () => 2_000_000, memory } as never);
  await mk().pushOnce();
  await mk().pushOnce(); // second strike, carried over the rebuild: parked
  h.calls.length = 0;
  await mk().pushOnce();
  assert.equal(h.calls.length, 1);
});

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

test("one probe timing out does not fail the good feeds and does not mark that feed bad", async () => {
  let timeoutSol = true;
  const h = r2Harness((l) => {
    if (l.includes(WIFID)) throw new Error("hermes: HTTP 403");
    if (timeoutSol && l.length === 1 && l[0] === SOLID) throw new Error("hermes: timeout after 5000 ms");
  });
  let t = 2_000_000;
  const p = new PythPusher({ conn: h.conn, payer: Keypair.generate(), feeds: h.feeds, hermesFetch: h.hermesFetch, now: () => t });
  const r = await p.pushOnce();
  assert.deepEqual(r.posted, ["BTC"]);
  assert.match(r.feedErrors.WIF!, /403/);
  assert.match(r.feedErrors.SOL!, /unavailable/);
  timeoutSol = false; t += 20_000; h.calls.length = 0;
  const r2 = await p.pushOnce();
  assert.ok(h.calls[0]!.includes(SOLID), "SOL is back in the next batch");
  assert.ok(r2.posted.includes("SOL") && r2.posted.includes("BTC"));
});

test("a bad feed that becomes good is posted again after its skip window", async () => {
  let wifBad = true;
  const h = r2Harness((l) => { if (wifBad && l.includes(WIFID)) throw new Error("hermes: HTTP 403"); });
  let t = 2_000_000;
  const p = new PythPusher({ conn: h.conn, payer: Keypair.generate(), feeds: h.feeds, hermesFetch: h.hermesFetch, now: () => t });
  await p.pushOnce();
  t += 20_000; await p.pushOnce(); // second strike: parked
  wifBad = false; t += 20_000;
  assert.ok(!(await p.pushOnce()).posted.includes("WIF"), "still skipped inside the window");
  t += 300_000;
  const r = await p.pushOnce();
  assert.ok(r.posted.includes("WIF"));
  assert.deepEqual(r.feedErrors, {});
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

test("the good batch fails after the probes (5xx): the cycle throws, the bad feed stays parked, the next cycle is ONE request for the good feeds", async () => {
  let batchDown = true;
  const h = r2Harness((l) => {
    if (l.includes(WIFID)) throw new Error("hermes: HTTP 403");
    if (batchDown && l.length === 2) throw new Error("hermes: HTTP 503");   // the re-fetch of [BTC, SOL] after the probes
  });
  let t = 2_000_000;
  const p = new PythPusher({ conn: h.conn, payer: Keypair.generate(), feeds: h.feeds, hermesFetch: h.hermesFetch, now: () => t });
  await assert.rejects(p.pushOnce(), /503/);
  t += 20_000; await assert.rejects(p.pushOnce(), /503/); // second strike: WIF parked
  batchDown = false; t += 20_000; h.calls.length = 0;
  const r = await p.pushOnce();
  assert.equal(h.calls.length, 1, "WIF stays parked: no second probe round");
  assert.ok(!h.calls[0]!.includes(WIFID));
  assert.deepEqual(r.posted.sort(), ["BTC", "SOL"]);
  assert.match(r.feedErrors.WIF!, /403/);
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

test("nothing is parked when EVERY probe fails (bad key / Hermes-wide 404): the next healthy cycle posts again at once (council r1b MED 1)", async () => {
  let down = true;
  const h = r2Harness(() => { if (down) throw new Error("hermes: HTTP 404"); });
  let t = 2_000_000;
  const p = new PythPusher({ conn: h.conn, payer: Keypair.generate(), feeds: h.feeds, hermesFetch: h.hermesFetch, now: () => t });
  await assert.rejects(p.pushOnce(), /every feed failed/);
  assert.equal(h.calls.length, 1 + h.feeds.length, "404 on the batch is per-feed-shaped: batch + one probe each");
  h.calls.length = 0; t += 20_000;
  await assert.rejects(p.pushOnce(), /every feed failed/);
  assert.equal(h.calls.length, 1 + h.feeds.length, "nobody was parked: the next cycle asks again");
  down = false; h.calls.length = 0; t += 20_000;
  const r = await p.pushOnce();
  assert.equal(h.calls.length, 1, "Hermes is healthy again: ONE batch for all feeds, one cycle after the outage");
  assert.deepEqual(h.calls[0]!.sort(), h.feeds.map((f) => f.feedId).sort());
  assert.deepEqual(r.feedErrors, {});
});

test("a feed is parked on its SECOND strike in a row, and only when another feed was served beside it", async () => {
  const h = r2Harness((l) => { if (l.includes(WIFID)) throw new Error("hermes: HTTP 403"); });
  let t = 2_000_000;
  const p = new PythPusher({ conn: h.conn, payer: Keypair.generate(), feeds: h.feeds, hermesFetch: h.hermesFetch, now: () => t });
  const r1 = await p.pushOnce();
  assert.match(r1.feedErrors.WIF!, /1st strike/);
  h.calls.length = 0; t += 20_000;
  assert.ok((await p.pushOnce()).feedErrors.WIF);
  assert.ok(h.calls.length > 1, "strike 2 is probed like strike 1");
  h.calls.length = 0; t += 20_000;
  const r = await p.pushOnce();
  assert.equal(h.calls.length, 1);
  assert.ok(!h.calls[0]!.includes(WIFID), "WIF is parked: the others were served beside it");
  assert.match(r.feedErrors.WIF!, /403/);
});

test("a transient mixed 4xx costs a healthy feed ONE cycle, not the park window (council r2 MED 1: batch 404, BTC+ETH probes 404, SOL probe ok)", async () => {
  let glitch = true;
  const h = r2Harness((l) => { if (glitch && (l.length > 1 || l[0] !== SOLID)) throw new Error("hermes: HTTP 404"); });
  let t = 2_000_000;
  const p = new PythPusher({ conn: h.conn, payer: Keypair.generate(), feeds: h.feeds, hermesFetch: h.hermesFetch, now: () => t });
  const r1 = await p.pushOnce();
  assert.deepEqual(r1.posted, ["SOL"]);
  glitch = false; t += 20_000; h.calls.length = 0;
  const r2 = await p.pushOnce();
  assert.equal(h.calls.length, 1, "ONE batch for everyone: nobody is parked");
  assert.deepEqual(r2.posted.sort(), ["BTC", "SOL", "WIF"]);
  assert.deepEqual(r2.feedErrors, {});
});

test("property: random transient 4xx/429 faults that never hit the same feed's probe twice in a row park nobody; the first healthy cycle posts every feed", async () => {
  let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let round = 0; round < 40; round++) {
    const names = ["BTC", "SOL", "WIF"]; const idOf: Record<string, string> = { BTC, SOL: SOLID, WIF: WIFID };
    let faulty = new Set<string>(); let prev = new Set<string>(); let healthy = false;
    const h = r2Harness((l) => {
      if (healthy) return;
      if (l.length === 1) { const nm = names.find((n) => idOf[n] === l[0])!; if (faulty.has(nm)) throw new Error(rnd() < 0.5 ? "hermes: HTTP 404" : "hermes: HTTP 403"); return; }
      if (faulty.size) throw new Error("hermes: HTTP 403"); // a batch that holds a faulty feed fails like Hermes does
    });
    let t = 2_000_000;
    const p = new PythPusher({ conn: h.conn, payer: Keypair.generate(), feeds: h.feeds, hermesFetch: h.hermesFetch, now: () => t });
    for (let c = 0; c < 8; c++) {
      faulty = new Set(names.filter((n) => !prev.has(n) && rnd() < 0.4)); if (faulty.size === names.length) faulty.delete("SOL");
      prev = faulty; t += 20_000;
      try { await p.pushOnce(); } catch { /* an all-bad cycle throws */ }
    }
    healthy = true; faulty = new Set(); t += 20_000; h.calls.length = 0;
    const r = await p.pushOnce();
    assert.deepEqual(r.posted.sort(), ["BTC", "SOL", "WIF"], `round ${round}: every feed posts on the first healthy cycle`);
    assert.deepEqual(r.feedErrors, {}, `round ${round}: nobody is parked`);
    assert.equal(h.calls.length, 1);
  }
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
