import { test } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import * as net from "node:net";
import { Keypair, type Connection } from "@solana/web3.js";
import { derivePythPriceFeedAccount } from "./vendor/percolator-cli/lean/pyth.js";
import { PusherService, timedConnection } from "./pusher-service.ts";

const BTC = "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";
const feeds = [{ name: "BTC", feedId: BTC, pda: derivePythPriceFeedAccount(0, BTC).toBase58() }];
const hermes = (async (ids: string[]) => ({ binary: Buffer.alloc(0), fetchedMs: 0, update: { vaa: Buffer.alloc(100, 1), guardianSetIndex: 0, numSignatures: 1,
  updates: ids.map((id) => ({ feedId: Buffer.from(id, "hex"), message: Buffer.alloc(85), proof: [], price: 1n, conf: 1n, expo: 0, publishTime: 1_000n, prevPublishTime: 0n, priceE6: 1n, confE6: 1n })) } })) as never;

/** a connection whose reads work and whose signing / sending path records every touch */
function conn(opts: { readsFail?: boolean }, touched: string[]): Connection {
  const t = (n: string) => () => { touched.push(n); throw new Error(`touched ${n}`); };
  return {
    getMultipleAccountsInfo: async (k: unknown[]) => { if (opts.readsFail) throw new Error("rpc down"); return k.map(() => null); },
    getAccountInfo: async () => null, getMinimumBalanceForRentExemption: async () => 1_000_000,
    getLatestBlockhash: opts.readsFail ? t("getLatestBlockhash") : async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 }),
    sendRawTransaction: t("sendRawTransaction"), getSignatureStatuses: t("getSignatureStatuses"),
  } as unknown as Connection;
}

test("service loop: two failed cycles switch the RPC; the rebuilt pusher KEEPS dry (nothing signed or sent), health shows the failure then the recovery (council r2 LOW 4)", async () => {
  const touched: string[] = [], lines: string[] = [];
  const bad = conn({ readsFail: true }, touched), good = conn({}, touched);
  const svc = new PusherService({ payer: Keypair.generate(), feeds, dry: true, urls: ["u0", "u1"], log: (l) => lines.push(l), mask: (x) => x,
    genesisOk: async () => true, makeConn: (u) => (u === "u0" ? bad : good), extra: { hermesFetch: hermes, now: () => 2_000_000 } });
  await svc.cycle();
  assert.equal(svc.stats.consecutiveFails, 1);
  assert.deepEqual(svc.stats.ageSec, {}, "a failed cycle: ages unknown");
  assert.match(svc.stats.feedErrors["BTC"]!, /cycle failed/);
  assert.equal(svc.ci, 0);
  await svc.cycle();
  assert.equal(svc.ci, 1, "switched after two failures in a row");
  assert.ok(lines.some((l) => /switching to rpc endpoint #1/.test(l)));
  await svc.cycle();
  assert.equal(svc.stats.consecutiveFails, 0);
  assert.equal(svc.stats.dry, true);
  assert.deepEqual(svc.stats.lastPosted, ["BTC"]);
  assert.ok(lines.some((l) => /DRY planned/.test(l)), "the rebuilt pusher is still dry");
  assert.deepEqual(touched.filter((n) => n !== "getLatestBlockhash"), [], "no send / confirm call was made; only reads");
});

test("service loop: a switch to an endpoint that fails the genesis check is refused and the old connection stays", async () => {
  const lines: string[] = [], touched: string[] = [];
  const bad = conn({ readsFail: true }, touched);
  const svc = new PusherService({ payer: Keypair.generate(), feeds, dry: true, urls: ["u0", "u1"], log: (l) => lines.push(l), mask: (x) => x,
    genesisOk: async () => false, makeConn: () => bad, extra: { hermesFetch: hermes, now: () => 2_000_000 } });
  await svc.cycle(); await svc.cycle();
  assert.equal(svc.ci, 0);
  assert.ok(lines.some((l) => /not switching to rpc endpoint #1/.test(l)));
});

test("service loop: a silent primary RPC node fails two cycles at the time limit, its sockets are closed, and the healthy fallback takes over", async () => {
  const sockets = new Set<net.Socket>(), asked = new Set<net.Socket>(); // asked: sockets that carry a request (Node also opens spare ones that carry none)
  const blackhole = net.createServer((s) => { sockets.add(s); s.on("data", () => asked.add(s)); s.on("error", () => {}); s.on("close", () => { sockets.delete(s); asked.delete(s); }); });
  await new Promise<void>((r) => blackhole.listen(0, "127.0.0.1", () => r()));
  blackhole.unref();
  const blackholeUrl = `http://127.0.0.1:${(blackhole.address() as net.AddressInfo).port}`;

  const goodSrv = http.createServer((req, res) => {
    let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
      const q = JSON.parse(b || "{}");
      const m = q.method;
      const result = m === "getMultipleAccounts" ? { context: { slot: 1 }, value: [null] }
        : m === "getAccountInfo" ? { context: { slot: 1 }, value: null }
        : m === "getMinimumBalanceForRentExemption" ? 1_000_000
        : m === "getLatestBlockhash" ? { context: { slot: 1 }, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 } }
        : m === "sendTransaction" ? "1111111111111111111111111111111111111111111111111111111111111111"
        : m === "getSignatureStatuses" ? { context: { slot: 1 }, value: [{ slot: 1, confirmations: 1, err: null, confirmationStatus: "confirmed" }] }
        : null;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: q.id, result }));
    });
  });
  await new Promise<void>((r) => goodSrv.listen(0, "127.0.0.1", () => r()));
  goodSrv.unref();
  const goodUrl = `http://127.0.0.1:${(goodSrv.address() as net.AddressInfo).port}`;

  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    const svc = new PusherService({
      payer: Keypair.generate(), feeds, dry: false, urls: [blackholeUrl, goodUrl], log: () => {}, mask: (x) => x,
      genesisOk: async (u) => u === goodUrl,
      extra: { hermesFetch: hermes, now: () => 2_000_000, rpcTimeoutMs: 500, confirmTimeoutMs: 500 },
    });
    await Promise.race([
      (async () => { await svc.cycle(); await svc.cycle(); })(),
      new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error("stalled on blackhole primary RPC")), 4_000); }),
    ]);
    assert.equal(svc.ci, 1, "switched to fallback RPC after two timed-out cycles");
    assert.equal(svc.stats.consecutiveFails, 2);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(asked.size, 0, "the requests to the silent node are aborted, not only given up: their sockets are closed");
    await svc.cycle();
    assert.equal(svc.stats.consecutiveFails, 0);
    assert.deepEqual(svc.stats.lastPosted, ["BTC"]);
    // timedConnection itself also aborts genesis checks against a silent TCP node
    await assert.rejects(() => timedConnection(blackholeUrl, 100).getGenesisHash(), /timed out|timeout|aborted/i);
  } finally {
    if (t !== undefined) clearTimeout(t);
    for (const s of sockets) s.destroy();
    blackhole.close();
    goodSrv.close(); goodSrv.closeAllConnections();
  }
});

test("timedConnection keeps web3.js's retry on 429: a node that refuses twice and then answers is still served", async () => {
  let asked = 0;
  const srv = http.createServer((req, res) => {
    let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
      if (++asked <= 2) { res.writeHead(429); res.end("slow down"); return; }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(b).id, result: "the-genesis" }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  srv.unref();
  try {
    assert.equal(await timedConnection(`http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`).getGenesisHash(), "the-genesis");
    assert.equal(asked, 3);
  } finally { srv.close(); srv.closeAllConnections(); }
});

test("service loop: a fallback that fails its check does not hide the next one: the pusher moves on to the endpoint that answers", async () => {
  const lines: string[] = [], checked: string[] = [];
  const silent = { getMultipleAccountsInfo: () => new Promise(() => {}) } as never;
  const svc = new PusherService({
    payer: Keypair.generate(), feeds, dry: true, urls: ["u0", "u1", "u2"], log: (l) => lines.push(l), mask: (x) => x,
    genesisOk: async (u) => { checked.push(u); return u === "u2"; },
    makeConn: (u) => (u === "u0" ? silent : conn({}, [])),
    extra: { hermesFetch: hermes, now: () => 2_000_000, rpcTimeoutMs: 50 },
  });
  let t: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    (async () => { await svc.cycle(); await svc.cycle(); })(),
    new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error("stalled on the silent primary")), 1_500); }),
  ]).finally(() => clearTimeout(t));
  assert.equal(svc.ci, 2, lines.join("\n"));
  assert.deepEqual(checked, ["u1", "u2"]);
  assert.ok(lines.some((l) => /not switching to rpc endpoint #1/.test(l)));
  await svc.cycle();
  assert.equal(svc.stats.consecutiveFails, 0);
});

/** a healthy node whose status poll answers only after `delayMs` */
async function slowStatus(delayMs: number): Promise<{ url: string; close: () => void }> {
  const srv = http.createServer((req, res) => {
    let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
      const q = JSON.parse(b || "{}"), m = q.method, ctx = { slot: 1 };
      const result = m === "getMultipleAccounts" ? { context: ctx, value: [null] } : m === "getAccountInfo" ? { context: ctx, value: null }
        : m === "getMinimumBalanceForRentExemption" ? 1_000_000 : m === "getLatestBlockhash" ? { context: ctx, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 } }
        : m === "sendTransaction" ? "1111111111111111111111111111111111111111111111111111111111111111"
        : { context: ctx, value: [{ slot: 1, confirmations: 1, err: null, confirmationStatus: "confirmed" }] };
      setTimeout(() => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: q.id, result })); }, m === "getSignatureStatuses" ? delayMs : 0);
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  srv.unref();
  return { url: `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`, close: () => { srv.close(); srv.closeAllConnections(); } };
}

async function pushWithSlowStatus(delayMs: number, limits: { rpcTimeoutMs?: number; confirmTimeoutMs?: number }): Promise<void> {
  const n = await slowStatus(delayMs);
  try {
    const svc = new PusherService({
      payer: Keypair.generate(), feeds, dry: false, urls: [n.url], log: () => {}, mask: (x) => x, genesisOk: async () => true,
      extra: { hermesFetch: hermes, now: () => 2_000_000, ...limits },
    });
    await svc.cycle();
    assert.equal(svc.stats.lastError, "");
    assert.deepEqual(svc.stats.lastPosted, ["BTC"]);
  } finally { n.close(); }
}

test("one status poll slower than the call limit, inside the confirmation window: the push is confirmed, as before", async () => {
  await pushWithSlowStatus(1_500, { rpcTimeoutMs: 1_000, confirmTimeoutMs: 10_000 });
});

test("the default limits: a status poll that answers after 11 s is waited for, its limit is the 30 s confirmation window", async () => {
  await pushWithSlowStatus(11_000, {});
});

/** a node that refuses with 429, each time after `delayMs`; `sends` counts the sendTransaction requests it got */
async function refusingSends(delayMs: number): Promise<{ url: string; sends: () => number; close: () => void }> {
  let sends = 0;
  const srv = http.createServer((req, res) => {
    let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
      const q = JSON.parse(b || "{}"), m = q.method, ctx = { slot: 1 };
      if (m === "sendTransaction") sends++;
      const refuse = m === "sendTransaction" || m === "getGenesisHash";
      const result = m === "getMultipleAccounts" ? { context: ctx, value: [null] } : m === "getAccountInfo" ? { context: ctx, value: null }
        : m === "getMinimumBalanceForRentExemption" ? 1_000_000 : { context: ctx, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 } };
      setTimeout(() => { if (refuse) { res.writeHead(429); res.end("slow down"); return; } res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: q.id, result })); }, refuse ? delayMs : 0);
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  srv.unref();
  return { url: `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`, sends: () => sends, close: () => { srv.close(); srv.closeAllConnections(); } };
}

test("one time limit for a request and all of web3.js's retries of it: a node that refuses slowly does not hold the genesis check", async () => {
  const n = await refusingSends(400);
  try {
    const t0 = Date.now();
    await assert.rejects(() => timedConnection(n.url, 1_000).getGenesisHash());
    assert.ok(Date.now() - t0 < 4_000, `the check took ${Date.now() - t0} ms with a 1 s limit`);
  } finally { n.close(); }
});

test("a send the pusher gave up on is not sent again by web3.js's 429 retry", async () => {
  const n = await refusingSends(0);
  try {
    const svc = new PusherService({
      payer: Keypair.generate(), feeds, dry: false, urls: [n.url], log: () => {}, mask: (x) => x, genesisOk: async () => true,
      extra: { hermesFetch: hermes, now: () => 2_000_000, rpcTimeoutMs: 1_000, confirmTimeoutMs: 10_000 },
    });
    await svc.cycle();
    assert.equal(svc.stats.consecutiveFails, 1, svc.stats.lastError);
    const atGiveUp = n.sends();
    assert.ok(atGiveUp >= 1);
    await new Promise((r) => setTimeout(r, 4_000));
    assert.equal(n.sends(), atGiveUp, "no new send after the cycle was recorded as failed");
  } finally { n.close(); }
});

test("a process that stands still past the limit, in a 429 pause, starts no new attempt when it runs again", async () => {
  const n = await refusingSends(0);
  try {
    const sent = timedConnection(n.url, 1_000).sendRawTransaction(Buffer.alloc(100, 1), { skipPreflight: true }).then(() => "sent", () => "rejected");
    while (n.sends() < 1) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 200)); // inside web3.js's first pause (500 ms)
    const t0 = Date.now();
    while (Date.now() - t0 < 1_500) { /* the whole process stands still, past the limit */ }
    assert.equal(await sent, "rejected");
    await new Promise((r) => setTimeout(r, 1_000));
    assert.equal(n.sends(), 1, "a new attempt went out after the limit");
  } finally { n.close(); }
});
