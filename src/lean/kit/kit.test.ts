import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import bs58 from "bs58";
import { Connection, Keypair } from "@solana/web3.js";
import {
  DEVNET_GENESIS,
  KitRefusalError,
  MAINNET_GENESIS,
  assertDevnetGenesis,
  assertDevnetManifest,
  assertDevnetRpcUrl,
  assessPurse,
  dryGuardConnection,
  ensureDevnetKeypair,
  estimateDailyCost,
  formatPlainSummary,
  loadKitManifest,
  parseKitArgs,
  runKeeperKit,
  scrubKitLine,
} from "./kit.ts";
import { pinsOf } from "../saver/main.ts";
import { loadRewriteConfig } from "../rewrite/config.js";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const BIN_PATH = path.join(REPO_ROOT, "bin", "keeper-kit.mjs");
const tmpDirs: string[] = [];

function mkTmp(prefix = "keeper-kit-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

/** Minimal mock Solana JSON-RPC server for deterministic offline tests. */
async function startMockRpc(opts: {
  genesis: string;
  balanceLamports?: number;
  slot?: number;
}): Promise<{ url: string; methods: string[]; close: () => Promise<void> }> {
  const methods: string[] = [];
  const slot = opts.slot ?? 500_000_000;
  const clockData = Buffer.alloc(40);
  clockData.writeBigUInt64LE(BigInt(slot), 0);
  clockData.writeBigInt64LE(BigInt(Math.floor(Date.now() / 1000)), 32);
  const clockB64 = clockData.toString("base64");

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}");
      const calls = Array.isArray(parsed) ? parsed : [parsed];
      const replies = calls.map((rpc: any) => {
        methods.push(rpc.method);
        if (rpc.method === "getGenesisHash") {
          return { jsonrpc: "2.0", id: rpc.id, result: opts.genesis };
        }
        if (rpc.method === "getBalance") {
          return { jsonrpc: "2.0", id: rpc.id, result: { context: { slot }, value: opts.balanceLamports ?? 0 } };
        }
        if (rpc.method === "getProgramAccounts") {
          return { jsonrpc: "2.0", id: rpc.id, result: { context: { slot }, value: [] } };
        }
        if (rpc.method === "getMultipleAccounts") {
          const keys: string[] = rpc.params?.[0] ?? [];
          const value = keys.map((_, idx) =>
            idx === 0
              ? { data: [clockB64, "base64"], executable: false, lamports: 1, owner: "Sysvar1111111111111111111111111111111111111", rentEpoch: 0 }
              : null,
          );
          return { jsonrpc: "2.0", id: rpc.id, result: { context: { slot }, value } };
        }
        if (rpc.method === "getLatestBlockhash") {
          return { jsonrpc: "2.0", id: rpc.id, result: { context: { slot }, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 } } };
        }
        return { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: `unmocked ${rpc.method}` } };
      });
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    methods,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("keeper-kit manifest and settings", () => {
  it("ships valid devnet launch settings pinning controller 6974447d and relay 7047de28", async () => {
    const { manifest, label } = await loadKitManifest(null);
    assert.match(label, /devnet-launch\.json/);
    assert.equal(manifest.network, "devnet");
    assert.equal(manifest.genesisHash, DEVNET_GENESIS);
    assert.ok(String(manifest.programs.risk_controller.sha256).startsWith("6974447d"));
    assert.ok(String(manifest.programs.feed_relay.sha256).startsWith("7047de28"));
    const cfg = loadRewriteConfig(manifest, {});
    const pins = pinsOf(cfg);
    assert.equal(pins.riskController.toBase58(), "GGdBYP2u4xiA9Ukf2GyEY4x9j5uuxn47fJR6FKxhcx4z");
    assert.equal(pins.feedRelay.toBase58(), "4jFuWmjNRanhsMtB1bPUDXR6xJ51WfRpTd2EoV8su76f");
    assert.equal(pins.dex.toBase58(), "5CuDemDHRmupGrFhA2D7M8zwcZLniwNw98qr1LqttuaU");
  });

  it("loads a manifest from a local file or fetched HTTP(S) URL", async () => {
    const { manifest } = await loadKitManifest(null);
    const dir = mkTmp();
    const localFile = path.join(dir, "m.json");
    fs.writeFileSync(localFile, JSON.stringify(manifest));
    const loadedLocal = await loadKitManifest(localFile);
    assert.equal(loadedLocal.manifest.dex, manifest.dex);

    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify(manifest));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const addr = srv.address();
    assert.ok(addr && typeof addr === "object");
    try {
      const loadedRemote = await loadKitManifest(`http://127.0.0.1:${addr.port}/devnet.json`);
      assert.equal(loadedRemote.manifest.dex, manifest.dex);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("refuses plain http:// remote manifest URLs on non-loopback hosts", async () => {
    await assert.rejects(
      () => loadKitManifest("http://example.com/devnet.json"),
      (e: unknown) => e instanceof KitRefusalError && /https:\/\//i.test(e.message),
    );
  });
});

describe("keeper-kit mainnet refusals", () => {
  it("refuses mainnet via CLI flags or env even when CONFIRM_MAINNET=yes", () => {
    for (const argv of [["--cluster", "mainnet"], ["--cluster", "mainnet-beta"], ["--cluster=mainnet"], ["--cluster", "testnet"]]) {
      assert.throws(
        () => parseKitArgs(argv, { CONFIRM_MAINNET: "yes" }),
        (e: unknown) => e instanceof KitRefusalError && /REFUSED/i.test(e.message),
      );
    }
    for (const env of [
      { LEAN_CLUSTER: "mainnet", CONFIRM_MAINNET: "yes" },
      { LEAN_CLUSTER: "mainnet-beta", CONFIRM_MAINNET: "yes" },
      { KEEPER_CLUSTER: "mainnet-beta", CONFIRM_MAINNET: "yes" },
    ]) {
      assert.throws(
        () => parseKitArgs([], env),
        (e: unknown) => e instanceof KitRefusalError && /mainnet is not allowed/i.test(e.message),
      );
    }
  });

  it("refuses mainnet RPC URLs (primary or fallback) without leaking API keys", () => {
    const secret = "MY_SUPER_SECRET_RPC_TOKEN_987654";
    assert.throws(
      () => assertDevnetRpcUrl(`https://mainnet.helius-rpc.com/?api-key=${secret}`, "primary RPC"),
      (e: unknown) => e instanceof KitRefusalError && /mainnet/i.test(e.message) && !e.message.includes(secret),
    );
    assert.throws(
      () => parseKitArgs(["--rpc", "https://api.devnet.solana.com", "--rpc", `https://api.mainnet-beta.solana.com/?api-key=${secret}`], {}),
      (e: unknown) => e instanceof KitRefusalError && /mainnet/i.test(e.message) && !e.message.includes(secret),
    );
  });

  it("refuses mainnet manifests (network or genesisHash)", async () => {
    const { manifest } = await loadKitManifest(null);
    assert.throws(
      () => assertDevnetManifest({ ...manifest, network: "mainnet-beta" }, "test"),
      (e: unknown) => e instanceof KitRefusalError && /mainnet/i.test(e.message),
    );
    assert.throws(
      () => assertDevnetManifest({ ...manifest, genesisHash: MAINNET_GENESIS }, "test"),
      (e: unknown) => e instanceof KitRefusalError && /mainnet/i.test(e.message),
    );
    assert.throws(
      () => assertDevnetManifest({ ...manifest, genesisHash: "WrongGenesis11111111111111111111111111111111" }, "test"),
      (e: unknown) => e instanceof KitRefusalError && /does not match Solana devnet/i.test(e.message),
    );
  });

  it("refuses an innocuous RPC URL whose live getGenesisHash returns mainnet, before creating any key", async () => {
    const rpc = await startMockRpc({ genesis: MAINNET_GENESIS });
    const dir = mkTmp();
    const keyFile = path.join(dir, ".percolator-keeper", "devnet-keypair.json");
    try {
      const opts = parseKitArgs(["--rpc", rpc.url, "--duration", "1"], {}, dir);
      await assert.rejects(
        () => runKeeperKit(opts, { env: {}, log: () => undefined }),
        (e: unknown) => e instanceof KitRefusalError && /mainnet-beta genesis/i.test(e.message),
      );
      assert.equal(fs.existsSync(keyFile), false, "keypair must not be created when genesis check refuses");
    } finally {
      await rpc.close();
    }
  });

  it("refuses unknown/testnet genesis hash from RPC", async () => {
    const fakeConn = { getGenesisHash: async () => "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY" };
    await assert.rejects(
      () => assertDevnetGenesis(fakeConn, "test node"),
      (e: unknown) => e instanceof KitRefusalError && /not Solana devnet/i.test(e.message),
    );
  });
});

describe("keeper-kit keypair management and secret hygiene", () => {
  it("creates a fresh 0600 keypair when missing and reuses it on subsequent runs", () => {
    const dir = mkTmp();
    const keyFile = path.join(dir, "nested", "devnet.json");
    const first = ensureDevnetKeypair(keyFile);
    assert.equal(first.created, true);
    assert.equal(first.path, path.resolve(keyFile));
    const st = fs.statSync(keyFile);
    assert.equal(st.mode & 0o777, 0o600);

    const second = ensureDevnetKeypair(keyFile);
    assert.equal(second.created, false);
    assert.equal(second.keypair.publicKey.toBase58(), first.keypair.publicKey.toBase58());
  });

  it("refuses inline secret key bytes without echoing them", () => {
    const kp = Keypair.generate();
    const rawJson = JSON.stringify(Array.from(kp.secretKey));
    const rawB58 = bs58.encode(kp.secretKey);
    assert.throws(
      () => parseKitArgs(["--key", rawJson], {}),
      (e: unknown) => e instanceof KitRefusalError && /file path/i.test(e.message) && !e.message.includes(rawJson.slice(0, 12)),
    );
    assert.throws(
      () => parseKitArgs(["--key", rawB58], {}),
      (e: unknown) => e instanceof KitRefusalError && /file path/i.test(e.message) && !e.message.includes(rawB58.slice(0, 12)),
    );
  });

  it("refuses a corrupted keypair file without echoing its contents", () => {
    const dir = mkTmp();
    const badFile = path.join(dir, "bad.json");
    const sentinel = "SUPER_PRIVATE_PHRASE_DO_NOT_ECHO_42";
    fs.writeFileSync(badFile, sentinel, { mode: 0o600 });
    assert.throws(
      () => ensureDevnetKeypair(badFile),
      (e: unknown) => e instanceof Error && !e.message.includes(sentinel),
    );
  });

  it("scrubs RPC API keys from log lines", () => {
    const url = "https://devnet.helius-rpc.com/?api-key=TOPSECRET999";
    const out = scrubKitLine(`connecting to ${url} failed`, [url]);
    assert.equal(out.includes("TOPSECRET999"), false);
  });
});

describe("keeper-kit plain-words cost, earnings, and purse alerts", () => {
  it("computes honest daily cost estimates and 0 earnings across roles", () => {
    const saver1 = estimateDailyCost({ role: "saver", nodeCount: 1, rpm: 60, feeDaySol: 1 });
    assert.equal(saver1.typicalSolPerDay, 0.34);
    assert.equal(saver1.priorityCapSolPerDay, 1);
    assert.equal(saver1.earnsSolPerDay, 0);
    assert.ok(saver1.baseCeilingSolPerDay > 0.4 && saver1.baseCeilingSolPerDay < 0.5);

    const saver3 = estimateDailyCost({ role: "saver", nodeCount: 3, rpm: 120, feeDaySol: 1 });
    assert.equal(saver3.typicalSolPerDay, 0.64);
    assert.equal(saver3.earnsSolPerDay, 0);

    const helper = estimateDailyCost({ role: "helper", nodeCount: 1, rpm: 60, feeDaySol: 1 });
    assert.equal(helper.priorityCapSolPerDay, 0);
    assert.equal(helper.earnsSolPerDay, 0);

    const outsider = estimateDailyCost({ role: "outsider", nodeCount: 1, rpm: 60, feeDaySol: 1 });
    assert.equal(outsider.typicalSolPerDay, 0);
    assert.equal(outsider.totalCeilingSolPerDay, 0);
    assert.equal(outsider.earnsSolPerDay, 0);
  });

  it("emits clear purse alerts for empty, critical, low wallet balance, and low priority purse", () => {
    const pk = Keypair.generate().publicKey.toBase58();
    const base = { role: "saver" as const, live: true, pubkey: pk, feeDaySol: 1, warnSol: 0.5, critSol: 0.1, typicalSolPerDay: 0.34 };

    assert.equal(assessPurse({ ...base, balanceLamports: 1_000_000_000, priorityPurseSol: 0.25 }).level, "ok");

    const low = assessPurse({ ...base, balanceLamports: 250_000_000, priorityPurseSol: 0.25 });
    assert.equal(low.level, "low");
    assert.ok(low.messages.some((m) => /PURSE LOW/i.test(m) && m.includes(`solana airdrop 2 ${pk}`)));

    const crit = assessPurse({ ...base, balanceLamports: 50_000_000, priorityPurseSol: 0.25 });
    assert.equal(crit.level, "critical");
    assert.ok(crit.messages.some((m) => /PURSE CRITICAL/i.test(m)));

    const empty = assessPurse({ ...base, balanceLamports: 0, priorityPurseSol: 0.25 });
    assert.equal(empty.level, "empty");
    assert.ok(empty.messages.some((m) => /PURSE EMPTY/i.test(m)));

    const prioLow = assessPurse({ ...base, balanceLamports: 2_000_000_000, priorityPurseSol: 0.01 });
    assert.equal(prioLow.level, "low");
    assert.ok(prioLow.messages.some((m) => /PRIORITY PURSE LOW/i.test(m)));

    assert.equal(assessPurse({ ...base, role: "outsider", balanceLamports: 0 }).level, "ok");
  });

  it("formats a plain-English summary stating role, mode, cost, 0 earnings, and never prints secrets", async () => {
    const { manifest } = await loadKitManifest(null);
    const pins = pinsOf(loadRewriteConfig(manifest, {}));
    const opts = parseKitArgs([], {});
    const cost = estimateDailyCost({ role: opts.role, nodeCount: 1, rpm: opts.rpm, feeDaySol: opts.feeDaySol });
    const text = formatPlainSummary({
      opts,
      manifestLabel: "shipped devnet-launch.json",
      pins,
      pubkey: "FakePubkey111111111111111111111111111111111",
      keyPath: "/tmp/key.json",
      keyCreated: true,
      balanceLamports: 1_500_000_000,
      cost,
    }).join("\n");
    assert.match(text, /DRY RUN/);
    assert.match(text, /devnet ONLY/);
    assert.match(text, /0\.34 devnet SOL\/day/);
    assert.match(text, /Earns:\s+0 SOL\/day/);
    assert.match(text, /secret key is never printed/i);
  });
});

describe("keeper-kit dry-run guarantees and mock-RPC end-to-end run", () => {
  it("defaults to dry-run, ignores LEAN_LIVE=1 without --live, and lets --dry-run/DRY_RUN win over --live", () => {
    const def = parseKitArgs([], { LEAN_LIVE: "1" });
    assert.equal(def.live, false);
    assert.equal(def.ignoredLiveEnv, true);

    const live = parseKitArgs(["--live"], {});
    assert.equal(live.live, true);

    const forcedFlag = parseKitArgs(["--live", "--dry-run"], {});
    assert.equal(forcedFlag.live, false);
    assert.equal(forcedFlag.dryForcedBy, "--dry-run");

    const forcedEnv = parseKitArgs(["--live"], { DRY_RUN: "1" });
    assert.equal(forcedEnv.live, false);
    assert.ok(forcedEnv.dryForcedBy);

    const outsiderLive = parseKitArgs(["--role", "outsider", "--live"], {});
    assert.equal(outsiderLive.live, false);
  });

  it("dryGuardConnection blocks every send method while allowing reads", async () => {
    const fake = {
      getGenesisHash: async () => DEVNET_GENESIS,
      sendRawTransaction: async () => "sig",
      sendTransaction: async () => "sig",
      sendEncodedTransaction: async () => "sig",
    } as unknown as Connection;
    const guarded = dryGuardConnection(fake);
    assert.equal(await guarded.getGenesisHash(), DEVNET_GENESIS);
    for (const fn of ["sendRawTransaction", "sendTransaction", "sendEncodedTransaction"] as const) {
      await assert.rejects(
        () => (guarded as any)[fn](Buffer.alloc(1)),
        (e: unknown) => e instanceof KitRefusalError && /DRY RUN GUARD/i.test(e.message),
      );
    }
  });

  it("runs a dry-run loop against a mock devnet RPC, warns on low purse, never prints key bytes, and sends nothing", async () => {
    const rpc = await startMockRpc({ genesis: DEVNET_GENESIS, balanceLamports: 200_000_000 });
    const dir = mkTmp();
    const keyFile = path.join(dir, ".percolator-keeper", "devnet-keypair.json");
    const healthFile = path.join(dir, "health.json");
    fs.writeFileSync(healthFile, "{}\n");
    const logs: string[] = [];
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 450);

    try {
      const opts = parseKitArgs(
        ["--rpc", `${rpc.url}/?api-key=MOCK_SECRET_XYZ`, "--health", healthFile],
        {},
        dir,
      );
      const result = await runKeeperKit(opts, {
        env: {},
        log: (l) => logs.push(l),
        signal: ac.signal,
        heartbeatMs: 10_000,
      });

      assert.equal(result.live, false);
      assert.equal(result.keyCreated, true);
      assert.ok(result.pubkey);
      assert.equal(result.balanceLamports, 200_000_000);
      assert.ok(rpc.methods.includes("getGenesisHash"));
      assert.ok(rpc.methods.includes("getBalance"));
      assert.equal(
        rpc.methods.some((m) => /send/i.test(m)),
        false,
        `dry run must send zero transactions, saw: ${rpc.methods.join(", ")}`,
      );

      // Verify neither keypair secret bytes nor RPC API key ever appeared in any log line.
      const rawKeyText = fs.readFileSync(keyFile, "utf8").trim();
      const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(rawKeyText)));
      const secretB58 = bs58.encode(kp.secretKey);
      const allLogs = logs.join("\n");
      assert.equal(allLogs.includes(rawKeyText), false, "raw JSON secret key must never be logged");
      assert.equal(allLogs.includes(secretB58), false, "base58 secret key must never be logged");
      assert.equal(allLogs.includes("MOCK_SECRET_XYZ"), false, "RPC API key must never be logged");
      assert.match(allLogs, /PURSE LOW/);
      assert.match(allLogs, /Earns:\s+0 SOL\/day/);
      assert.equal(fs.existsSync(healthFile), true);
    } finally {
      await rpc.close();
    }
  });
});

describe("keeper-kit CLI from an empty folder", () => {
  it("runs --explain and refuses --cluster mainnet cleanly from a brand-new empty directory", () => {
    const emptyDir = mkTmp("empty-stranger-");

    const ok = spawnSync(process.execPath, [BIN_PATH, "--explain"], {
      cwd: emptyDir,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: emptyDir },
    });
    assert.equal(ok.status, 0, `expected exit 0, stderr: ${ok.stderr}`);
    assert.match(ok.stdout, /Percolator Devnet Keeper Kit/);
    assert.match(ok.stdout, /Earns:\s+0 SOL\/day/);
    assert.match(ok.stdout, /DRY RUN/);

    const refused = spawnSync(process.execPath, [BIN_PATH, "--cluster", "mainnet"], {
      cwd: emptyDir,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: emptyDir, CONFIRM_MAINNET: "yes" },
    });
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /REFUSED.*mainnet/i);
  });
});
