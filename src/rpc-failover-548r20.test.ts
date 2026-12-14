import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Connection, PublicKey } from "@solana/web3.js";
import { GENESIS_HASH, RpcFailover, type FetchLike } from "./rpc-failover.ts";
import { genTWorld, runT } from "./rpc-failover-548r18.timing.ts";
import { probe429World } from "./rpc-failover-548r19.timing.ts";

// 548r20 (council keeper548-r19). Each case runs a lone #0 and #0 + one fallback at the same time with the real web3.js Connection as the caller
// (its default 429 retry: 500 ms doubling, 5 tries), production defaults and real timers; the failover must answer no later than the lone #0
// (+ LATE_MS of real-timer noise).
//  F1  boot: #0 is unverified and its own vet probe answers a transient 429 (attacker PoC seats/attacker/zz-att-r19-boot.mts).
//  F3  a probe's 429 gives the cooldown its Retry-After asks for (it was a fixed 2 s), as #0's 429 to a keeper request does.
//  F4  a fallback's flow (a background vet inside #0's retry window, its chain-speed refresh) never asks #0 while #0 is cooling down.
const P = "https://primary.example.com/";
const F = "https://fallback.example.com/";
const LATE_MS = 100;
const HOLD_MS = 9_000;
const KEEPER = new Set(["getBalance", "sendTransaction"]);
const rpc = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
const withId = async (res: Response, id: unknown): Promise<Response> => {
  if (res.status !== 200) return res;
  const j = (await res.json()) as Record<string, unknown>;
  return new Response(JSON.stringify({ ...j, id }), { status: 200, headers: res.headers });
};
const tooMany = (retryAfter: string | null) =>
  new Response("Too many requests for a specific RPC call", { status: 429, headers: retryAfter === null ? undefined : { "retry-after": retryAfter } });
const never = () => new Promise<Response>(() => undefined);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const result = (m: string) => rpc(m === "sendTransaction" ? "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW" : { context: { slot: 500_000_000 }, value: 1 });
/** `ep` may answer any call (keeper request or the failover's own probe); null = a normal answer. `calls` logs every call that reached an endpoint. */
type Ep = (url: string, m: string, probe: boolean) => Promise<Response | null> | Response | null;
function mk(urls: string[], ep: Ep, opts: Partial<ConstructorParameters<typeof RpcFailover>[0]> = {}) {
  const calls: Array<{ url: string; m: string; probe: boolean; at: number }> = [];
  const base: FetchLike = async (input, init) => {
    const url = String(input);
    const { method: m, id } = JSON.parse(String(init?.body)) as { method: string; id: unknown };
    calls.push({ url, m, probe: !KEEPER.has(m), at: Date.now() });
    const r = await ep(url, m, !KEEPER.has(m));
    if (r) return withId(r, id);
    if (m === "getGenesisHash") return withId(rpc(GENESIS_HASH.devnet), id);
    if (m === "getSlot") return withId(rpc(500_000_000), id);
    if (m === "getBlockTime") return withId(rpc(Math.floor(Date.now() / 1000) - 8), id);
    if (m === "getRecentPerformanceSamples") return withId(rpc([{ numSlots: 150, numTransactions: 1, samplePeriodSecs: 60, slot: 1 }]), id);
    return withId(result(m), id);
  };
  const f = new RpcFailover({ cluster: "devnet", urls, base, log: () => undefined, rateLimitJitterMs: 25, ...opts });
  const conn = new Connection(P, { commitment: "confirmed", fetch: f.fetch });
  return { f, conn, calls };
}
const KEY = new PublicKey("11111111111111111111111111111111");
const read = (conn: Connection) => conn.getBalance(KEY);
const send = (conn: Connection) => conn.sendRawTransaction(Buffer.alloc(64, 1), { skipPreflight: true });
const plain = (f: RpcFailover, m = "getBalance") => f.fetch(P, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: "w", method: m, params: ["x"] }) });
async function servedIn(p: Promise<unknown>): Promise<number> {
  const t = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const r = await Promise.race([p.then(() => Date.now() - t, () => Infinity), new Promise<number>((res) => (timer = setTimeout(() => res(Infinity), HOLD_MS)))]);
  clearTimeout(timer);
  return r;
}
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
const fbKeeper = (mode: "hangs" | "HTTP 500" | "network error", m: string): Promise<Response> | Response => {
  if (mode === "hangs") return never();
  if (mode === "HTTP 500") return new Response("Internal server error", { status: 500 });
  return Promise.reject(new TypeError("fetch failed")).then(() => result(m));
};

describe("548r20 F1 boot: #0 unverified, its own vet probe answers a transient 429: the fallback never holds what a lone #0 serves", () => {
  for (const kind of ["read", "send"] as const) {
    for (const mode of ["hangs", "HTTP 500", "network error"] as const) {
      it(`attacker PoC (council r19 #1): ${kind} at boot, #0's genesis probe 429s once (no Retry-After), the fallback ${mode}`, { timeout: 30_000 }, async () => {
        const r = await quiet(() =>
          both(async (urls) => {
            let p0probe429 = 1;
            const { conn } = mk(urls, (url, m, probe) => {
              if (url === P && probe && m === "getGenesisHash" && p0probe429-- > 0) return tooMany(null);
              if (url === F && !probe) return fbKeeper(mode, m);
              return null;
            });
            return servedIn(kind === "read" ? read(conn) : send(conn));
          }),
        );
        noLater(r, `${kind} at boot, fallback ${mode}`);
      });
    }
  }
  it("boot, a concurrent read and send: #0's genesis probe 429s (Retry-After 1); neither waits for the hanging fallback", { timeout: 30_000 }, async () => {
    const r = await quiet(() =>
      both(async (urls) => {
        let p0probe429 = 1;
        const { conn } = mk(urls, (url, m, probe) => {
          if (url === P && probe && m === "getGenesisHash" && p0probe429-- > 0) return tooMany("1");
          if (url === F && !probe) return never();
          return null;
        });
        const [a, b] = await Promise.all([servedIn(read(conn)), servedIn(send(conn))]);
        return Math.max(a, b);
      }),
    );
    noLater(r, "read + send at boot");
  });
});

describe("548r20 F1 class: a #0 that is unverified only because its vet probes got transient 429s (no evidence against it) is tried first while a fallback is active", () => {
  it("boot: #0's probes 429 for 2.5 s, the fallback rescues the first read (and becomes active); then the fallback hangs: the next read goes to #0 first, as a lone #0 serves it (acf20a9: held by the fallback)", { timeout: 30_000 }, async () => {
    const r = await quiet(() =>
      both(async (urls) => {
        const until = Date.now() + 2_500;
        let fbHangs = false;
        const { conn } = mk(urls, (url, _m, probe) => {
          if (url === P && probe && Date.now() < until) return tooMany("1");
          if (url === F && !probe && fbHangs) return never();
          return null;
        });
        await servedIn(read(conn)); // a lone #0 may fail this one; the failover rescues it through F
        await sleep(Math.max(0, until - Date.now()) + 200);
        fbHangs = true;
        return servedIn(read(conn));
      }),
    );
    noLater(r, "read after a boot rescue, fallback hangs");
  });
});

describe("548r20 F3: a probe's transient 429 gives the cooldown its Retry-After asks for, as #0's 429 to a keeper request does", () => {
  it("#0's vet probe 429 with Retry-After 1: #0 is retried after ~1 s (it was a fixed 2 s)", { timeout: 30_000 }, async () => {
    const r = await quiet(() =>
      both(async (urls) => {
        let slot429 = 0;
        const { conn, f } = mk(urls, (url, m, probe) => (url === P && probe && m === "getSlot" && slot429 > 0 && slot429-- > 0 ? tooMany("1") : null), { slotCheckIntervalMs: 300 });
        await plain(f); // vet #0 (and the fallback) with healthy answers
        await sleep(400); // #0's vet is due again: the read vets #0 inline
        slot429 = 1;
        return servedIn(read(conn));
      }),
    );
    noLater(r, "read, #0's probe 429 Retry-After 1");
    assert.ok(r.lone < 1_600, `a lone #0 is retried when its Retry-After (1 s) ends: served after ${r.lone} ms`);
  });
  it("#0 keeps answering its probes 429 for the 3 s its Retry-After names: #0 is retried at 3 s and serves (with a 2 s cooldown it was asked inside the window and the read failed)", { timeout: 30_000 }, async () => {
    const r = await quiet(() =>
      both(async (urls) => {
        let until = 0;
        const { conn, f } = mk(
          urls,
          (url, m, probe) => {
            if (url === P && probe && m === "getSlot" && until === -1) until = Date.now() + 3_000;
            if (url === P && probe && Date.now() < until) return tooMany("3");
            if (url === F && !probe) return never();
            return null;
          },
          { slotCheckIntervalMs: 300 },
        );
        await plain(f);
        await sleep(400);
        until = -1;
        return servedIn(read(conn));
      }),
    );
    noLater(r, "read, #0's probe 429 Retry-After 3");
  });
});

describe("548r20 F3 class: #0's own vet-probe 429 to a request is #0's 429 to that request (a rescue moves when #0 is vetted, so one 429 lands on the probe in one world and on the request in the other)", () => {
  it("#0's vet probe 429s on the first pass AND on the retry pass: #0's 429 goes back to web3.js, whose retry is served; a hanging fallback does not hold it (acf20a9: a lone #0 threw rpc-degraded)", { timeout: 30_000 }, async () => {
    const r = await quiet(() =>
      both(async (urls) => {
        let slot429 = 0;
        const { conn, f } = mk(urls, (url, m, probe) => {
          if (url === P && probe && m === "getSlot" && slot429 > 0 && slot429-- > 0) return tooMany("1");
          if (url === F && !probe) return never();
          return null;
        }, { slotCheckIntervalMs: 300 });
        await plain(f);
        await sleep(400);
        slot429 = 2;
        return servedIn(read(conn));
      }),
    );
    noLater(r, "read, #0's probe 429 on both passes");
  });
  it("#0's vet probe 429 with Retry-After 5 (longer than the failover waits): one fetch returns #0's 429 at once, and a hanging fallback does not hold it (acf20a9: a lone #0 threw rpc-degraded, the failover hung)", { timeout: 30_000 }, async () => {
    const r = await both(async (urls) => {
      let until = 0; // #0 answers everything 429 for the 5 s its Retry-After names
      const { f } = mk(urls, (url, m, probe) => {
        if (url === P && probe && m === "getSlot" && until === -1) until = Date.now() + 5_000;
        if (url === P && Date.now() < until) return tooMany("5");
        if (url === F && !probe) return never();
        return null;
      }, { slotCheckIntervalMs: 300 });
      await plain(f);
      await sleep(400);
      until = -1;
      const t = Date.now();
      const res = await Promise.race([plain(f).then((x) => x.status, () => -1), sleep(HOLD_MS).then(() => -2)]);
      assert.equal(res, 429, `${urls.length === 1 ? "lone" : "failover"}: #0's own 429 comes back (got ${res}; -1 = threw, -2 = held)`);
      return Date.now() - t;
    });
    assert.ok(r.fo <= r.lone + LATE_MS, `failover returned #0's 429 after ${r.fo} ms, a lone #0 after ${r.lone} ms`);
  });
});

describe("548r20 guards (plants RK6, RK2: the property's worlds do not reach them)", () => {
  it("RK6: a fallback's flow reading #0 that answers 429 does not cool #0 (#0 is judged by its own vet): the next read goes to #0 at once", { timeout: 30_000 }, async () => {
    const r = await both(async (urls) => {
      let peer429 = urls.length > 1 ? 1 : 0;
      const { f, calls } = mk(urls, (url, m, probe) => (url === P && probe && m === "getSlot" && peer429-- > 0 ? tooMany("2") : null));
      if (urls.length > 1) await f.fanoutEndpoints(); // vets F first (no floor yet): its first baseline reads #0's slot as a peer, which answers 429
      const t = Date.now();
      const res = await plain(f);
      assert.equal(res.status, 200);
      assert.ok(calls.some((c) => c.url === P && c.m === "getBalance"), "#0 served the read");
      return Date.now() - t;
    });
    assert.ok(r.fo <= r.lone + LATE_MS, `failover served after ${r.fo} ms, a lone #0 after ${r.lone} ms`);
  });
  it("RK2: #0's vet asks #0 nothing more when fallbacks exist (each of #0's probes takes 150 ms here)", { timeout: 30_000 }, async () => {
    const r = await both(async (urls) => {
      const { f } = mk(urls, (url, _m, probe) => (url === P && probe ? sleep(150).then(() => null) : null), { slotCheckIntervalMs: 300 });
      await plain(f);
      await sleep(400);
      await plain(f); // (a lone #0 measures the chain speed on this vet: it had no peer at boot)
      await sleep(400); // #0's vet is due again; neither world measures the chain speed now
      const t = Date.now();
      await plain(f);
      return Date.now() - t;
    });
    assert.ok(r.fo <= r.lone + LATE_MS, `failover served after ${r.fo} ms, a lone #0 after ${r.lone} ms`);
  });
});

describe("548r20 F4: a fallback's flow never asks #0 while #0 is cooling down from its own transient 429", () => {
  it("a fallback vetted in the background inside #0's retry window refreshes the chain speed without asking #0 (council r19 #4: the peer pick)", { timeout: 30_000 }, async () => {
    let cool: { from: number; to: number; seq: number } | null = null;
    let p0n = 0;
    const { f, calls } = mk(
      [P, F],
      (url, _m, probe) => {
        if (url === P && !probe && p0n++ === 1) {
          cool = { from: Date.now(), to: Date.now() + 2_000, seq: calls.length - 1 };
          return tooMany("2");
        }
        return null;
      },
      { rateRefreshMs: 200 },
    );
    await plain(f); // boot: #0's first vet (F probed as a peer, not vetted), the chain speed measured, #0 serves
    await sleep(300); // the chain-speed measurement is due again; #0's own vet is not (10 s)
    const res = await plain(f); // #0 answers 429 (Retry-After 2); F (never vetted) is vetted in the background inside #0's window
    await sleep(2_300);
    assert.ok(cool !== null, "#0 answered the 429");
    const c0 = cool as { from: number; to: number; seq: number };
    const inWindow = calls.filter((c, i) => i > c0.seq && c.url === P && c.at < c0.to - 20);
    assert.deepEqual(inWindow.map((c) => c.m), [], `#0 was asked while cooling (${inWindow.map((c) => `${c.m} at +${c.at - c0.from} ms`).join(", ")})`);
    assert.ok(calls.some((c, i) => i > c0.seq && c.url === F && c.probe && c.at < c0.to), "the fallback was vetted inside #0's window (the path is reached)");
    assert.ok([200, 429].includes(res.status));
  });
});

describe("548r20 F3 regression: seed 20261283 (council r19 #3), request r10 (a blockhash): no later than a lone #0", () => {
  it("r10 blockhash: failover within 5 ms of the lone #0 (acf20a9: lone 13352 ms, failover 14267 ms)", async () => {
    const w = genTWorld(20261283);
    const opts = { caller: "web3" as const, probe429: probe429World(w.seed), lat429: true };
    const lone = await runT(w, false, undefined, undefined, opts);
    const fo = await runT(w, true, undefined, undefined, opts);
    const a = lone.obs[10];
    const b = fo.obs[10];
    assert.equal(a.kind, "blockhash");
    assert.ok(a.ok && a.doneAt !== null, "a lone #0 serves r10");
    assert.ok(b.ok && b.doneAt !== null && b.doneAt - b.at <= a.doneAt - a.at + 5, `r10: lone ${a.doneAt - a.at} ms (done t=${a.doneAt}), failover ${b.doneAt === null ? "HELD" : b.doneAt - b.at} ms (${b.outcome})`);
  });
});
