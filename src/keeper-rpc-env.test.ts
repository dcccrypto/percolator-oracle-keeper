/**
 * Keeper-only RPC env (keeper-rpc-env.ts): KEEPER_* names win, unset = unchanged, strict mode refuses shared/missing,
 * nothing logs a value. The last block spawns the REAL entry point (src/cross-cluster.ts) so reverting the wiring fails
 * a test (the recurring "correct helper nobody calls" defect); only loopback / unroutable URLs are used and every case
 * exits during env validation, before any network I/O.
 *
 * Run with: node --import tsx/esm --test src/keeper-rpc-env.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { APP_RPC_ENV_NAMES, applyKeeperRpcEnv, describeKeeperRpcEnv, endpointIdentity, resolveKeeperRpcEnv } from "./keeper-rpc-env.ts";

const SHARED_DEV = "https://devnet.example-rpc.test/?api-key=SHAREDKEY1";
const SHARED_MAIN = "https://mainnet.example-rpc.test/?api-key=SHAREDKEY2";
const KEEPER_DEV = "https://devnet.example-rpc.test/?api-key=KEEPERKEY1";
const KEEPER_MAIN = "https://mainnet.other-rpc.test/v1/KEEPERKEY2";

describe("resolveKeeperRpcEnv", () => {
  it("no KEEPER_* names: the generic names are used unchanged (today's behaviour)", () => {
    const env = { MAINNET_RPC_URL: SHARED_MAIN, DEVNET_RPC_URL: SHARED_DEV, MAINNET_RPC_FALLBACK_URLS: "https://a.test" } as Record<string, string | undefined>;
    const before = { ...env };
    const r = applyKeeperRpcEnv(env);
    assert.deepEqual(env, before, "env unchanged");
    assert.equal(r.mainnet.source, "MAINNET_RPC_URL");
    assert.equal(r.devnet.source, "DEVNET_RPC_URL");
    assert.equal(r.devnetFallbacks.source, null);
    assert.deepEqual(r.problems, []);
  });

  it("KEEPER_* names win and are written back into the generic names", () => {
    const env: Record<string, string | undefined> = {
      MAINNET_RPC_URL: SHARED_MAIN, DEVNET_RPC_URL: SHARED_DEV,
      KEEPER_MAINNET_RPC_URL: KEEPER_MAIN, KEEPER_DEVNET_RPC_URL: ` ${KEEPER_DEV} `,
      DEVNET_RPC_FALLBACK_URLS: "https://shared-fallback.test", KEEPER_DEVNET_RPC_FALLBACK_URLS: "https://keeper-fallback.test",
      KEEPER_MAINNET_RPC_FALLBACK_URLS: "https://keeper-main-fallback.test",
    };
    const r = applyKeeperRpcEnv(env);
    assert.equal(env.MAINNET_RPC_URL, KEEPER_MAIN);
    assert.equal(env.DEVNET_RPC_URL, KEEPER_DEV, "trimmed");
    assert.equal(env.DEVNET_RPC_FALLBACK_URLS, "https://keeper-fallback.test");
    assert.equal(env.MAINNET_RPC_FALLBACK_URLS, "https://keeper-main-fallback.test");
    assert.equal(r.mainnet.source, "KEEPER_MAINNET_RPC_URL");
    assert.equal(r.devnet.source, "KEEPER_DEVNET_RPC_URL");
  });

  it("an empty / whitespace KEEPER_* value does not shadow the generic name", () => {
    const r = resolveKeeperRpcEnv({ KEEPER_DEVNET_RPC_URL: "  ", DEVNET_RPC_URL: SHARED_DEV });
    assert.equal(r.devnet.source, "DEVNET_RPC_URL");
    assert.equal(r.devnet.url, SHARED_DEV);
  });

  it("devnet fallback precedence: KEEPER_DEVNET_RPC_FALLBACK_URLS > DEVNET_RPC_FALLBACK_URLS > RPC_FALLBACK_URLS", () => {
    assert.equal(resolveKeeperRpcEnv({ RPC_FALLBACK_URLS: "c" }).devnetFallbacks.source, "RPC_FALLBACK_URLS");
    assert.equal(resolveKeeperRpcEnv({ RPC_FALLBACK_URLS: "c", DEVNET_RPC_FALLBACK_URLS: "b" }).devnetFallbacks.source, "DEVNET_RPC_FALLBACK_URLS");
    assert.equal(resolveKeeperRpcEnv({ RPC_FALLBACK_URLS: "c", DEVNET_RPC_FALLBACK_URLS: "b", KEEPER_DEVNET_RPC_FALLBACK_URLS: "a" }).devnetFallbacks.source, "KEEPER_DEVNET_RPC_FALLBACK_URLS");
    // `off` passes through untouched (rpc-failover.ts reads it as "disabled")
    const env: Record<string, string | undefined> = { KEEPER_DEVNET_RPC_FALLBACK_URLS: "off" };
    applyKeeperRpcEnv(env);
    assert.equal(env.DEVNET_RPC_FALLBACK_URLS, "off");
  });

  it("non-strict: a keeper endpoint equal to an app RPC variable is a warning, not a refusal", () => {
    const env: Record<string, string | undefined> = { DEVNET_RPC_URL: SHARED_DEV, MAINNET_RPC_URL: SHARED_MAIN, NEXT_PUBLIC_RPC_URL: SHARED_DEV + "&x=1" };
    const r = applyKeeperRpcEnv(env);
    assert.equal(r.problems.length, 1);
    assert.match(r.problems[0], /keeper devnet RPC \(DEVNET_RPC_URL\) is the same endpoint as app variable NEXT_PUBLIC_RPC_URL/);
    assert.ok(!r.problems[0].includes("SHAREDKEY"), "never echoes a key");
  });

  it("strict: refuses when a KEEPER_* primary is missing (names only)", () => {
    const env: Record<string, string | undefined> = { KEEPER_RPC_DEDICATED_ONLY: "true", KEEPER_MAINNET_RPC_URL: KEEPER_MAIN, DEVNET_RPC_URL: SHARED_DEV };
    assert.throws(() => applyKeeperRpcEnv(env), (e: Error) => /KEEPER_DEVNET_RPC_URL is not set/.test(e.message) && !e.message.includes("KEY"));
    assert.equal(env.DEVNET_RPC_URL, SHARED_DEV, "nothing written on refusal");
  });

  it("strict: refuses a keeper key shared with the app (same host + api-key), accepts a different key on the same host", () => {
    const base = { KEEPER_RPC_DEDICATED_ONLY: "1", KEEPER_MAINNET_RPC_URL: KEEPER_MAIN, KEEPER_DEVNET_RPC_URL: KEEPER_DEV };
    assert.throws(() => applyKeeperRpcEnv({ ...base, NEXT_PUBLIC_SOLANA_RPC_URL: KEEPER_DEV }), /same endpoint as app variable NEXT_PUBLIC_SOLANA_RPC_URL/);
    assert.doesNotThrow(() => applyKeeperRpcEnv({ ...base, NEXT_PUBLIC_SOLANA_RPC_URL: SHARED_DEV }));
    // extra app names can be declared; malformed names are ignored
    assert.throws(() => applyKeeperRpcEnv({ ...base, MY_APP_RPC: KEEPER_MAIN, KEEPER_RPC_APP_ENV_NAMES: "MY_APP_RPC, bad-name" }), /MY_APP_RPC/);
  });

  it("strict mode values: true/1/yes/on (any case) enable it, anything else does not", () => {
    for (const v of ["true", "1", "YES", "On"]) assert.equal(resolveKeeperRpcEnv({ KEEPER_RPC_DEDICATED_ONLY: v }).dedicatedOnly, true, v);
    for (const v of ["", "0", "false", "off", "nope"]) assert.equal(resolveKeeperRpcEnv({ KEEPER_RPC_DEDICATED_ONLY: v }).dedicatedOnly, false, v);
  });

  it("endpointIdentity: host + path + api-key, case-insensitive host, trailing slash ignored", () => {
    assert.equal(endpointIdentity("https://Devnet.Example-RPC.test/?api-key=K"), endpointIdentity("https://devnet.example-rpc.test?api-key=K&foo=1"));
    assert.notEqual(endpointIdentity("https://h.test/?api-key=K1"), endpointIdentity("https://h.test/?api-key=K2"));
    assert.notEqual(endpointIdentity("https://h.test/v1/K1"), endpointIdentity("https://h.test/v1/K2"), "path-embedded keys differ");
    assert.equal(endpointIdentity("not a url "), "not a url");
  });

  it("describeKeeperRpcEnv prints names, never values", () => {
    const line = describeKeeperRpcEnv(resolveKeeperRpcEnv({ KEEPER_DEVNET_RPC_URL: KEEPER_DEV, MAINNET_RPC_URL: SHARED_MAIN }));
    assert.equal(line, "rpc env: mainnet from MAINNET_RPC_URL, devnet from KEEPER_DEVNET_RPC_URL, fallbacks mainnet unset / devnet unset");
    assert.ok(!/KEY\d|https?:/.test(line));
  });

  it("the app-name list covers the launch app's public RPC variables", () => {
    for (const n of ["NEXT_PUBLIC_RPC_URL", "NEXT_PUBLIC_SOLANA_RPC_URL", "NEXT_PUBLIC_HELIUS_RPC_URL"]) assert.ok(APP_RPC_ENV_NAMES.includes(n), n);
  });
});

// ── wiring: the real entry point ─────────────────────────────────────────────
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SPAWN_TIMEOUT_MS = 180_000;
function runEntry(entry: string, env: Record<string, string>): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const clean: Record<string, string | undefined> = { ...process.env };
    for (const k of Object.keys(clean)) if (/RPC_URL|RPC_FALLBACK|KEEPER_RPC_|NEXT_PUBLIC_/.test(k)) delete clean[k];
    const child = spawn(process.execPath, ["--import", "tsx/esm", path.join(ROOT, entry)], {
      cwd: ROOT,
      env: { ...clean, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const kill = setTimeout(() => child.kill("SIGKILL"), SPAWN_TIMEOUT_MS);
    child.on("close", (code) => { clearTimeout(kill); resolve({ code, out }); });
  });
}

describe("entry points use the keeper-only RPC env", { concurrency: true }, () => {
  it("cross-cluster.ts: KEEPER_DEVNET_RPC_URL wins over DEVNET_RPC_URL (its http:// value is what the scheme check refuses)", { timeout: SPAWN_TIMEOUT_MS + 10_000 }, async () => {
    const { code, out } = await runEntry("src/cross-cluster.ts", {
      MAINNET_RPC_URL: "https://127.0.0.1:1/rpc",
      DEVNET_RPC_URL: "https://127.0.0.1:1/rpc",
      KEEPER_DEVNET_RPC_URL: "http://192.0.2.1:1/rpc?api-key=SECRETVALUE",
      ALLOW_INSECURE_LOCAL_RPC: "",
    });
    assert.equal(code, 1, out.slice(0, 600));
    assert.match(out, /rpc env: mainnet from MAINNET_RPC_URL, devnet from KEEPER_DEVNET_RPC_URL/);
    assert.match(out, /DEVNET_RPC_URL must use secure https protocol/);
    assert.ok(!out.includes("SECRETVALUE"), "the keeper URL is never echoed");
  });

  it("cross-cluster.ts: KEEPER_RPC_DEDICATED_ONLY refuses the boot when only the generic names are set", { timeout: SPAWN_TIMEOUT_MS + 10_000 }, async () => {
    const { code, out } = await runEntry("src/cross-cluster.ts", {
      MAINNET_RPC_URL: "https://127.0.0.1:1/rpc?api-key=SECRETVALUE",
      DEVNET_RPC_URL: "https://127.0.0.1:1/rpc?api-key=SECRETVALUE",
      KEEPER_RPC_DEDICATED_ONLY: "true",
    });
    assert.equal(code, 1, out.slice(0, 600));
    assert.match(out, /\[fatal\] keeper RPC env refused: KEEPER_RPC_DEDICATED_ONLY: KEEPER_MAINNET_RPC_URL is not set; KEEPER_RPC_DEDICATED_ONLY: KEEPER_DEVNET_RPC_URL is not set/);
    assert.ok(!out.includes("SECRETVALUE"));
  });

  it("pusher.ts: KEEPER_RPC_DEDICATED_ONLY refuses the boot the same way", { timeout: SPAWN_TIMEOUT_MS + 10_000 }, async () => {
    const { code, out } = await runEntry("src/pusher.ts", {
      MAINNET_RPC_URL: "https://127.0.0.1:1/rpc",
      DEVNET_RPC_URL: "https://127.0.0.1:1/rpc",
      KEEPER_RPC_DEDICATED_ONLY: "true",
    });
    assert.equal(code, 1, out.slice(0, 600));
    assert.match(out, /keeper RPC env refused: .*KEEPER_MAINNET_RPC_URL is not set/);
  });
});
