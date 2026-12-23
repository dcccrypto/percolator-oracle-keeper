/**
 * lean-fastpath.ts — serve a new Lean market within seconds of its launch (the full discover pass takes minutes; a market goes stale after maxStaleness slots).
 *
 *   tsx scripts/lean-fastpath.ts --stack <public stack manifest json> --out <run dir>          (loops; SIGTERM stops it)
 *   tsx scripts/lean-fastpath.ts --stack ... --out ... --once                                   (one tick, for tests / drills)
 *   env: LEAN_RPC_URL (required), LEAN_RPC_FALLBACKS (comma list), LEAN_DISCOVER_MAX (cap, default 40: the same as the full pass),
 *        LEAN_FASTPATH_MS (poll, default 2000), LEAN_FASTPATH=0 (the service does not start it)
 *
 * Read-only on chain; appends admitted markets to <out>/relay.json (see src/lean/fastpath.ts). The full pass (scripts/lean-discover.ts) stays the safety net.
 * Exit 2 = bad input. The loop never exits on RPC trouble: it backs off (1 s doubling to 30 s) and retries from the same cursor.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Connection, PublicKey } from "@solana/web3.js";
import { deployedProgramId } from "../src/lean/discover.js";
import { FastPath, type FastConn } from "../src/lean/fastpath.ts";
import { maskUrls, normalizeLeanCluster, resolveStackCluster } from "../src/lean/mainnet-guard.ts";
import { GENESIS_HASH } from "../src/rpc-failover.ts";
import { putJson } from "../src/lean/runlock.ts";
import { servicePins } from "../src/lean/user-market.ts";

const arg = (n: string) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const need = (v: string | undefined, what: string) => { if (!v) { console.error(`${what} is required`); process.exit(2); } return v; };
const mask = (t: string) => maskUrls(t, normalizeLeanCluster(process.env.LEAN_CLUSTER) === "mainnet");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const ts = () => new Date().toISOString();

async function main() {
  const stack = JSON.parse(fs.readFileSync(need(arg("--stack"), "--stack"), "utf8"));
  const outDir = need(arg("--out"), "--out"), once = process.argv.includes("--once");
  const rpc = need(process.env.LEAN_RPC_URL, "LEAN_RPC_URL");
  const max = Number(process.env.LEAN_DISCOVER_MAX ?? 40), pollMs = Number(process.env.LEAN_FASTPATH_MS ?? 2000);
  if (!Number.isInteger(max) || max <= 0) { console.error("LEAN_DISCOVER_MAX must be a positive integer"); process.exit(2); }
  if (!Number.isFinite(pollMs) || pollMs < 250) { console.error("LEAN_FASTPATH_MS must be a number >= 250"); process.exit(2); }
  const cluster = resolveStackCluster(stack, process.env);
  const pins = servicePins(stack, process.env), userMax = Number(process.env.LEAN_USER_MARKETS_MAX ?? 200);
  if (pins && (!Number.isInteger(userMax) || userMax <= 0)) { console.error("LEAN_USER_MARKETS_MAX must be a positive integer"); process.exit(2); }
  deployedProgramId(stack, "feed_relay");
  const s1 = stack.singletons ?? {};
  const cfgs = [s1.launcherCfg, s1.launcherCfgDelay300].filter((x: unknown): x is string => typeof x === "string").map((x) => new PublicKey(x));
  if (!cfgs.length) { console.error("the stack manifest names no launcher cfg (singletons.launcherCfg)"); process.exit(2); }
  const owner = stack.protocolOwner ? String(stack.protocolOwner) : "";
  if (!owner) { console.error("the stack manifest names no protocolOwner: refusing (the relay guardian check needs it)"); process.exit(2); }
  const urls = [rpc, ...(process.env.LEAN_RPC_FALLBACKS ?? "").split(",").map((s) => s.trim()).filter((s) => s && s !== "off")];
  // our own backoff owns 429s (web3.js would sleep and retry inside one call); each endpoint's genesis is checked once before it is trusted
  const conns = urls.map((u) => ({ conn: new Connection(u, { commitment: "confirmed", disableRetryOnRateLimit: true }), checked: false }));
  let cur = 0, lastPrimaryTry = 0;
  const failover = async <T>(f: (c: Connection) => Promise<T>): Promise<T> => {
    let last: unknown;
    if (cur !== 0 && Date.now() - lastPrimaryTry > 60_000) { cur = 0; lastPrimaryTry = Date.now(); } // come back to the primary once a minute
    for (let n = 0; n < conns.length; n++) {
      const i = (cur + n) % conns.length, e = conns[i];
      try {
        if (!e.checked) {
          const g = await e.conn.getGenesisHash();
          if (cluster !== "local" && g !== GENESIS_HASH[cluster]) throw new Error(`an endpoint is not ${cluster}`);
          if (stack.genesisHash && g !== stack.genesisHash) throw new Error("genesis hash differs from the stack manifest");
          e.checked = true;
        }
        const r = await f(e.conn); cur = i; return r;
      } catch (err) { last = err; }
    }
    throw last;
  };
  const conn: FastConn = {
    getMultipleAccountsInfo: (k, c) => failover((x) => x.getMultipleAccountsInfo(k, c)),
    getProgramAccounts: (p, c) => failover((x) => x.getProgramAccounts(p, c as never) as never),
    getSlot: (c) => failover((x) => x.getSlot(c)),
  };
  fs.mkdirSync(outDir, { recursive: true });
  const fp = new FastPath({
    conn, outDir, log: (l) => console.log(`${ts()} ${mask(l)}`),
    stack: { percolator: new PublicKey(stack.programs.percolator.id), relayProgram: new PublicKey(stack.programs.feed_relay.id), dex: new PublicKey(stack.dex), launcher: new PublicKey(stack.programs.launcher.id), cfgs, protocolOwner: owner, max, ...(pins ? { user: { pins, max: userMax } } : {}) },
  });
  let stop = false, backoff = 0, ok = 0, errors = 0, admittedTotal = 0, lastErr = "", lastHealth = 0;
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { stop = true; });
  console.log(`${ts()} FASTPATH start: poll ${pollMs} ms, ${cfgs.length} launcher cfg(s), cap ${max}, ${urls.length} endpoint(s)`);
  do {
    const t0 = Date.now();
    try {
      const r = await fp.tick();
      ok = Date.now(); backoff = 0; admittedTotal += r.admitted.length;
      if (r.scanned || r.admitted.length) console.log(`${ts()} FASTPATH tick: scanned ${r.scanned}, admitted ${r.admitted.length}, pending ${r.pending}, rpc reads ${r.reads}, ${Date.now() - t0} ms`);
    } catch (e) {
      errors++; lastErr = mask(String((e as Error)?.message ?? e)).slice(0, 160); backoff = backoff ? Math.min(30_000, backoff * 2) : 1_000;
      console.error(`${ts()} FASTPATH tick failed (${lastErr}); retrying in ${backoff} ms from the same cursor`);
      if (once) { process.exit(3); }
    }
    // lean-health.sh reads this: a file older than 60 s = the fast path is not running (new markets then wait for the next full pass). Written every 10 s, at once after a failure.
    if (Date.now() - lastHealth >= 10_000 || backoff) { lastHealth = Date.now(); try { putJson(path.join(outDir, "fastpath-health.json"), { ts: Date.now(), lastOkMs: ok, errors, lastErr, pending: fp.pendingCount(), admittedTotal, pollMs }); } catch { /* health is best effort */ } }
    if (once) break;
    // sleep in short steps so a signal stops the loop quickly
    const until = Date.now() + Math.max(pollMs, backoff);
    while (!stop && Date.now() < until) await sleep(Math.min(250, until - Date.now()));
  } while (!stop);
}
main().catch((e) => { console.error(`FASTPATH FATAL ${mask(String(e?.message ?? e)).slice(0, 300)}`); process.exit(2); });
