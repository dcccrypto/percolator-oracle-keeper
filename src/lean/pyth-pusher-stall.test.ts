/**
 * percolator-oracle-keeper#674: a silent RPC node, a silent price host, and a plain-http hermesUrl with a key. A file of its own, so that it merges
 * beside the cases other changes add to pyth-pusher.test.ts.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import * as net from "node:net";
import { Connection, Keypair } from "@solana/web3.js";
import { PythPusher } from "./pyth-pusher.ts";
import { derivePythPriceFeedAccount, fetchHermesLatest } from "./vendor/percolator-cli/lean/pyth.js";

const BTC = "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";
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

test("a Hermes host that accepts TCP and never answers, or stops inside the body, is given up at timeoutMs (already so before this change)", async () => {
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

test("each of the six RPC calls of one push ends at its time limit when it never answers", async () => {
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
    await assert.rejects(() => beforeWatchdog(p.pushOnce(), 1_000), method === "getSignatureStatuses" ? /not confirmed in time/ : new RegExp(`${method} timed out`), `hung ${method}`);
    // a late rejection from the abandoned RPC call must not surface as an unhandled rejection
    rejectLate?.(new Error(`late socket close on ${method}`));
    await new Promise((r) => setTimeout(r, 10));
  }
});

test("a real Connection to a node that accepts TCP and never answers: the push ends at rpcTimeoutMs", async () => {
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

test("PythPusher: plain http:// hermesUrl with a hermesKey is refused for non-loopback hosts (loopback and https allowed)", () => {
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

test("null statuses: polling stops at confirmTimeoutMs and no pause reaches past it", async () => {
  const h = perFeedHarness();
  const waits: number[] = [];
  const nullConn = { ...(h.conn as object), getSignatureStatuses: async () => ({ value: [null] }) } as never;
  const p = new PythPusher({
    conn: nullConn, payer: Keypair.generate(), feeds: h.feeds.filter((f) => f.name === "BTC"), hermesFetch: h.hermesFetch, now: () => 2_000_000, confirmTimeoutMs: 80,
    sleep: (ms) => { waits.push(ms); return new Promise((r) => setTimeout(r, ms)); },
  });
  await assert.rejects(() => beforeWatchdog(p.pushOnce(), 1_000), /not confirmed in time/);
  assert.ok(waits.length > 0 && waits.every((w) => w <= 80), `sleep must not exceed remaining deadline, got ${JSON.stringify(waits)}`);
});

test("PythPusher: a hermesUrl with user:password@ is refused, with or without a key, and not printed (fetch would quote it whole in its error)", () => {
  const feeds = [{ name: "BTC", feedId: BTC, pda: derivePythPriceFeedAccount(0, BTC).toBase58() }];
  for (const url of ["https://user:pa55word@hermes.provider.example", "https://pa55word@hermes.provider.example", "http://user:pa55word@127.0.0.1:8080"]) {
    for (const key of [{}, { hermesKey: "super-secret-token" }]) {
      assert.throws(() => new PythPusher({ conn: {} as never, payer: Keypair.generate(), feeds, hermesUrl: url, ...key }), (e: Error) => /must not carry user:password@/.test(e.message) && !e.message.includes("pa55word"), url);
    }
  }
});
