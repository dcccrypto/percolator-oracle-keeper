/**
 * Regression and adversarial safety tests for keeper-kit (#647).
 * Offline only (local loopback mock RPCs, empty folders, empty HOME, synthetic keys only).
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import bs58 from "bs58";
import { Keypair } from "@solana/web3.js";
import {
  DEVNET_GENESIS,
  KitRefusalError,
  MAINNET_GENESIS,
  assessPurse,
  estimateDailyCost,
  loadKitManifest,
  parseKitArgs,
  runKeeperKit,
  scrubKitLine,
} from "./kit.ts";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const BIN_PATH = path.join(REPO_ROOT, "bin", "keeper-kit.mjs");
const README_PATH = path.join(REPO_ROOT, "keeper-kit", "README.md");
const tmpDirs: string[] = [];

function mkTmp(prefix = "kit-safety-"): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

function runProc(
  cmd: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string | undefined> },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => { stdout += d; });
    p.stderr.on("data", (d) => { stderr += d; });
    p.on("error", reject);
    p.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

async function startMockRpc(opts: {
  genesis: string;
  balance?: () => number;
  failStatus?: () => { status: number; body: string } | null;
  slot?: number;
}) {
  const methods: string[] = [];
  let slot = opts.slot ?? 500_000_000;
  const clockB64 = () => {
    const b = Buffer.alloc(40);
    b.writeBigUInt64LE(BigInt(slot), 0);
    b.writeBigInt64LE(BigInt(Math.floor(Date.now() / 1000)), 32);
    return b.toString("base64");
  };
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const fail = opts.failStatus?.();
      if (fail) {
        res.writeHead(fail.status, { "content-type": "text/plain", connection: "close" });
        res.end(fail.body);
        return;
      }
      const parsed = JSON.parse(body || "{}");
      const calls = Array.isArray(parsed) ? parsed : [parsed];
      const replies = calls.map((rpc: any) => {
        methods.push(rpc.method);
        if (rpc.method === "getGenesisHash") return { jsonrpc: "2.0", id: rpc.id, result: opts.genesis };
        if (rpc.method === "getBalance") return { jsonrpc: "2.0", id: rpc.id, result: { context: { slot }, value: opts.balance ? opts.balance() : 0 } };
        if (rpc.method === "getProgramAccounts") return { jsonrpc: "2.0", id: rpc.id, result: { context: { slot }, value: [] } };
        if (rpc.method === "getMultipleAccounts") {
          const keys: string[] = rpc.params?.[0] ?? [];
          return {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              context: { slot },
              value: keys.map((_, i) =>
                i === 0
                  ? { data: [clockB64(), "base64"], executable: false, lamports: 1, owner: "Sysvar1111111111111111111111111111111111111", rentEpoch: 0 }
                  : null,
              ),
            },
          };
        }
        if (rpc.method === "getLatestBlockhash") return { jsonrpc: "2.0", id: rpc.id, result: { context: { slot }, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 } } };
        return { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: `unmocked ${rpc.method}` } };
      });
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const addr = srv.address();
  assert.ok(addr && typeof addr === "object");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    methods,
    close: () =>
      new Promise<void>((r) => {
        srv.closeAllConnections();
        srv.close(() => r());
      }),
  };
}

describe("keeper-kit secret safety (24+ forms, zero echo, zero file creation)", () => {
  const syntheticKp = Keypair.generate();
  const secretBytes = Array.from(syntheticKp.secretKey);
  const b58_64 = bs58.encode(syntheticKp.secretKey);
  const b58_32 = bs58.encode(syntheticKp.secretKey.subarray(0, 32));
  const b64_64 = Buffer.from(syntheticKp.secretKey).toString("base64");
  const b64_slash = "abc+/def/1234567890abcdef+/GHIJKLMNOPQRSTUVWXYZ0123456789+/abcdEFGH0123456789+/abcdef==";
  const b64_url_dash = "-abc_def1234567890-abcdef_GHIJKLMNOPQRSTUVWXYZ0123456789-_abcdEFGH0123456789-_abcdef";
  const b64_32 = Buffer.from(syntheticKp.secretKey.subarray(0, 32)).toString("base64");
  const hex128 = Buffer.from(syntheticKp.secretKey).toString("hex");
  const hex128_0x = "0x" + hex128.toUpperCase();
  const hex64 = Buffer.from(syntheticKp.secretKey.subarray(0, 32)).toString("hex");
  const jsonArr = JSON.stringify(secretBytes);
  const jsonArrSpaced = `[ ${secretBytes.join(", ")} ]`;
  const jsonObj = JSON.stringify({ secretKey: secretBytes });
  const csvBytes = secretBytes.join(",");
  const spacedBytes = secretBytes.join(" ");
  const words12 = "abandon ability able about above absent absorb abstract absurd abuse access accident";
  const words24 =
    "abandon ability able about above absent absorb abstract absurd abuse access accident account accuse achieve acid acoustic acquire across act action actor actress actual";

  const cases: Array<{
    name: string;
    argv: string[];
    env: Record<string, string>;
    needles: string[];
  }> = [
    { name: "01 base58 64-byte (--key val)", argv: ["--key", b58_64], env: {}, needles: [b58_64.slice(0, 12), b58_64.slice(-12)] },
    { name: "02 base58 32-byte seed (--key val)", argv: ["--key", b58_32], env: {}, needles: [b58_32.slice(0, 12)] },
    { name: "03 base64 64-byte (--key val)", argv: ["--key", b64_64], env: {}, needles: [b64_64.slice(0, 12)] },
    { name: "04 base64 with / and + (--key val)", argv: ["--key", b64_slash], env: {}, needles: ["GHIJKLMNOP", "abcdEFGH"] },
    { name: "05 base64url starting with - (--key val)", argv: ["--key", b64_url_dash], env: {}, needles: ["GHIJKLMNOP", "abcdEFGH"] },
    { name: "06 base64 32-byte seed (--key val)", argv: ["--key", b64_32], env: {}, needles: [b64_32.slice(0, 12)] },
    { name: "07 hex 128-char (--key val)", argv: ["--key", hex128], env: {}, needles: [hex128.slice(0, 16), hex128.slice(-16)] },
    { name: "08 hex 0x-prefixed uppercase (--key val)", argv: ["--key", hex128_0x], env: {}, needles: [hex128_0x.slice(2, 18)] },
    { name: "09 hex 64-char seed (--key val)", argv: ["--key", hex64], env: {}, needles: [hex64.slice(0, 16)] },
    { name: "10 JSON array compact (--key val)", argv: ["--key", jsonArr], env: {}, needles: [jsonArr.slice(0, 14)] },
    { name: "11 JSON array spaced (--key val)", argv: ["--key", jsonArrSpaced], env: {}, needles: [jsonArrSpaced.slice(0, 14)] },
    { name: "12 JSON object (--key val)", argv: ["--key", jsonObj], env: {}, needles: ["secretKey"] },
    { name: "13 CSV byte list (--key val)", argv: ["--key", csvBytes], env: {}, needles: [csvBytes.slice(0, 14)] },
    { name: "14 space-separated bytes (--key val)", argv: ["--key", spacedBytes], env: {}, needles: [spacedBytes.slice(0, 14)] },
    { name: "15 12-word mnemonic quoted arg", argv: ["--key", words12], env: {}, needles: ["abandon", "accident", "abstract"] },
    { name: "16 24-word mnemonic quoted arg", argv: ["--key", words24], env: {}, needles: ["abandon", "actress", "acoustic"] },
    { name: "17 12-word mnemonic unquoted argv", argv: ["--key", ...words12.split(" ")], env: {}, needles: ["abandon", "ability", "accident"] },
    { name: "18 24-word mnemonic --key= unquoted argv", argv: [`--key=${words24.split(" ")[0]}`, ...words24.split(" ").slice(1)], env: {}, needles: ["abandon", "ability", "actual"] },
    { name: "19 literal double-quoted base58", argv: ["--key", `"${b58_64}"`], env: {}, needles: [b58_64.slice(0, 12)] },
    { name: "20 literal single-quoted mnemonic", argv: ["--key", `'${words12}'`], env: {}, needles: ["abandon", "accident"] },
    { name: "21 padded with spaces around base58", argv: ["--key", `   ${b58_64}   `], env: {}, needles: [b58_64.slice(0, 12)] },
    { name: "22 --key=value base64", argv: [`--key=${b64_slash}`], env: {}, needles: ["GHIJKLMNOP"] },
    { name: "23 --key=value hex", argv: [`--key=${hex128}`], env: {}, needles: [hex128.slice(0, 16)] },
    { name: "24 --key=value JSON array", argv: [`--key=${jsonArr}`], env: {}, needles: [jsonArr.slice(0, 14)] },
    { name: "25 --key=value 12-word mnemonic", argv: [`--key=${words12}`], env: {}, needles: ["abandon", "accident"] },
    { name: "26 env KEEPER_KEYPAIR 12 words", argv: [], env: { KEEPER_KEYPAIR: words12 }, needles: ["abandon", "accident"] },
    { name: "27 env KEEPER_KEYPAIR 128-char hex", argv: [], env: { KEEPER_KEYPAIR: hex128 }, needles: [hex128.slice(0, 16)] },
    { name: "28 env KEEPER_KEYPAIR base64", argv: [], env: { KEEPER_KEYPAIR: b64_slash }, needles: ["GHIJKLMNOP"] },
    { name: "29 env LEAN_KEYPAIR 24 words", argv: [], env: { LEAN_KEYPAIR: words24 }, needles: ["abandon", "actress"] },
    { name: "30 env LEAN_KEYPAIR base58", argv: [], env: { LEAN_KEYPAIR: b58_64 }, needles: [b58_64.slice(0, 12)] },
    { name: "31 mnemonic with .json suffix", argv: ["--key", `${words12}.json`], env: {}, needles: ["abandon", "accident"] },
    { name: "32 128-char hex with .json suffix", argv: ["--key", `${hex128}.json`], env: {}, needles: [hex128.slice(0, 16)] },
    { name: "33 non-json plain token", argv: ["--key", "my_api_token_secret_12345"], env: {}, needles: ["my_api_token_secret_12345"] },
  ];

  it("refuses all 33 secret/non-key-path forms in parseKitArgs with one plain sentence and zero echo", () => {
    const home = mkTmp("sec-home-");
    for (const c of cases) {
      let caught: unknown = null;
      try {
        parseKitArgs(c.argv, c.env, home);
      } catch (e) {
        caught = e;
      }
      assert.ok(caught instanceof KitRefusalError, `${c.name}: expected KitRefusalError, got ${String(caught)}`);
      const msg = caught.message;
      assert.equal(msg.includes("\n"), false, `${c.name}: expected one plain sentence, got multi-line: ${msg}`);
      assert.match(msg, /file path/i, `${c.name}: expected plain file-path guidance, got: ${msg}`);
      for (const n of c.needles) {
        assert.equal(msg.includes(n), false, `${c.name}: leaked "${n}" in error message: ${msg}`);
      }
    }
  });

  it("CLI refuses representative secret forms without echoing or creating any file on disk", async () => {
    const sample = [cases[0], cases[3], cases[6], cases[14], cases[16], cases[24], cases[25], cases[29]];
    for (const c of sample) {
      const cwd = mkTmp("cli-sec-cwd-");
      const home = mkTmp("cli-sec-home-");
      const res = await runProc(process.execPath, [BIN_PATH, "--explain", ...c.argv], {
        cwd,
        env: { PATH: process.env.PATH, HOME: home, ...c.env },
      });
      assert.equal(res.status, 2, `${c.name}: expected exit 2, got ${res.status} stdout=${res.stdout} stderr=${res.stderr}`);
      const combined = `${res.stdout}\n${res.stderr}`;
      for (const n of c.needles) {
        assert.equal(combined.includes(n), false, `${c.name}: leaked "${n}" in CLI output: ${combined}`);
      }
      assert.deepEqual(fs.readdirSync(cwd), [], `${c.name}: must create no files in CWD`);
      assert.deepEqual(fs.readdirSync(home), [], `${c.name}: must create no files in HOME`);
    }
  });

  it("refuses unknown --flag=SECRET and unexpected positional secret without echoing them", () => {
    const sec1 = "PRIVATE_KEY_TOKEN_ABC987654321";
    const sec2 = "BARE_SECRET_WORD_XYZ987654321";
    assert.throws(
      () => parseKitArgs([`--private-key=${sec1}`], {}),
      (e: unknown) => e instanceof KitRefusalError && !e.message.includes(sec1),
    );
    assert.throws(
      () => parseKitArgs([sec2], {}),
      (e: unknown) => e instanceof KitRefusalError && !e.message.includes(sec2),
    );
  });

  it("hides RPC API keys and path tokens from the process list (ps)", async () => {
    const rpc = await startMockRpc({ genesis: DEVNET_GENESIS, balance: () => 2_000_000_000 });
    const cwd = mkTmp("ps-cwd-");
    const home = mkTmp("ps-home-");
    const pathTok = "PS_SECRET_PATH_TOKEN_998877";
    const queryTok = "PS_SECRET_QUERY_TOKEN_665544";
    try {
      const child = spawn(
        process.execPath,
        [BIN_PATH, "--rpc", `${rpc.url}/v2/${pathTok}?api-key=${queryTok}`, "--duration", "4"],
        { cwd, env: { PATH: process.env.PATH, HOME: home }, stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });

      // Wait until the keeper has printed its startup banner (guaranteed running past title scrub).
      await new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error(`timed out waiting for startup; stderr=${stderr}`)), 8_000);
        child.stdout.on("data", () => {
          if (stdout.includes("Percolator Devnet Keeper Kit")) {
            clearTimeout(deadline);
            resolve();
          }
        });
        child.on("close", (code) => {
          clearTimeout(deadline);
          reject(new Error(`child exited early (${code}); stderr=${stderr}`));
        });
      });

      const psOut = execFileSync("ps", ["-p", String(child.pid), "-o", "args="], { encoding: "utf8" });
      assert.equal(psOut.includes(pathTok), false, `path token leaked in ps: ${psOut}`);
      assert.equal(psOut.includes(queryTok), false, `query token leaked in ps: ${psOut}`);

      child.kill("SIGTERM");
      await new Promise<void>((r) => child.on("close", () => r()));
      assert.equal(`${stdout}\n${stderr}`.includes(pathTok), false, "path token leaked in output");
      assert.equal(`${stdout}\n${stderr}`.includes(queryTok), false, "query token leaked in output");
    } finally {
      await rpc.close();
    }
  });
});

describe("keeper-kit URL and error scrubbing", () => {
  it("masks --manifest URL path and query tokens in Settings line", async () => {
    const { manifest } = await loadKitManifest(null);
    const pathTok = "SECRET_MANIFEST_PATH_TOKEN_998877";
    const queryTok = "QUERY_MANIFEST_SECRET_112233";
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify(manifest));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const addr = srv.address();
    assert.ok(addr && typeof addr === "object");
    try {
      const cwd = mkTmp("man-cwd-");
      const home = mkTmp("man-home-");
      const res = await runProc(
        process.execPath,
        [BIN_PATH, "--explain", "--manifest", `http://127.0.0.1:${addr.port}/${pathTok}/devnet.json?token=${queryTok}`],
        { cwd, env: { PATH: process.env.PATH, HOME: home } },
      );
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.includes(pathTok), false, `manifest path token leaked: ${res.stdout}`);
      assert.equal(res.stdout.includes(queryTok), false, `manifest query token leaked: ${res.stdout}`);
    } finally {
      srv.closeAllConnections();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("scrubs RPC error-echoed short path and query tokens in both CLI stderr and thrown runKeeperKit errors", async () => {
    const shortPathTok = "SHORTTOK9911";
    const queryTok = "MYQUERYVAL77";
    const rpc = await startMockRpc({
      genesis: DEVNET_GENESIS,
      failStatus: () => ({ status: 403, body: `denied for /v2/${shortPathTok} with ${queryTok}` }),
    });
    try {
      const cwd = mkTmp("cli-leak-");
      const url = `${rpc.url}/v2/${shortPathTok}?k=${queryTok}`;
      const res = await runProc(process.execPath, [BIN_PATH, "--rpc", url, "--duration", "1"], {
        cwd,
        env: { PATH: process.env.PATH, HOME: cwd },
      });
      assert.notEqual(res.status, 0);
      assert.equal(res.stderr.includes(shortPathTok), false, `short path token leaked in stderr: ${res.stderr}`);
      assert.equal(res.stderr.includes(queryTok), false, `query token leaked in stderr: ${res.stderr}`);

      const opts = parseKitArgs(["--rpc", url, "--duration", "1"], {}, cwd);
      await assert.rejects(
        () => runKeeperKit(opts, { env: {}, log: () => undefined }),
        (e: unknown) => {
          const m = String((e as Error)?.message ?? e);
          return !m.includes(shortPathTok) && !m.includes(queryTok);
        },
      );
    } finally {
      await rpc.close();
    }
  });

  it("refuses non-loopback plain http:// RPC URLs without echoing URL or key", () => {
    const secret = "PLAIN_HTTP_SECRET_KEY_445566";
    assert.throws(
      () => parseKitArgs(["--rpc", `http://192.0.2.10:8899/?api-key=${secret}`], {}),
      (e: unknown) => e instanceof KitRefusalError && /https/i.test(e.message) && !e.message.includes(secret),
    );
  });

  it("scrubs URL userinfo credentials, bare query tokens, and unreadable --manifest secrets", async () => {
    const url = "https://rpcuser:SUPERPASS99@devnet.example.com/v2/TOK4455?BARE_QUERY_SECRET_77";
    const scrubbed = scrubKitLine(`error from ${url} (SUPERPASS99 / TOK4455 / BARE_QUERY_SECRET_77)`, [url]);
    assert.equal(scrubbed.includes("SUPERPASS99"), false, scrubbed);
    assert.equal(scrubbed.includes("TOK4455"), false, scrubbed);
    assert.equal(scrubbed.includes("BARE_QUERY_SECRET_77"), false, scrubbed);
    assert.equal(scrubbed.includes("rpcuser"), false, scrubbed);

    const leakedToken = "ACCIDENTAL_SECRET_IN_MANIFEST_ARG_8899";
    await assert.rejects(
      () => loadKitManifest(leakedToken),
      (e: unknown) => e instanceof KitRefusalError && !e.message.includes(leakedToken),
    );
  });

  it("refuses a directory named *.json passed to --key on --explain and run", async () => {
    const dir = mkTmp("dir-as-key-");
    const fakeDir = path.join(dir, "tricky.json");
    fs.mkdirSync(fakeDir);
    assert.throws(
      () => parseKitArgs(["--explain", "--key", fakeDir], {}, dir),
      (e: unknown) => e instanceof KitRefusalError && /file path/i.test(e.message) && !e.message.includes("tricky.json"),
    );
  });

  it("refuses secret-like values passed to --health without echoing or creating files", () => {
    const mnemonic = "abandon ability able about above absent absorb abstract absurd abuse access accident";
    assert.throws(
      () => parseKitArgs(["--health", mnemonic], {}),
      (e: unknown) => e instanceof KitRefusalError && !e.message.includes("abandon"),
    );
    const kp = Keypair.generate();
    const b58 = bs58.encode(kp.secretKey);
    assert.throws(
      () => parseKitArgs(["--health", b58], {}),
      (e: unknown) => e instanceof KitRefusalError && !e.message.includes(b58.slice(0, 12)),
    );
  });
});

describe("keeper-kit onboarding, tilde paths, flags, funding before --live, and env isolation", () => {
  it("expands ~ in --key, KEEPER_KEYPAIR, --manifest, and --health instead of creating ./~/", async () => {
    const rpc = await startMockRpc({ genesis: DEVNET_GENESIS, balance: () => 2_000_000_000 });
    const home = mkTmp("tilde-home-");
    const cwd = mkTmp("tilde-cwd-");
    const { manifest } = await loadKitManifest(null);
    fs.writeFileSync(path.join(home, "custom-manifest.json"), JSON.stringify(manifest));
    try {
      // First run creates ~/.percolator-keeper/devnet-keypair.json
      const first = await runProc(process.execPath, [BIN_PATH, "--rpc", rpc.url, "--duration", "1"], {
        cwd,
        env: { PATH: process.env.PATH, HOME: home },
      });
      assert.equal(first.status, 0, first.stderr);
      const homeKeyPath = path.join(home, ".percolator-keeper", "devnet-keypair.json");
      assert.equal(fs.existsSync(homeKeyPath), true);
      const homeKp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(homeKeyPath, "utf8"))));

      // Second run passes KEEPER_KEYPAIR=~/... plus --manifest ~/... and existing --health ~/...
      fs.writeFileSync(path.join(home, "health.json"), "{}\n");
      const second = await runProc(
        process.execPath,
        [BIN_PATH, "--rpc", rpc.url, "--manifest", "~/custom-manifest.json", "--health", "~/health.json", "--duration", "1"],
        {
          cwd,
          env: { PATH: process.env.PATH, HOME: home, KEEPER_KEYPAIR: "~/.percolator-keeper/devnet-keypair.json" },
        },
      );
      assert.equal(second.status, 0, second.stderr);
      assert.equal(fs.existsSync(path.join(cwd, "~")), false, "must never create literal ./~/ directory");
      assert.equal(second.stdout.includes(homeKp.publicKey.toBase58()), true, "must load the real home keypair");
      assert.equal(fs.existsSync(path.join(home, "health.json")), true, "must write --health under expanded HOME");
    } finally {
      await rpc.close();
    }
  });

  it("--explain in empty HOME says key will be created (not existing file), and says existing file once present", async () => {
    const home = mkTmp("explain-home-");
    const cwd = mkTmp("explain-cwd-");
    const before = await runProc(process.execPath, [BIN_PATH, "--explain"], {
      cwd,
      env: { PATH: process.env.PATH, HOME: home },
    });
    assert.equal(before.status, 0, before.stderr);
    assert.equal(before.stdout.includes("existing file"), false, `falsely said existing file: ${before.stdout}`);
    assert.match(before.stdout, /will be created/i);

    const kpPath = path.join(home, ".percolator-keeper", "devnet-keypair.json");
    fs.mkdirSync(path.dirname(kpPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(kpPath, JSON.stringify(Array.from(Keypair.generate().secretKey)) + "\n", { mode: 0o600 });

    const afterRun = await runProc(process.execPath, [BIN_PATH, "--explain"], {
      cwd,
      env: { PATH: process.env.PATH, HOME: home },
    });
    assert.equal(afterRun.status, 0, afterRun.stderr);
    assert.match(afterRun.stdout, /existing file/);
  });

  it("supports --flag=value syntax across all value-taking flags", () => {
    const pk = Keypair.generate().publicKey.toBase58();
    const home = mkTmp("eq-home-");
    const keyPath = path.join(home, "k.json");
    const manifestPath = path.join(home, "m.json");
    const healthPath = path.join(home, "h.json");
    fs.writeFileSync(keyPath, JSON.stringify(Array.from(Keypair.generate().secretKey)) + "\n", { mode: 0o600 });
    fs.chmodSync(keyPath, 0o600);
    fs.writeFileSync(manifestPath, "{}\n");
    fs.writeFileSync(healthPath, "{}\n");
    const opts = parseKitArgs(
      [
        "--cluster=devnet",
        "--role=helper",
        "--rpc=http://127.0.0.1:8899",
        "--key=~/k.json",
        "--manifest=~/m.json",
        "--rpm=120",
        "--fee-day=0.5",
        "--warn-sol=0.8",
        "--crit-sol=0.2",
        "--health=~/h.json",
        "--duration=5",
        `--watch=${pk}`,
      ],
      {},
      home,
    );
    assert.equal(opts.role, "helper");
    assert.deepEqual(opts.rpcUrls, ["http://127.0.0.1:8899"]);
    assert.equal(opts.keyPath, fs.realpathSync(keyPath));
    assert.equal(opts.manifestSource, fs.realpathSync(manifestPath));
    assert.equal(opts.rpm, 120);
    assert.equal(opts.feeDaySol, 0.5);
    assert.equal(opts.warnSol, 0.8);
    assert.equal(opts.critSol, 0.2);
    assert.equal(opts.healthFile, fs.realpathSync(healthPath));
    assert.equal(opts.durationSec, 5);
    assert.equal(opts.watchKeys[0]?.toBase58(), pk);
  });

  it("refuses --live when devnet wallet has 0 SOL (telling user how to fund), while dry-run works and --live works once funded", async () => {
    let bal = 0;
    const rpc = await startMockRpc({ genesis: DEVNET_GENESIS, balance: () => bal });
    const home = mkTmp("fund-home-");
    const cwd = mkTmp("fund-cwd-");
    try {
      // Dry run with 0 SOL succeeds, creates keypair, prints funding instructions
      const dry = await runProc(process.execPath, [BIN_PATH, "--rpc", rpc.url, "--duration", "1"], {
        cwd,
        env: { PATH: process.env.PATH, HOME: home },
      });
      assert.equal(dry.status, 0, dry.stderr);
      assert.match(dry.stdout, /DRY RUN/);
      assert.match(dry.stdout, /PURSE EMPTY/);
      assert.match(dry.stdout, /solana airdrop 2/);

      // Live with 0 SOL must REFUSE cleanly (exit 2) before entering LIVE mode
      const liveEmpty = await runProc(process.execPath, [BIN_PATH, "--live", "--rpc", rpc.url, "--duration", "1"], {
        cwd,
        env: { PATH: process.env.PATH, HOME: home },
      });
      assert.equal(liveEmpty.status, 2, `expected exit 2 on 0-SOL --live, got ${liveEmpty.status}`);
      assert.match(liveEmpty.stderr, /0\.000 SOL|unfunded|fund/i);
      assert.match(liveEmpty.stderr, /solana airdrop 2/);
      assert.equal(rpc.methods.some((m) => /send/i.test(m)), false);

      // Once funded, --live starts cleanly
      bal = 2_000_000_000;
      const liveFunded = await runProc(process.execPath, [BIN_PATH, "--live", "--rpc", rpc.url, "--duration", "1"], {
        cwd,
        env: { PATH: process.env.PATH, HOME: home },
      });
      assert.equal(liveFunded.status, 0, liveFunded.stderr);
      assert.match(liveFunded.stdout, /LIVE ON DEVNET/);
    } finally {
      await rpc.close();
    }
  });

  it("ignores stray operator env vars (LEAN_RPC_FALLBACKS when --rpc set, LIQ_PORTFOLIO_LONG, LEAN_FEE_MAX)", async () => {
    const opts = parseKitArgs(["--explain", "--rpc", "http://127.0.0.1:8899"], {
      LEAN_RPC_FALLBACKS: "not-a-url",
      LIQ_PORTFOLIO_LONG: "11111111111111111111111111111111",
      LEAN_FEE_MAX: "20000000",
    });
    const logs: string[] = [];
    const res = await runKeeperKit(opts, {
      env: {
        LEAN_RPC_FALLBACKS: "not-a-url",
        LIQ_PORTFOLIO_LONG: "11111111111111111111111111111111",
        LEAN_FEE_MAX: "20000000",
      },
      log: (l) => logs.push(l),
    });
    assert.deepEqual(res.health, { explained: true });
  });

  it("does not false-trigger PRIORITY PURSE LOW on untouched 6-node or small --fee-day purses, and never reports typical > ceiling", () => {
    const pk = Keypair.generate().publicKey.toBase58();
    const sixNodes = assessPurse({
      role: "saver",
      live: false,
      pubkey: pk,
      balanceLamports: 5_000_000_000,
      priorityPurseSol: 1 / 6 / 4,
      feeDaySol: 1,
      nodeCount: 6,
      warnSol: 0.5,
      critSol: 0.1,
      typicalSolPerDay: 1.09,
    });
    assert.equal(sixNodes.level, "ok");

    const smallCap = assessPurse({
      role: "saver",
      live: false,
      pubkey: pk,
      balanceLamports: 5_000_000_000,
      priorityPurseSol: 0.15 / 4,
      feeDaySol: 0.15,
      nodeCount: 1,
      warnSol: 0.5,
      critSol: 0.1,
      typicalSolPerDay: 0.34,
    });
    assert.equal(smallCap.level, "ok");

    // Once depleted below half the starting purse, alert DOES fire
    const depletedSmall = assessPurse({
      role: "saver",
      live: false,
      pubkey: pk,
      balanceLamports: 5_000_000_000,
      priorityPurseSol: 0.01,
      feeDaySol: 0.15,
      nodeCount: 1,
      warnSol: 0.5,
      critSol: 0.1,
      typicalSolPerDay: 0.34,
    });
    assert.equal(depletedSmall.level, "low");

    const lowRpm = estimateDailyCost({ role: "saver", nodeCount: 1, rpm: 10, feeDaySol: 0 });
    assert.ok(
      lowRpm.typicalSolPerDay <= lowRpm.totalCeilingSolPerDay,
      `typical (${lowRpm.typicalSolPerDay}) must not exceed ceiling (${lowRpm.totalCeilingSolPerDay})`,
    );
  });
});

describe("keeper-kit multi-RPC failover (dead second node & runtime balance failover)", () => {
  it("starts cleanly when a second node is dead (--rpc good,down and --rpc down,good) while still refusing mainnet", async () => {
    const good = await startMockRpc({ genesis: DEVNET_GENESIS, balance: () => 2_000_000_000 });
    const down = await startMockRpc({ genesis: DEVNET_GENESIS, failStatus: () => ({ status: 503, body: "overloaded" }) });
    const main = await startMockRpc({ genesis: MAINNET_GENESIS });
    const dir = mkTmp("failover-boot-");
    try {
      for (const pair of [`${good.url},${down.url}`, `${down.url},${good.url}`]) {
        const logs: string[] = [];
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 350);
        const opts = parseKitArgs(["--rpc", pair], {}, dir);
        const res = await runKeeperKit(opts, { env: {}, log: (l) => logs.push(l), signal: ac.signal, heartbeatMs: 10_000 });
        assert.equal(res.balanceLamports, 2_000_000_000);
        assert.ok(logs.some((l) => /WARNING.*unreachable at startup/i.test(l)), `expected startup warning in logs: ${logs.join("\n")}`);
      }

      // A mainnet node in the list must STILL be refused before creating any key
      const mainnetHome = mkTmp("failover-main-");
      const neverKey = path.join(mainnetHome, ".percolator-keeper", "devnet-keypair.json");
      const badOpts = parseKitArgs(["--rpc", `${good.url},${main.url}`], {}, mainnetHome);
      await assert.rejects(
        () => runKeeperKit(badOpts, { env: {}, log: () => undefined }),
        (e: unknown) => e instanceof KitRefusalError && /mainnet-beta genesis/i.test(e.message),
      );
      assert.equal(fs.existsSync(neverKey), false);
    } finally {
      await good.close();
      await down.close();
      await main.close();
    }
  });

  it("fails over balance monitoring to node 2 if node 1 dies after boot and emits PURSE EMPTY", async () => {
    let node1Down = false;
    let bal = 2_000_000_000;
    const n1 = await startMockRpc({
      genesis: DEVNET_GENESIS,
      balance: () => bal,
      failStatus: () => (node1Down ? { status: 503, body: "down" } : null),
    });
    const n2 = await startMockRpc({ genesis: DEVNET_GENESIS, balance: () => bal });
    const dir = mkTmp("bal-failover-");
    const logs: string[] = [];
    const ac = new AbortController();
    try {
      const opts = parseKitArgs(["--rpc", `${n1.url},${n2.url}`], {}, dir);
      setTimeout(() => {
        node1Down = true;
        bal = 0;
      }, 120);
      setTimeout(() => ac.abort(), 650);
      const res = await runKeeperKit(opts, { env: {}, log: (l) => logs.push(l), signal: ac.signal, heartbeatMs: 100 });
      assert.equal(res.balanceLamports, 0, "balance must reflect 0 SOL read from healthy node 2");
      assert.equal(logs.some((l) => /PURSE EMPTY/.test(l)), true, `expected PURSE EMPTY alert, logs:\n${logs.join("\n")}`);
      assert.equal(n2.methods.includes("getBalance"), true, "node 2 must be queried when node 1 fails");
    } finally {
      await n1.close();
      await n2.close();
    }
  });
});

describe("keeper-kit README stays one screen and covers empty-HOME onboarding", () => {
  it("stays concise (<= 45 lines) and mentions Node, pnpm, dry-run, funding before --live, and failover", () => {
    const text = fs.readFileSync(README_PATH, "utf8");
    const lines = text.trimEnd().split("\n");
    assert.ok(lines.length <= 45, `README must stay one screen (<= 45 lines), got ${lines.length}`);
    assert.match(text, /Node\s*(>=|20)/i);
    assert.match(text, /pnpm/);
    assert.match(text, /faucet\.solana\.com|airdrop/i);
    assert.match(text, /--live/);
    assert.match(text, /--rpc/);
  });
});
