/**
 * bench-fastpath-scale.ts — the REAL scripts/lean-fastpath.ts process against an in-memory chain served over HTTP, with N already-served markets and a per-call RPC latency:
 * launch -> activate -> time until the market is in relay.json (N_LAUNCH sequential launches), and the number of RPC calls the fast path made while idle.
 *   tsx scripts/bench-fastpath-scale.ts [--markets 1000] [--launches 20] [--latency-ms 80]      (no network, no chain: a test bench)
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FakeChain, newIds, serveRpc } from "../src/lean/fastpath-test-helpers.ts";
import { GENESIS_HASH } from "../src/rpc-failover.ts";
import { relayEntry } from "../src/lean/discover.ts";

const arg = (n: string, d: string) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const N = Number(arg("--markets", "1000")), L = Number(arg("--launches", "20")), LAT = Number(arg("--latency-ms", "80"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function main() {
  const ids = newIds(), chain = new FakeChain(ids), srv = await serveRpc(chain), dir = fs.mkdtempSync(path.join(os.tmpdir(), "fp-bench-")), run = path.join(dir, "run"); fs.mkdirSync(run);
  const ms = Array.from({ length: N }, () => chain.launch({ verified: 2 }));
  fs.writeFileSync(path.join(run, "relay.json"), JSON.stringify({ program: ids.relayProgram.toBase58(), markets: ms.map((m) => relayEntry(m.market, m.relay)).sort((a, b) => (a.market < b.market ? -1 : 1)) }));
  const stackFile = path.join(dir, "stack.json");
  fs.writeFileSync(stackFile, JSON.stringify(chain.stackManifest({ network: "devnet", genesisHash: GENESIS_HASH.devnet })));
  for (const m of ["getMultipleAccounts", "getProgramAccounts", "getSlot"]) chain.delayMs[m] = LAT;
  const child = spawn(process.execPath, ["--import", "tsx/esm", "scripts/lean-fastpath.ts", "--stack", stackFile, "--out", run], { cwd: path.join(path.dirname(new URL(import.meta.url).pathname), ".."), stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LEAN_CLUSTER: "devnet", LEAN_RPC_URL: srv.url, LEAN_RPC_FALLBACKS: "off", LEAN_FASTPATH_MS: "2000", LEAN_DISCOVER_MAX: String(N + 100) } });
  let out = ""; child.stdout!.on("data", (c) => (out += c)); child.stderr!.on("data", (c) => (out += c));
  const served = (m: string) => { try { return JSON.parse(fs.readFileSync(path.join(run, "relay.json"), "utf8")).markets.some((x: { market: string }) => x.market === m); } catch { return false; } };
  try {
    while (!fs.existsSync(path.join(run, "fastpath-health.json"))) await sleep(100);   // first tick done (the first-run rescan of N records)
    await sleep(3000); chain.calls.length = 0; await sleep(10_000);
    const idle = chain.calls.length, idleMs = 10_000;
    const dts: number[] = [];
    for (let i = 0; i < L; i++) {
      const t0 = Date.now(), m = chain.launch({ verified: 2 });
      const end = t0 + 30_000; while (Date.now() < end && !served(m.market.toBase58())) await sleep(10);
      dts.push(served(m.market.toBase58()) ? Date.now() - t0 : -1);
      await sleep(1000 + (i % 4) * 700);
    }
    const ok = dts.filter((x) => x >= 0).sort((a, b) => a - b), q = (p: number) => ok[Math.min(ok.length - 1, Math.round(p * (ok.length - 1)))];
    console.log(JSON.stringify({ markets: N, launches: L, served: ok.length, latencyMsPerRpcCall: LAT, idleRpcCallsPer10s: idle, idleCallsPerSec: idle / (idleMs / 1000), launch_to_served_ms: { p50: q(0.5), p90: q(0.9), p99: q(0.99), max: ok[ok.length - 1] } }));
  } finally { child.kill("SIGTERM"); await sleep(500); await srv.close(); if (!out.includes("FASTPATH start")) console.error(out.slice(-500)); }
}
main().catch((e) => { console.error(e); process.exit(1); });
