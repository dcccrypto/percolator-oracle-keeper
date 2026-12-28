/**
 * Rule-based verification tests for keeper-kit (#647 second repair):
 *   (a) secrets: never print/store user input; existing valid key or kit default only;
 *       host-only node addresses; node answers never printed (kind only); no CLI filenames except existing;
 *       README takes nodes from file or prompt, not CLI.
 *   (b) cluster: genesis re-checked before each send, within a minute, and after every node change;
 *       not devnet = stop, no key used.
 *   (c) purse: stops sending below stated 1h floor; unread balance is not full;
 *       hard daily spend ceiling across fees, rent, starts, restarts persisted in a file.
 *   (d) one key, one keeper: lock refuses second copy and stops it; no EEXIST race on empty HOME.
 *   (e) step 1 of README ends by itself; every command works from any empty folder; README stays one screen.
 *   Property test: 300 random secrets across CLI, env, files, and node answers — none in any output or file.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import bs58 from "bs58";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import {
  ATA_RENT_LAMPORTS,
  DEVNET_GENESIS,
  KitRefusalError,
  MAINNET_GENESIS,
  PersistentPurse,
  SpendLedger,
  createKitGuardedConnection,
  defaultKeyPath,
  estimateDailyCost,
  estimateTxCostLamports,
  loadKitManifest,
  parseKitArgs,
  runKeeperKit,
} from "./kit.ts";
import { Nodes, realClock } from "../saver/nodes.ts";
import { Saver } from "../saver/saver.ts";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const BIN_PATH = path.join(REPO_ROOT, "bin", "keeper-kit.mjs");
const README_PATH = path.join(REPO_ROOT, "keeper-kit", "README.md");
const VALID_BH = Keypair.generate().publicKey.toBase58();
const tmpDirs: string[] = [];

function mkTmp(prefix = "kit-rules-"): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function runProc(
  cmd: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string | undefined>; stdin?: string; killAfterMs?: number },
): Promise<{ status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: [opts.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let timer: NodeJS.Timeout | null = null;
    if (opts.killAfterMs) {
      timer = setTimeout(() => {
        timedOut = true;
        p.kill("SIGTERM");
      }, opts.killAfterMs);
    }
    if (opts.stdin !== undefined && p.stdin) {
      p.stdin.end(opts.stdin);
    }
    p.stdout?.on("data", (d) => { stdout += d; });
    p.stderr?.on("data", (d) => { stderr += d; });
    p.on("error", (e) => {
      if (timer) clearTimeout(timer);
      reject(e);
    });
    p.on("close", (status, signal) => {
      if (timer) clearTimeout(timer);
      resolve({ status, signal, stdout, stderr, timedOut });
    });
  });
}

function clockAcct(slot: number) {
  const b = Buffer.alloc(40);
  b.writeBigUInt64LE(BigInt(slot), 0);
  b.writeBigUInt64LE(BigInt(Math.floor(Date.now() / 1000)), 32);
  return {
    data: [b.toString("base64"), "base64"],
    executable: false,
    lamports: 1,
    owner: "Sysvar1111111111111111111111111111111111111",
    rentEpoch: 0,
  };
}

async function startHttpRpc(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ url: string; host: string; port: number; close: () => Promise<void> }> {
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      try {
        handler(req, body, res);
      } catch {
        res.writeHead(500, { "content-type": "text/plain", connection: "close" });
        res.end("internal error");
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const addr = srv.address();
  assert.ok(addr && typeof addr === "object");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    host: `127.0.0.1:${addr.port}`,
    port: addr.port,
    close: () =>
      new Promise<void>((r) => {
        srv.closeAllConnections();
        srv.close(() => r());
      }),
  };
}

function replyJsonRpc(res: http.ServerResponse, body: string, mapOne: (r: any) => any): void {
  const parsed = JSON.parse(body || "{}");
  const calls = Array.isArray(parsed) ? parsed : [parsed];
  const out = calls.map(mapOne);
  res.writeHead(200, { "content-type": "application/json", connection: "close" });
  res.end(JSON.stringify(Array.isArray(parsed) ? out : out[0]));
}

function writeKeyFile(file: string, kp: Keypair, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)) + "\n", { mode });
  fs.chmodSync(file, mode);
}

function collectFilesAndContents(dir: string): { names: string[]; contents: string[] } {
  const names: string[] = [];
  const contents: string[] = [];
  const walk = (d: string) => {
    if (!fs.existsSync(d)) return;
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      names.push(full);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        try {
          contents.push(fs.readFileSync(full, "utf8"));
        } catch {
          // ignore unreadable
        }
      }
    }
  };
  walk(dir);
  return { names, contents };
}

describe("Rule (a): secrets — never echo/store input, existing key/files only, host-only nodes, kind-only node errors, file/prompt RPC in README", () => {
  it("row a1: refuses 32-byte seed .json in --key, nonexistent --health, 0644 key, unknown flag, and manifest field errors with fixed sentences and zero echo", async () => {
    const home = mkTmp("a1-home-");
    const cwd = mkTmp("a1-cwd-");
    const kp = Keypair.generate();
    const seedB58 = bs58.encode(kp.secretKey.subarray(0, 32));

    // --key <32-byte-seed>.json must be refused without echo and without creating a file
    assert.throws(
      () => parseKitArgs(["--key", `${seedB58}.json`], {}, home),
      (e: unknown) => e instanceof KitRefusalError && !e.message.includes(seedB58),
    );
    assert.equal(fs.existsSync(path.join(cwd, `${seedB58}.json`)), false);

    // --health <32-byte-seed> (nonexistent) must be refused without echo and without creating a file
    assert.throws(
      () => parseKitArgs(["--health", seedB58], {}, home),
      (e: unknown) => e instanceof KitRefusalError && !e.message.includes(seedB58),
    );
    assert.equal(fs.existsSync(path.join(cwd, seedB58)), false);

    // Existing 0644 key file must be refused without echoing its path
    const looseKey = path.join(cwd, `loose-${seedB58.slice(0, 12)}.json`);
    writeKeyFile(looseKey, kp, 0o644);
    assert.throws(
      () => parseKitArgs(["--key", looseKey], {}, home),
      (e: unknown) => e instanceof KitRefusalError && !e.message.includes(seedB58.slice(0, 12)),
    );

    // Unknown --<30-char-token> must NOT echo the flag name
    const tok30 = "MY_API_SECRET_TOKEN_1234567890";
    assert.throws(
      () => parseKitArgs([`--${tok30}`], {}, home),
      (e: unknown) => e instanceof KitRefusalError && !e.message.includes(tok30),
    );

    // Manifest with secret in network or dex must NOT echo the secret
    const manSec = "MANIFEST_SECRET_VAL_99887766";
    const m1 = path.join(cwd, "m1.json");
    fs.writeFileSync(m1, JSON.stringify({ network: manSec, genesisHash: DEVNET_GENESIS }));
    await assert.rejects(
      () => loadKitManifest(m1),
      (e: unknown) => e instanceof KitRefusalError && !e.message.includes(manSec),
    );
    const m2 = path.join(cwd, "m2.json");
    fs.writeFileSync(
      m2,
      JSON.stringify({
        schema: "percolator-lean-stack/1",
        network: "devnet",
        coreRules: "rewrite-v1",
        genesisHash: DEVNET_GENESIS,
        dex: manSec,
        programs: { percolator: "4Az46WvF3DG3pDQjrGQtZcrxMPyrhdUd4BcJGjmwSjKa" },
      }),
    );
    await assert.rejects(
      () => loadKitManifest(m2),
      (e: unknown) => e instanceof KitRefusalError && !e.message.includes(manSec),
    );
  });

  it("row a2: shows node addresses as host only and never prints node answers (case-folded, 3-char, JSON-RPC errors, malformed responses)", async () => {
    const home = mkTmp("a2-home-");
    const pathTok = "MyMixedCaseSecret99";
    const queryTok = "MyQuerySecret88";
    const shortSeg = "x9z";

    // HTTP 403 echoing case-folded and 3-char tokens
    const rpc403 = await startHttpRpc((_req, _body, res) => {
      res.writeHead(403, { "content-type": "text/plain", connection: "close" });
      res.end(`denied lowercase=${pathTok.toLowerCase()} qlower=${queryTok.toLowerCase()} shortseg=${shortSeg}`);
    });
    // HTTP 200 with healthy devnet to check host-only display in summary
    const rpcOk = await startHttpRpc((_req, body, res) => {
      replyJsonRpc(res, body, (r) => {
        if (r.method === "getGenesisHash") return { jsonrpc: "2.0", id: r.id, result: DEVNET_GENESIS };
        if (r.method === "getBalance") return { jsonrpc: "2.0", id: r.id, result: { context: { slot: 500_000_000 }, value: 0 } };
        return { jsonrpc: "2.0", id: r.id, result: null };
      });
    });
    try {
      const opts403 = parseKitArgs(["--rpc", `${rpc403.url}/${shortSeg}/${pathTok}?k=${queryTok}`, "--duration", "1"], {}, home);
      let errMsg = "";
      try {
        await runKeeperKit(opts403, { env: {}, log: () => undefined });
      } catch (e) {
        errMsg = String((e as Error)?.message ?? e);
      }
      assert.ok(errMsg.length > 0, "expected error on HTTP 403");
      assert.equal(errMsg.toLowerCase().includes(pathTok.toLowerCase()), false, `leaked lowercased path token: ${errMsg}`);
      assert.equal(errMsg.toLowerCase().includes(queryTok.toLowerCase()), false, `leaked lowercased query token: ${errMsg}`);
      assert.equal(errMsg.includes(shortSeg), false, `leaked 3-char segment: ${errMsg}`);
      assert.match(errMsg, /HTTP 403|403/i, `expected kind/status code in error: ${errMsg}`);

      // Banner displays host only (no scheme, no /***, no path/query)
      const logs: string[] = [];
      const optsOk = parseKitArgs(["--rpc", `${rpcOk.url}/v2/${pathTok}?api-key=${queryTok}`, "--explain"], {}, home);
      await runKeeperKit(optsOk, { env: {}, log: (l) => logs.push(l) });
      const rpcLine = logs.find((l) => l.startsWith("RPC:")) ?? "";
      assert.ok(rpcLine.includes(rpcOk.host), `expected host ${rpcOk.host} in: ${rpcLine}`);
      assert.equal(rpcLine.includes("http://"), false, `RPC line must be host only, not URL: ${rpcLine}`);
      assert.equal(rpcLine.includes("/***"), false, `RPC line must be host only, no /***: ${rpcLine}`);
      assert.equal(rpcLine.includes(pathTok), false);
      assert.equal(rpcLine.includes(queryTok), false);
    } finally {
      await rpc403.close();
      await rpcOk.close();
    }
  });

  it("row a3: README takes node addresses from file or prompt (never CLI --rpc url), and --rpc-prompt / --rpc-file work", async () => {
    const readme = fs.readFileSync(README_PATH, "utf8");
    // README must NOT instruct putting node URLs on the CLI via `--rpc url`
    assert.equal(/--rpc\s+url|--rpc\s+https?:\/\//i.test(readme), false, "README must not take RPC URLs from CLI --rpc");
    assert.match(readme, /--rpc-file|--rpc-prompt|rpc-urls\.txt/i, "README must document file or prompt for RPC nodes");

    // --rpc-prompt saves 0600 file and prints host only; --rpc-file loads existing file and refuses missing file
    const home = mkTmp("a3-home-");
    const cwd = mkTmp("a3-cwd-");
    const secretTok = "PROMPT_RPC_SECRET_445566";
    const rpc = await startHttpRpc((_req, body, res) => {
      replyJsonRpc(res, body, (r) => {
        if (r.method === "getGenesisHash") return { jsonrpc: "2.0", id: r.id, result: DEVNET_GENESIS };
        return { jsonrpc: "2.0", id: r.id, result: null };
      });
    });
    try {
      const promptRes = await runProc(process.execPath, [BIN_PATH, "--rpc-prompt"], {
        cwd,
        env: { PATH: process.env.PATH, HOME: home },
        stdin: `${rpc.url}/v2/${secretTok}?api-key=${secretTok}\n\n`,
      });
      assert.equal(promptRes.status, 0, promptRes.stderr);
      assert.equal((promptRes.stdout + promptRes.stderr).includes(secretTok), false, "prompt must never echo RPC secret");
      assert.ok(promptRes.stdout.includes(rpc.host), `prompt should print host only: ${promptRes.stdout}`);
      const savedPath = path.join(home, ".percolator-keeper", "rpc-urls.txt");
      assert.equal(fs.existsSync(savedPath), true, "rpc-urls.txt must be saved");
      assert.equal(fs.statSync(savedPath).mode & 0o777, 0o600, "rpc-urls.txt must be mode 0600");

      // Nonexistent --rpc-file must refuse without echo
      const missingSecret = "MISSING_RPC_FILE_SECRET_7788";
      assert.throws(
        () => parseKitArgs(["--rpc-file", path.join(cwd, missingSecret)], {}, home),
        (e: unknown) => e instanceof KitRefusalError && !e.message.includes(missingSecret),
      );
    } finally {
      await rpc.close();
    }
  });
});

describe("Rule (b): cluster — genesis re-checked before each send, within a minute, and on every node change; not devnet = stop", () => {
  it("row b1: stops immediately and sends 0 txs to mainnet when node flips from devnet to mainnet mid-run before send", async () => {
    const home = mkTmp("b1-home-");
    let flipped = false;
    let genesisCalls = 0;
    let mainnetSends = 0;
    let slot = 500_000_000;
    const rpc = await startHttpRpc((_req, body, res) => {
      replyJsonRpc(res, body, (r) => {
        if (r.method === "getGenesisHash") {
          genesisCalls++;
          return { jsonrpc: "2.0", id: r.id, result: flipped ? MAINNET_GENESIS : DEVNET_GENESIS };
        }
        if (r.method === "getBalance") return { jsonrpc: "2.0", id: r.id, result: { context: { slot }, value: 2_000_000_000 } };
        if (r.method === "getLatestBlockhash") {
          return { jsonrpc: "2.0", id: r.id, result: { context: { slot }, value: { blockhash: VALID_BH, lastValidBlockHeight: 1 } } };
        }
        if (r.method === "sendTransaction") {
          if (flipped) mainnetSends++;
          return { jsonrpc: "2.0", id: r.id, result: "5FakeSig11111111111111111111111111111111111111111111111111111111111111111111111111111111" };
        }
        if (r.method === "getProgramAccounts") return { jsonrpc: "2.0", id: r.id, result: { context: { slot }, value: [] } };
        if (r.method === "getMultipleAccounts") {
          const keys: string[] = r.params?.[0] ?? [];
          return { jsonrpc: "2.0", id: r.id, result: { context: { slot }, value: keys.map((_, i) => (i === 0 ? clockAcct(slot) : null)) } };
        }
        return { jsonrpc: "2.0", id: r.id, result: null };
      });
    });

    try {
      const logs: string[] = [];
      let capturedConn: any = null;
      const opts = parseKitArgs(["--live", "--rpc", rpc.url, "--duration", "5"], {}, home);
      // Use a short genesis recheck interval to also prove periodic recheck within a minute
      const runPromise = runKeeperKit(opts, {
        env: {},
        log: (l: string) => logs.push(l),
        heartbeatMs: 100,
        genesisCheckMs: 150,
      });
      // Flip node to mainnet right after boot
      setTimeout(() => { flipped = true; }, 120);
      let caught: unknown = null;
      try {
        await runPromise;
      } catch (e) {
        caught = e;
      }
      assert.ok(caught instanceof KitRefusalError, `expected KitRefusalError on mid-run flip, got ${String(caught)}`);
      assert.equal(mainnetSends, 0, "must never send to mainnet after mid-run flip");
      assert.ok(genesisCalls >= 2, `expected genesis re-check, saw ${genesisCalls} calls`);
      assert.ok(logs.some((l) => /ALARM|mainnet|not Solana devnet/i.test(l)), `expected alarm log: ${logs.join("\n")}`);
      void capturedConn;
    } finally {
      await rpc.close();
    }
  });

  it("row b2: refuses ?cluster=mainnet and HTTP 307 redirect with 0 requests reaching mainnet and no key created", async () => {
    const home = mkTmp("b2-home-");
    let mainnetHits = 0;
    const fakeMainnet = await startHttpRpc((_req, body, res) => {
      mainnetHits++;
      replyJsonRpc(res, body, (r) => ({ jsonrpc: "2.0", id: r.id, result: MAINNET_GENESIS }));
    });
    const redirector = await startHttpRpc((_req, _body, res) => {
      res.writeHead(307, { location: fakeMainnet.url, connection: "close" });
      res.end();
    });
    try {
      // ?cluster=mainnet must be refused BEFORE any HTTP request
      assert.throws(
        () => parseKitArgs(["--live", "--rpc", `${fakeMainnet.url}/?cluster=mainnet`], {}, home),
        (e: unknown) => e instanceof KitRefusalError && /mainnet/i.test(e.message),
      );
      assert.equal(mainnetHits, 0, "?cluster=mainnet must send 0 requests");

      // HTTP 307 redirect must NOT be followed to mainnet
      const optsRedir = parseKitArgs(["--live", "--rpc", redirector.url, "--duration", "1"], {}, home);
      await assert.rejects(() => runKeeperKit(optsRedir, { env: {}, log: () => undefined }));
      assert.equal(mainnetHits, 0, "HTTP 307 redirect must not follow to mainnet");
      assert.equal(fs.existsSync(defaultKeyPath(home)), false, "key must not be created when RPC refused");
    } finally {
      await fakeMainnet.close();
      await redirector.close();
    }
  });

  it("row b3: re-asks genesis before every live Saver send and on every change of node; 0 sends reach mainnet", async () => {
    let n1Flipped = false;
    let n1Genesis = 0;
    let n1MainnetSends = 0;
    let n2Genesis = 0;
    let n2Mainnet = false;

    const n1 = await startHttpRpc((_req, body, res) => {
      replyJsonRpc(res, body, (r) => {
        if (r.method === "getGenesisHash") {
          n1Genesis++;
          return { jsonrpc: "2.0", id: r.id, result: n1Flipped ? MAINNET_GENESIS : DEVNET_GENESIS };
        }
        if (r.method === "getLatestBlockhash") {
          return { jsonrpc: "2.0", id: r.id, result: { context: { slot: 500_000_010 }, value: { blockhash: VALID_BH, lastValidBlockHeight: 1 } } };
        }
        if (r.method === "sendTransaction") {
          if (n1Flipped) n1MainnetSends++;
          return { jsonrpc: "2.0", id: r.id, result: "5FakeSig11111111111111111111111111111111111111111111111111111111111111111111111111111111" };
        }
        return { jsonrpc: "2.0", id: r.id, result: { context: { slot: 500_000_010 }, value: 0 } };
      });
    });
    const n2 = await startHttpRpc((_req, body, res) => {
      replyJsonRpc(res, body, (r) => {
        if (r.method === "getGenesisHash") {
          n2Genesis++;
          return { jsonrpc: "2.0", id: r.id, result: n2Mainnet ? MAINNET_GENESIS : DEVNET_GENESIS };
        }
        return { jsonrpc: "2.0", id: r.id, result: { context: { slot: 500_000_010 }, value: 0 } };
      });
    });

    try {
      // Sub-case A: live Saver send right after node 1 flips to mainnet (0ms elapsed)
      let halted = false;
      const cluster = {
        activeNodeIdx: 0 as number | null,
        halted: false,
        haltReason: null as string | null,
        onHalt: () => { halted = true; },
        genesisCheckMs: 60_000,
        now: () => Date.now(),
      };
      const payer = Keypair.generate();
      const purseGate = {
        live: true,
        pubkey: payer.publicKey.toBase58(),
        balanceLamports: 2_000_000_000,
        spentSinceBalanceRead: 0,
        floorLamports: 60_833_334,
        floorSol: 0.0609,
        ceilingSol: 1.46,
        ledger: null,
        pausedReason: null,
        logOnce: () => undefined,
      };
      const conn1 = createKitGuardedConnection(new Connection(n1.url, { commitment: "confirmed", disableRetryOnRateLimit: true }), {
        nodeIdx: 0,
        host: n1.host,
        initiallyVerified: true,
        cluster,
        purseGate,
        log: () => undefined,
      });
      n1Flipped = true;
      const pins = {
        percolator: Keypair.generate().publicKey,
        dex: Keypair.generate().publicKey,
        launcher: Keypair.generate().publicKey,
        launcherCfgs: [] as PublicKey[],
        feedRelay: Keypair.generate().publicKey,
        riskController: Keypair.generate().publicKey,
      };
      const saver = new Saver({ nodes: new Nodes([conn1], realClock), pins, payer, live: true, perMin: 60, log: () => undefined });
      const mkt = Keypair.generate().publicKey.toBase58();
      saver.slot = 500_000_010;
      (saver as any).pools.set(mkt, { slot: 500_000_010, pool: {} });
      saver.due.set("mark:1", { since: 500_000_000, first: null, sent: -Infinity, tries: 0 });
      saver.due.set(`mark:${mkt}`, { since: 500_000_000, first: null, sent: -Infinity, tries: 0 });
      saver.send(
        [
          {
            id: "mark:1",
            kind: "mark" as const,
            market: mkt,
            who: [],
            worth: 100n,
            sure: true,
            text: "fake mark:1",
            ixs: () => [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: payer.publicKey, lamports: 0 })],
          },
        ],
        3,
      );
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(halted, true, "keeper must halt on mid-run mainnet flip");
      assert.equal(n1MainnetSends, 0, "0 sends may reach mainnet after flip");
      assert.ok(n1Genesis >= 1, "genesis must be re-asked before send");

      // Sub-case B: change of node (node 0 -> node 1) re-asks genesis immediately even within 1 minute
      const cluster2 = {
        activeNodeIdx: 0 as number | null,
        halted: false,
        haltReason: null as string | null,
        onHalt: () => undefined,
        genesisCheckMs: 60_000,
        now: () => Date.now(),
      };
      const conn2 = createKitGuardedConnection(new Connection(n2.url, { commitment: "confirmed", disableRetryOnRateLimit: true }), {
        nodeIdx: 1,
        host: n2.host,
        initiallyVerified: true,
        cluster: cluster2,
        purseGate,
        log: () => undefined,
      });
      n2Mainnet = true;
      await assert.rejects(() => conn2.getSlot(), (e: unknown) => e instanceof KitRefusalError && /mainnet/i.test(e.message));
      assert.equal(n2Genesis, 1, "genesis must be re-asked immediately on change of node");
      assert.equal(cluster2.halted, true);
    } finally {
      await n1.close();
      await n2.close();
    }
  });
});

describe("Rule (c): purse — stated 1h floor stops sending, unread balance is not full, hard daily spend ceiling in file", () => {
  it("row c1: refuses --live below 1h floor (1 lamport) or when balance is unread (null), and stops sending when balance drains mid-run", async () => {
    const home = mkTmp("c1-home-");
    let balMode: "1lamport" | "fail" | "funded" | "zero" = "1lamport";
    let slot = 500_000_000;
    const rpc = await startHttpRpc((_req, body, res) => {
      replyJsonRpc(res, body, (r) => {
        if (r.method === "getGenesisHash") return { jsonrpc: "2.0", id: r.id, result: DEVNET_GENESIS };
        if (r.method === "getBalance") {
          if (balMode === "fail") return { jsonrpc: "2.0", id: r.id, error: { code: -32000, message: "err" } };
          const value = balMode === "1lamport" ? 1 : balMode === "zero" ? 0 : 2_000_000_000;
          return { jsonrpc: "2.0", id: r.id, result: { context: { slot }, value } };
        }
        if (r.method === "getProgramAccounts") return { jsonrpc: "2.0", id: r.id, result: { context: { slot }, value: [] } };
        if (r.method === "getMultipleAccounts") {
          const keys: string[] = r.params?.[0] ?? [];
          return { jsonrpc: "2.0", id: r.id, result: { context: { slot }, value: keys.map((_, i) => (i === 0 ? clockAcct(slot) : null)) } };
        }
        return { jsonrpc: "2.0", id: r.id, result: null };
      });
    });

    try {
      // 1 lamport is below the stated 1-hour floor -> must refuse --live
      const opts1 = parseKitArgs(["--live", "--rpc", rpc.url, "--duration", "1"], {}, home);
      await assert.rejects(
        () => runKeeperKit(opts1, { env: {}, log: () => undefined }),
        (e: unknown) => e instanceof KitRefusalError && /floor|below/i.test(e.message),
      );

      // Unread balance (null) -> must refuse --live
      balMode = "fail";
      const optsNull = parseKitArgs(["--live", "--rpc", rpc.url, "--duration", "1"], {}, home);
      await assert.rejects(
        () => runKeeperKit(optsNull, { env: {}, log: () => undefined }),
        (e: unknown) => e instanceof KitRefusalError && /unread|could not read|balance/i.test(e.message),
      );

      // Mid-run drain below floor -> logs SENDING STOPPED (not silent/ignored)
      balMode = "funded";
      const logs: string[] = [];
      const ac = new AbortController();
      const optsDrain = parseKitArgs(["--live", "--rpc", rpc.url], {}, home);
      setTimeout(() => { balMode = "zero"; }, 120);
      setTimeout(() => ac.abort(), 500);
      await runKeeperKit(optsDrain, { env: {}, log: (l) => logs.push(l), signal: ac.signal, heartbeatMs: 80 });
      assert.ok(
        logs.some((l) => /SENDING STOPPED|sending paused|stops sending/i.test(l)),
        `expected sending-stopped notice on mid-run drain, got:\n${logs.join("\n")}`,
      );
    } finally {
      await rpc.close();
    }
  });

  it("row c2: stated daily ceiling is a hard sum persisted in a file across fees, rent, starts, and restarts", async () => {
    const mod: any = await import("./kit.ts");
    assert.equal(typeof mod.SpendLedger, "function", "SpendLedger must be exported for hard persistent daily ceiling");
    const dir = mkTmp("c2-ledger-");
    const file = path.join(dir, "spend.json");
    let nowMs = 1_000_000;
    const cap = 80_000_000; // 0.08 SOL (--rpm 10 --fee-day 0 stated ceiling)

    // Run 1: spends fees + ATA rent (2,039,280 lamports each)
    const l1 = new mod.SpendLedger(file, cap, cap, () => nowMs);
    let spent = 0;
    while (l1.trySpend({ total: 2_044_280, priority: 0, rent: 2_039_280 })) {
      spent += 2_044_280;
      nowMs += 1_000;
    }
    assert.ok(spent <= cap && spent > cap - 2_044_280, `run 1 spent ${spent} vs cap ${cap}`);
    assert.equal(fs.existsSync(file), true, "spend ledger must be persisted to file");

    // Restart (run 2) 1 hour later: MUST remember run 1 spend and refuse exceeding cap
    nowMs += 3_600_000;
    const l2 = new mod.SpendLedger(file, cap, cap, () => nowMs);
    assert.equal(l2.trySpend({ total: 2_044_280, priority: 0, rent: 2_039_280 }), false, "restart must NOT reset daily ceiling");

    // 24 hours + 2 minutes later: old entries roll off cleanly
    nowMs += 86_500_000;
    const l3 = new mod.SpendLedger(file, cap, cap, () => nowMs);
    assert.equal(l3.trySpend({ total: 5_300, priority: 300, rent: 0 }), true, "budget must free up after 24h");
  });

  it("row c3: send gate enforces ATA rent, PersistentPurse across restarts, 1h floor, and unread balance on live transactions", async () => {
    const dir = mkTmp("c3-gate-");
    const spendFile = path.join(dir, "spend.json");
    let nowMs = 1_000_000;
    let sendCount = 0;

    const rpc = await startHttpRpc((_req, body, res) => {
      replyJsonRpc(res, body, (r) => {
        if (r.method === "getGenesisHash") return { jsonrpc: "2.0", id: r.id, result: DEVNET_GENESIS };
        if (r.method === "sendTransaction") {
          sendCount++;
          return { jsonrpc: "2.0", id: r.id, result: "5FakeSig11111111111111111111111111111111111111111111111111111111111111111111111111111111" };
        }
        return { jsonrpc: "2.0", id: r.id, result: null };
      });
    });

    try {
      const payer = Keypair.generate();
      const mint = Keypair.generate().publicKey;
      const ata = Keypair.generate().publicKey;
      const ataTx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: VALID_BH }).add(
        ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
        createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, ata, payer.publicKey, mint),
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 5_000 }),
      );
      ataTx.sign(payer);
      const ataRaw = ataTx.serialize();
      const cost = estimateTxCostLamports(ataRaw);
      assert.equal(cost.rent, ATA_RENT_LAMPORTS, "ATA instruction must charge exact ATA rent");
      assert.equal(cost.base, 5_000);
      assert.equal(cost.priority, 500);

      // Daily ceiling allows exactly 2 ATA txs (total 4,089,560 < 5,000,000 < 3 * 2,044,780)
      const ledger = new SpendLedger(spendFile, 5_000_000, 1_000_000, () => nowMs);
      const purseGate = {
        live: true,
        pubkey: payer.publicKey.toBase58(),
        balanceLamports: 2_000_000_000 as number | null,
        spentSinceBalanceRead: 0,
        floorLamports: 100_000_000,
        floorSol: 0.1,
        ceilingSol: 0.005,
        ledger,
        pausedReason: null as string | null,
        logOnce: () => undefined,
      };
      const conn = createKitGuardedConnection(new Connection(rpc.url, { commitment: "confirmed", disableRetryOnRateLimit: true }), {
        nodeIdx: 0,
        host: rpc.host,
        initiallyVerified: true,
        cluster: {
          activeNodeIdx: 0,
          halted: false,
          haltReason: null,
          onHalt: () => undefined,
          genesisCheckMs: 60_000,
          now: () => nowMs,
        },
        purseGate,
        log: () => undefined,
      });

      await conn.sendRawTransaction(ataRaw);
      await conn.sendRawTransaction(ataRaw);
      assert.equal(sendCount, 2);
      // 3rd tx exceeds hard daily ceiling -> blocked with 0 wire sends
      await assert.rejects(() => conn.sendRawTransaction(ataRaw), (e: unknown) => e instanceof KitRefusalError && /ceiling/i.test(e.message));
      assert.equal(sendCount, 2);

      // Unread balance -> blocked
      purseGate.balanceLamports = null;
      await assert.rejects(() => conn.sendRawTransaction(ataRaw), (e: unknown) => e instanceof KitRefusalError && /unread/i.test(e.message));
      assert.equal(sendCount, 2);

      // Below 1h floor -> blocked
      purseGate.balanceLamports = 50_000_000;
      purseGate.spentSinceBalanceRead = 0;
      await assert.rejects(() => conn.sendRawTransaction(ataRaw), (e: unknown) => e instanceof KitRefusalError && /floor/i.test(e.message));
      assert.equal(sendCount, 2);

      // PersistentPurse across 24h + 5 restarts NEVER spends > 1.00 SOL in any 24h window (fixes D4a 1.25 SOL + restart overshoot)
      const prioFile = path.join(dir, "prio.json");
      const t0 = 10_000_000;
      let pNow = t0;
      const prioCap = 1_000_000_000; // 1.00 SOL
      let totalPrioTaken = 0;
      for (let restart = 0; restart < 5; restart++) {
        const pl = new SpendLedger(prioFile, 2_000_000_000, prioCap, () => pNow);
        const pp = new PersistentPurse(prioCap, { now: () => pNow }, pl, () => pNow);
        for (let h = 0; h < 5; h++) {
          if (pNow - t0 > 86_400_000) break;
          const avail = Math.floor(pp.left);
          if (avail > 0 && pp.take(avail, 100_000_000n)) {
            assert.equal(pl.trySpend({ total: avail, priority: avail, extraPriority: avail, rent: 0 }, pNow), true);
            totalPrioTaken += avail;
          }
          assert.ok(pl.spent24h(pNow).priority <= prioCap, `24h priority spend exceeded cap at t=${pNow - t0}`);
          pNow += 3_600_000;
        }
      }
      assert.ok(totalPrioTaken <= prioCap, `PersistentPurse spent ${totalPrioTaken} > ${prioCap} within 24h across 5 restarts`);
    } finally {
      await rpc.close();
    }
  });
});

describe("Rule (d): one key, one keeper — lock stops second copy and avoids EEXIST race", () => {
  it("row d1: second keeper using same key says so and exits 2; concurrent empty-HOME start never crashes with EEXIST", async () => {
    const home = mkTmp("d1-home-");
    const cwd = mkTmp("d1-cwd-");
    let slot = 500_000_000;
    const rpc = await startHttpRpc((_req, body, res) => {
      replyJsonRpc(res, body, (r) => {
        if (r.method === "getGenesisHash") return { jsonrpc: "2.0", id: r.id, result: DEVNET_GENESIS };
        if (r.method === "getBalance") return { jsonrpc: "2.0", id: r.id, result: { context: { slot }, value: 2_000_000_000 } };
        if (r.method === "getProgramAccounts") return { jsonrpc: "2.0", id: r.id, result: { context: { slot }, value: [] } };
        if (r.method === "getMultipleAccounts") {
          const keys: string[] = r.params?.[0] ?? [];
          return { jsonrpc: "2.0", id: r.id, result: { context: { slot }, value: keys.map((_, i) => (i === 0 ? clockAcct(slot) : null)) } };
        }
        return { jsonrpc: "2.0", id: r.id, result: null };
      });
    });

    try {
      // Pre-create key so both processes target the exact same wallet
      const init = await runProc(process.execPath, [BIN_PATH, "--rpc", rpc.url, "--duration", "1"], {
        cwd,
        env: { PATH: process.env.PATH, HOME: home },
      });
      assert.equal(init.status, 0, init.stderr);

      // Launch two live keepers concurrently on the same key
      const [c1, c2] = await Promise.all([
        runProc(process.execPath, [BIN_PATH, "--live", "--role", "saver", "--rpc", rpc.url, "--duration", "2"], {
          cwd,
          env: { PATH: process.env.PATH, HOME: home },
        }),
        runProc(process.execPath, [BIN_PATH, "--live", "--role", "helper", "--rpc", rpc.url, "--duration", "2"], {
          cwd,
          env: { PATH: process.env.PATH, HOME: home },
        }),
      ]);
      const statuses = [c1.status, c2.status].sort();
      assert.deepEqual(statuses, [0, 2], `expected one winner (0) and one lock refusal (2), got ${statuses}`);
      const loser = c1.status === 2 ? c1 : c2;
      assert.match(loser.stderr, /already running|one key|lock/i, `expected lock explanation, got: ${loser.stderr}`);

      // Concurrent empty-HOME start race: 4 simultaneous copies must NEVER hit EEXIST
      const raceHome = mkTmp("d1-race-");
      const raceRuns = await Promise.all(
        Array.from({ length: 4 }, () =>
          runProc(process.execPath, [BIN_PATH, "--rpc", rpc.url, "--duration", "1"], {
            cwd,
            env: { PATH: process.env.PATH, HOME: raceHome },
          }),
        ),
      );
      for (const r of raceRuns) {
        assert.equal(/EEXIST/i.test(r.stderr), false, `unexpected EEXIST crash: ${r.stderr}`);
      }
      assert.ok(raceRuns.some((r) => r.status === 0), "at least one racing process must succeed");
    } finally {
      await rpc.close();
    }
  });
});

describe("Rule (e): step 1 ends by itself, every README command works from any empty folder, README is one screen", () => {
  it("row e1: step 1 exits cleanly by itself on an empty HOME without --duration, and README commands work from any empty folder", async () => {
    const readme = fs.readFileSync(README_PATH, "utf8");
    const lines = readme.trimEnd().split("\n");
    assert.ok(lines.length <= 45, `README must stay one screen (<= 45 lines), got ${lines.length}`);
    // README must not instruct relative `./bin/keeper-kit.mjs` or `pnpm keeper-kit` that fail in an empty folder
    assert.equal(/\.\/bin\/keeper-kit\.mjs/.test(readme), false, "README must not use relative ./bin/keeper-kit.mjs");
    assert.equal(/pnpm keeper-kit/.test(readme), false, "README must not use pnpm keeper-kit");

    const home = mkTmp("e1-home-");
    const emptyDir = mkTmp("e1-empty-");
    const rpc = await startHttpRpc((_req, body, res) => {
      replyJsonRpc(res, body, (r) => {
        if (r.method === "getGenesisHash") return { jsonrpc: "2.0", id: r.id, result: DEVNET_GENESIS };
        if (r.method === "getBalance") return { jsonrpc: "2.0", id: r.id, result: { context: { slot: 500_000_000 }, value: 0 } };
        if (r.method === "getProgramAccounts") return { jsonrpc: "2.0", id: r.id, result: { context: { slot: 500_000_000 }, value: [] } };
        if (r.method === "getMultipleAccounts") {
          const keys: string[] = r.params?.[0] ?? [];
          return { jsonrpc: "2.0", id: r.id, result: { context: { slot: 500_000_000 }, value: keys.map((_, i) => (i === 0 ? clockAcct(500_000_000) : null)) } };
        }
        return { jsonrpc: "2.0", id: r.id, result: null };
      });
    });

    try {
      // Plain step 1 on empty HOME with 0 SOL (no --duration!) must end by itself within 5s
      const step1 = await runProc(process.execPath, [BIN_PATH, "--rpc", rpc.url], {
        cwd: emptyDir,
        env: { PATH: process.env.PATH, HOME: home },
        killAfterMs: 5_000,
      });
      assert.equal(step1.timedOut, false, "step 1 must end by itself, not hang");
      assert.equal(step1.status, 0, `expected exit 0, got ${step1.status} stderr=${step1.stderr}`);
      assert.equal(fs.existsSync(defaultKeyPath(home)), true, "step 1 must create default keypair");
      assert.match(step1.stdout, /solana airdrop 2/);

      // Explicit --init also ends by itself even from an empty folder
      const initRes = await runProc(process.execPath, [BIN_PATH, "--init", "--rpc", rpc.url], {
        cwd: emptyDir,
        env: { PATH: process.env.PATH, HOME: home },
        killAfterMs: 5_000,
      });
      assert.equal(initRes.timedOut, false, "--init must end by itself");
      assert.equal(initRes.status, 0, initRes.stderr);
    } finally {
      await rpc.close();
    }
  });
});

describe("Property test: 300 random secrets across CLI, env, files, and node answers", () => {
  it("none of 300 random secrets appear in any output or created file", async () => {
    const TOTAL = 300;
    const baseDir = mkTmp("prop300-");
    let activeNodeSecret = "";
    let nodeMode = 0;

    const rpc = await startHttpRpc((_req, body, res) => {
      const s = activeNodeSecret;
      if (nodeMode === 0) {
        // HTTP 403 echoing exact, lowercased, and short 4-char slice
        res.writeHead(403, { "content-type": "text/plain", connection: "close" });
        res.end(`denied ${s} ${s.toLowerCase()} ${s.slice(0, 4)}`);
        return;
      }
      if (nodeMode === 1) {
        // HTTP 500 HTML echoing secret
        res.writeHead(500, { "content-type": "text/html", connection: "close" });
        res.end(`<html>error: ${s}</html>`);
        return;
      }
      if (nodeMode === 2) {
        // JSON-RPC error with secret in message and data.logs
        replyJsonRpc(res, body, (r) => ({
          jsonrpc: "2.0",
          id: r.id,
          error: { code: -32002, message: `failed ${s}`, data: { logs: [`log ${s}`] } },
        }));
        return;
      }
      if (nodeMode === 3) {
        // getGenesisHash returning the secret itself
        replyJsonRpc(res, body, (r) => ({
          jsonrpc: "2.0",
          id: r.id,
          result: s,
        }));
        return;
      }
      // Malformed JSON-RPC result triggering superstruct StructError quoting secret
      replyJsonRpc(res, body, (r) => {
        if (r.method === "getGenesisHash") return { jsonrpc: "2.0", id: r.id, result: DEVNET_GENESIS };
        return { jsonrpc: "2.0", id: r.id, result: { unexpected: s } };
      });
    });

    const mkSecret = (i: number): string => {
      const rnd = crypto.randomBytes(12);
      const kind = i % 5;
      if (kind === 0) return `S${i}X${rnd.toString("hex")}`;
      if (kind === 1) return `Tok${i}${bs58.encode(rnd)}`;
      if (kind === 2) return `Mix${i}Case${rnd.toString("base64url")}`;
      if (kind === 3) return `w${i} alpha bravo charlie ${rnd.toString("hex").slice(0, 10)}`;
      return `k${i}${rnd.toString("hex").slice(0, 6)}`;
    };

    try {
      for (let i = 0; i < TOTAL; i++) {
        const secret = mkSecret(i);
        const caseDir = path.join(baseDir, `c${i}`);
        const home = path.join(caseDir, "home");
        const cwd = path.join(caseDir, "cwd");
        fs.mkdirSync(home, { recursive: true });
        fs.mkdirSync(cwd, { recursive: true });

        const logs: string[] = [];
        let errText = "";
        const place = i % 15;

        const checkNoLeak = (extra = "") => {
          const combined = `${logs.join("\n")}\n${errText}\n${extra}`;
          assert.equal(
            combined.toLowerCase().includes(secret.toLowerCase()),
            false,
            `case #${i} (place=${place}) leaked secret "${secret}" in output: ${combined.slice(0, 300)}`,
          );
          const { names, contents } = collectFilesAndContents(home);
          const cwdWalk = collectFilesAndContents(cwd);
          // Exclude input fixture files we intentionally created in cwd for file-input cases
          const allNames = [...names, ...cwdWalk.names.filter((n) => !n.includes("input-fixture"))];
          const allContents = [...contents];
          for (const n of allNames) {
            assert.equal(n.toLowerCase().includes(secret.toLowerCase()), false, `case #${i} created filename containing secret: ${n}`);
          }
          for (const c of allContents) {
            assert.equal(c.toLowerCase().includes(secret.toLowerCase()), false, `case #${i} wrote secret into file content`);
          }
        };

        try {
          if (place === 0) {
            // CLI unknown flag
            parseKitArgs([`--${secret.replace(/\s+/g, "-")}`], {}, home);
          } else if (place === 1) {
            // CLI positional arg
            parseKitArgs([secret], {}, home);
          } else if (place === 2) {
            // CLI --key nonexistent with .json
            parseKitArgs(["--key", `${secret.replace(/\s+/g, "_")}.json`], {}, home);
          } else if (place === 3) {
            // CLI --health nonexistent
            parseKitArgs(["--health", secret.replace(/\s+/g, "_")], {}, home);
          } else if (place === 4) {
            // CLI --rpc-file nonexistent
            parseKitArgs(["--rpc-file", path.join(cwd, secret.replace(/\s+/g, "_"))], {}, home);
          } else if (place === 5) {
            // CLI --rpc invalid / --cluster / --rpm / --watch
            const sub = i % 4;
            if (sub === 0) parseKitArgs(["--rpc", secret], {}, home);
            else if (sub === 1) parseKitArgs(["--cluster", secret], {}, home);
            else if (sub === 2) parseKitArgs(["--rpm", secret], {}, home);
            else parseKitArgs(["--watch", secret], {}, home);
          } else if (place === 6) {
            // Env KEEPER_KEYPAIR / LEAN_KEYPAIR
            parseKitArgs([], { [i % 2 === 0 ? "KEEPER_KEYPAIR" : "LEAN_KEYPAIR"]: secret }, home);
          } else if (place === 7) {
            // Env KEEPER_RPC_URL / LEAN_RPC_FALLBACKS / LEAN_HEALTH_FILE / KEEPER_CLUSTER
            const sub = i % 4;
            if (sub === 0) parseKitArgs([], { KEEPER_RPC_URL: secret }, home);
            else if (sub === 1) parseKitArgs([], { KEEPER_RPC_URL: "https://api.devnet.solana.com", LEAN_RPC_FALLBACKS: secret }, home);
            else if (sub === 2) parseKitArgs([], { LEAN_HEALTH_FILE: path.join(cwd, secret.replace(/\s+/g, "_")) }, home);
            else parseKitArgs([], { KEEPER_CLUSTER: secret }, home);
          } else if (place === 8) {
            // File: corrupt existing keypair containing secret
            const f = path.join(cwd, "input-fixture-badkey.json");
            fs.writeFileSync(f, secret, { mode: 0o600 });
            fs.chmodSync(f, 0o600);
            parseKitArgs(["--key", f], {}, home);
          } else if (place === 9) {
            // File: existing valid 0600 keypair whose filename contains secret -> --explain must NOT print filename
            const safeName = secret.replace(/[^a-zA-Z0-9_-]/g, "_");
            const f = path.join(cwd, `input-fixture-${safeName}.json`);
            writeKeyFile(f, Keypair.generate(), 0o600);
            const opts = parseKitArgs(["--explain", "--key", f], {}, home);
            await runKeeperKit(opts, { env: {}, log: (l) => logs.push(l) });
          } else if (place === 10) {
            // File: manifest containing secret in network or dex
            const f = path.join(cwd, "input-fixture-manifest.json");
            fs.writeFileSync(
              f,
              JSON.stringify(
                i % 2 === 0
                  ? { network: secret, genesisHash: DEVNET_GENESIS }
                  : { schema: "percolator-lean-stack/1", network: "devnet", coreRules: "rewrite-v1", genesisHash: DEVNET_GENESIS, dex: secret, programs: { percolator: "4Az46WvF3DG3pDQjrGQtZcrxMPyrhdUd4BcJGjmwSjKa" } },
              ),
            );
            await loadKitManifest(f);
          } else if (place === 11) {
            // File: RPC file with invalid line containing secret
            const f = path.join(cwd, "input-fixture-rpc.txt");
            fs.writeFileSync(f, `${secret}\n`, { mode: 0o600 });
            parseKitArgs(["--rpc-file", f], {}, home);
          } else if (place === 12 || place === 13) {
            // Node answers: HTTP 403, HTTP 500, JSON-RPC error, getGenesisHash secret, malformed StructError
            activeNodeSecret = secret;
            nodeMode = i % 5;
            const urlToken = encodeURIComponent(secret.replace(/\s+/g, "_"));
            const opts = parseKitArgs(["--rpc", `${rpc.url}/v2/${urlToken}?api-key=${urlToken}`, "--duration", "1"], {}, home);
            await runKeeperKit(opts, { env: {}, log: (l) => logs.push(l) });
          } else {
            // Real CLI subprocess for a sample of 20/300 cases across CLI/env/node
            activeNodeSecret = secret;
            nodeMode = i % 4;
            const urlToken = encodeURIComponent(secret.replace(/\s+/g, "_"));
            const sub = Math.floor(i / 15) % 3;
            const args =
              sub === 0
                ? [`--${secret.replace(/\s+/g, "-")}`]
                : sub === 1
                  ? ["--key", `${secret.replace(/\s+/g, "_")}.json`]
                  : ["--rpc", `${rpc.url}/v2/${urlToken}?api-key=${urlToken}`, "--duration", "1"];
            const r = await runProc(process.execPath, [BIN_PATH, ...args], {
              cwd,
              env: { PATH: process.env.PATH, HOME: home },
            });
            checkNoLeak(`${r.stdout}\n${r.stderr}`);
            continue;
          }
        } catch (e) {
          errText = String((e as Error)?.message ?? e);
        }
        checkNoLeak();
      }
    } finally {
      await rpc.close();
    }
  });
});
