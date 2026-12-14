import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Connection, PublicKey } from "@solana/web3.js";
import { GENESIS_HASH, RpcFailover, type FetchLike } from "./rpc-failover.ts";

// 548r19 (council keeper548-r18 finding 1, attacker PoC seats/attacker/zz-att-pass1.mts): after #0's own transient 429, a fallback never holds a
// request that a lone #0 serves, on ANY pass. The caller is the real web3.js Connection (its default 429 retry: 500 ms doubling, 5 tries,
// node_modules/@solana/web3.js/lib/index.cjs.js:5243-5265), as in production (src/cross-cluster.ts:426). Production defaults, real timers; each case
// runs a lone #0 and #0 + one fallback, and the failover must answer no later than the lone #0 (+ LATE_MS of real-timer noise).
const P = "https://primary.example.com/";
const F = "https://fallback.example.com/";
const LATE_MS = 100;
const HOLD_MS = 9_000;
const KEEPER = new Set(["getBalance", "sendTransaction"]);
const rpc = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
/** The reply with the request's own id (web3.js checks it is a string and matches). */
const withId = async (res: Response, id: unknown): Promise<Response> => {
  if (res.status !== 200) return res;
  const j = (await res.json()) as Record<string, unknown>;
  return new Response(JSON.stringify({ ...j, id }), { status: 200, headers: res.headers });
};
const tooMany = (retryAfter: string) => new Response("Too many requests for a specific RPC call", { status: 429, headers: { "retry-after": retryAfter } });
const never = () => new Promise<Response>(() => undefined);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const result = (m: string) => rpc(m === "sendTransaction" ? "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW" : { context: { slot: 500_000_000 }, value: 1 });
/** `ep` answers the keeper's own requests (getBalance / sendTransaction) and, when it wants, #0's probes (`probe` true); null = a normal answer. */
type Ep = (url: string, m: string, probe: boolean) => Promise<Response> | Response | null;
function mk(urls: string[], ep: Ep, opts: { slotCheckIntervalMs?: number } = {}) {
  let armed = false;
  const base: FetchLike = async (input, init) => {
    const url = String(input);
    const { method: m, id } = JSON.parse(String(init?.body)) as { method: string; id: unknown };
    const r = armed ? await ep(url, m, !KEEPER.has(m)) : null;
    if (r) return withId(r, id);
    if (m === "getGenesisHash") return withId(rpc(GENESIS_HASH.devnet), id);
    if (m === "getSlot") return withId(rpc(500_000_000), id);
    if (m === "getBlockTime") return withId(rpc(Math.floor(Date.now() / 1000) - 8), id);
    if (m === "getRecentPerformanceSamples") return withId(rpc([{ numSlots: 150, numTransactions: 1, samplePeriodSecs: 60, slot: 1 }]), id);
    return withId(result(m), id);
  };
  const f = new RpcFailover({ cluster: "devnet", urls, base, log: () => undefined, rateLimitJitterMs: 25, ...opts });
  const conn = new Connection(P, { commitment: "confirmed", fetch: f.fetch });
  return {
    f,
    conn,
    /** vet every endpoint with healthy answers, then hand the transport to `ep` */
    async arm() {
      await f.fetch(P, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: ["x"] }) });
      if (urls.length > 1) await f.fanoutEndpoints();
      armed = true;
    },
  };
}
const KEY = new PublicKey("11111111111111111111111111111111");
const read = (conn: Connection) => conn.getBalance(KEY);
const send = (conn: Connection) => conn.sendRawTransaction(Buffer.alloc(64, 1), { skipPreflight: true });
/** ms until the web3.js call resolves, or Infinity when it rejects or is held past HOLD_MS. */
async function servedIn(p: Promise<unknown>): Promise<number> {
  const t = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const r = await Promise.race([p.then(() => Date.now() - t, () => Infinity), new Promise<number>((res) => (timer = setTimeout(() => res(Infinity), HOLD_MS)))]);
  clearTimeout(timer);
  return r;
}
/** Runs the same scenario with a lone #0 and with #0 + F, at the same time. */
async function both(scn: (urls: string[]) => Promise<number>): Promise<{ lone: number; fo: number }> {
  const [lone, fo] = await Promise.all([scn([P]), scn([P, F])]);
  return { lone, fo };
}
const quiet = async <T,>(fn: () => Promise<T>): Promise<T> => {
  const ce = console.error;
  console.error = () => undefined; // web3.js prints "Server responded with 429 ... Retrying" for each retry
  try {
    return await fn();
  } finally {
    console.error = ce;
  }
};
const noLater = (r: { lone: number; fo: number }, what: string) => {
  assert.ok(Number.isFinite(r.lone), `${what}: a lone #0 (+ web3.js retry) serves it`);
  assert.ok(r.fo <= r.lone + LATE_MS, `${what}: failover answered after ${r.fo} ms, a lone #0 after ${r.lone} ms`);
};

describe("548r19 #0's own 429 on any pass: a fallback never holds a request a lone #0 (+ web3.js retry) serves (D12 timing, real timers)", () => {
  for (const [kind, fb] of [
    ["read", "hangs"],
    ["send", "hangs"],
    ["read", "answers after 5 s"],
    ["send", "answers after 5 s"],
  ] as const) {
    it(`r18 attacker PoC: #0 answers 429 to the ${kind} AND to its own retry; the fallback ${fb}`, { timeout: 30_000 }, async () => {
      const r = await quiet(() =>
        both(async (urls) => {
          let p0n = 0;
          const { conn, arm } = mk(urls, (url, m, probe) => {
            if (probe) return null;
            if (url === P && p0n++ < 2) return tooMany("1");
            if (url === F) return fb === "hangs" ? never() : sleep(5_000).then(() => result(m));
            return null;
          });
          await arm();
          return servedIn(kind === "read" ? read(conn) : send(conn));
        }),
      );
      noLater(r, `${kind}, fallback ${fb}`);
    });
  }

  it("#0's own 429 with a cooldown longer than the failover waits (3.4 s) that the caller's retry waits out: a hanging fallback does not hold the read", { timeout: 30_000 }, async () => {
    const r = await quiet(() =>
      both(async (urls) => {
        let p0n = 0;
        const { conn, arm } = mk(urls, (url, _m, probe) => {
          if (probe) return null;
          if (url === P && p0n++ === 0) return tooMany("3.4");
          if (url === F) return never();
          return null;
        });
        await arm();
        return servedIn(read(conn));
      }),
    );
    noLater(r, "read, #0 cooldown 3.4 s");
  });

  it("a send that finds #0 cooling AGAIN on its retry pass (a concurrent read's later 429 stretched #0's cooldown) is not held by a hanging fallback", { timeout: 30_000 }, async () => {
    const r = await quiet(() =>
      both(async (urls) => {
        let p0Sends = 0;
        let p0Reads = 0;
        const { conn, arm } = mk(urls, (url, m, probe) => {
          if (probe) return null;
          if (url === P && m === "sendTransaction" && p0Sends++ === 0) return tooMany("1"); // the send: #0 429 at t=0, its cooldown to t=1000
          if (url === P && m === "getBalance" && p0Reads++ === 0) return sleep(100).then(() => tooMany("2")); // the read's 429 at t=100: #0 cooling to t=2100
          if (url === F) return never();
          return null;
        });
        await arm();
        const other = read(conn).catch(() => undefined); // issued with the send, reaches #0 before #0 cools
        const t = await servedIn(send(conn)); // its retry pass at t=1000 finds #0 cooling to t=2100 with #0's own 429 in hand
        await Promise.race([other, sleep(HOLD_MS)]);
        return t;
      }),
    );
    noLater(r, "send, #0 cooling again on the retry pass");
  });

  it("#0's own PROBE 429 when the read vets #0 inline (first pass) bounds the fallback like #0's own 429", { timeout: 30_000 }, async () => {
    const r = await quiet(() =>
      both(async (urls) => {
        let slot429 = 0;
        const { conn, arm } = mk(
          urls,
          (url, m, probe) => {
            if (url === P && probe && m === "getSlot" && slot429++ === 0) return tooMany("2");
            if (url === F && !probe) return never();
            return null;
          },
          { slotCheckIntervalMs: 300 },
        );
        await arm();
        await sleep(400); // #0's vet is due again: the read vets #0 inline
        return servedIn(read(conn));
      }),
    );
    noLater(r, "read, #0's probe 429 on the first pass");
  });

  it("#0's own PROBE 429 when the send's retry pass vets #0 inline hands #0's 429 back at once (a hanging fallback does not hold it)", { timeout: 30_000 }, async () => {
    const r = await quiet(() =>
      both(async (urls) => {
        let p0n = 0;
        let slot429 = 0;
        const { conn, arm } = mk(
          urls,
          (url, m, probe) => {
            if (url === P && !probe && p0n++ === 0) return tooMany("1");
            if (url === P && probe && m === "getSlot" && p0n > 0 && slot429++ === 0) return tooMany("2");
            if (url === F && !probe) return never();
            return null;
          },
          { slotCheckIntervalMs: 300 },
        );
        await arm();
        await sleep(400);
        return servedIn(send(conn));
      }),
    );
    noLater(r, "send, #0's probe 429 on the retry pass");
  });

  it("#0's own long 429 (10 s) while the fallback is cooling from a short 429 of its own: #0's 429 goes back at once, with no wait for the fallback's cooldown", { timeout: 30_000 }, async () => {
    // one fetch, no web3.js loop: a lone #0 returns this 429 at once (and its caller's retry then fails: 9.5 s left); the failover must not hold it
    const r = await both(async (urls) => {
      let p0n = 0;
      let fbSlot429 = false;
      const { f, arm } = mk(
        urls,
        (url, m, probe) => {
          if (url === F && probe && m === "getSlot" && fbSlot429) return tooMany("1"); // F's vet probe 429: F cooling 2 s (markDown -> markRateLimited)
          if (url === P && !probe && p0n++ === 0) return tooMany("10");
          return null;
        },
        { slotCheckIntervalMs: 300 },
      );
      await arm();
      await sleep(400);
      fbSlot429 = true;
      await f.fanoutEndpoints(); // vets F (due): its probe answers 429
      fbSlot429 = false;
      const t = Date.now();
      const res = await f.fetch(P, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: "a", method: "getBalance", params: ["x"] }) });
      assert.equal(res.status, 429, "#0's own 429 is what comes back");
      return Date.now() - t;
    });
    assert.ok(r.fo <= r.lone + LATE_MS, `failover returned #0's 429 after ${r.fo} ms, a lone #0 after ${r.lone} ms`);
  });

  it("liveness kept: in a 429 storm on #0 (every call 429s), a fallback whose last vet is stale serves the caller's retry (vetted in the background)", { timeout: 30_000 }, async () => {
    const r = await quiet(() =>
      both(async (urls) => {
        // a vet stays fresh for 3 s here (production: slotCheckIntervalMs 10 s); web3.js's retry comes ~2.5 s after the first try
        const { conn, arm } = mk(urls, (url, _m, probe) => (url === P && !probe ? tooMany("2") : null), { slotCheckIntervalMs: 3_000 });
        await arm();
        await sleep(3_100); // the fallback's vet is stale: it may not serve inside #0's window without one
        return servedIn(read(conn));
      }),
    );
    assert.equal(r.lone, Infinity, "a lone #0 fails (every try 429s)");
    assert.ok(r.fo < 3_500, `failover served the read after ${r.fo} ms`);
  });

  it("trade-off kept: #0's own long 429 (10 s): the lone #0 fails; the failover still rescues the read through a healthy fallback (on web3.js's retry)", { timeout: 30_000 }, async () => {
    const r = await quiet(() =>
      both(async (urls) => {
        let p0n = 0;
        const { conn, arm } = mk(urls, (url, _m, probe) => {
          if (probe) return null;
          if (url === P && p0n++ === 0) return tooMany("10");
          return null;
        });
        await arm();
        return servedIn(read(conn));
      }),
    );
    assert.equal(r.lone, Infinity, "a lone #0 fails (web3.js retry finds a 9.5 s cooldown: rpc-degraded)");
    assert.ok(r.fo < 1_500, `failover rescued the read after ${r.fo} ms`);
  });
});
