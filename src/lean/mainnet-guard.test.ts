import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Keypair } from "@solana/web3.js";
import { loadLeanConfig, parseLeanCluster } from "./config.ts";
import { assertMainnetPriceSetup, assertMainnetRun, assertManifestForCluster, loadKeypairFile, mockPaths, normalizeLeanCluster, readSecretFile, resolveStackCluster, unsetPaths, withHermesKey } from "./mainnet-guard.ts";
import { PayerBalanceWatch, balanceThresholds, LAMPORTS_PER_SOL } from "./payer-balance.ts";
import { assertLeanCluster } from "./rpc.ts";
import { deployedProgramId } from "./discover.ts";
import { GENESIS_HASH } from "../rpc-failover.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = JSON.parse(fs.readFileSync(path.join(HERE, "__fixtures__/local-opened.json"), "utf8"));
const mainnetManifest = (o: Record<string, unknown> = {}) => ({ ...structuredClone(FIX), cluster: "mainnet-beta", genesisHash: GENESIS_HASH.mainnet, ...o });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "lean-guard-"));
const writeKey = (dir: string, mode: number, content?: string) => {
  const p = path.join(dir, `k${mode.toString(8)}.json`);
  fs.writeFileSync(p, content ?? JSON.stringify([...Keypair.generate().secretKey]), { mode });
  fs.chmodSync(p, mode);
  return p;
};

// ---------------------------------------------------------------- cluster names
test("mainnet-beta is accepted as the mainnet cluster (LEAN_CLUSTER and the manifest's own name)", () => {
  assert.equal(parseLeanCluster("mainnet-beta", undefined), "mainnet");
  assert.equal(parseLeanCluster(undefined, "mainnet-beta"), "mainnet");
  assert.equal(normalizeLeanCluster("MAINNET-BETA"), "mainnet");
  assert.equal(normalizeLeanCluster("moon"), null);
  assert.throws(() => parseLeanCluster("moon", undefined), /mainnet-beta/);
  // a stack manifest names its cluster in `network`
  assert.equal(loadLeanConfig({ ...FIX, cluster: undefined, network: "devnet" }, {}).cluster, "devnet");
});

// ---------------------------------------------------------------- manifest vs cluster
test("manifest of one cluster against LEAN_CLUSTER of another is refused, both ways", () => {
  assert.throws(() => assertManifestForCluster("devnet", mainnetManifest()), /is for mainnet but LEAN_CLUSTER is devnet/);
  assert.throws(() => assertManifestForCluster("mainnet", { ...FIX, cluster: "devnet", genesisHash: GENESIS_HASH.devnet }), /is for devnet but LEAN_CLUSTER is mainnet/);
  assert.throws(() => assertManifestForCluster("local", mainnetManifest()), /is for mainnet but LEAN_CLUSTER is local/);
  assert.doesNotThrow(() => assertManifestForCluster("mainnet", mainnetManifest()));
  assert.doesNotThrow(() => assertManifestForCluster("devnet", { ...FIX, cluster: "devnet" }));
});
test("manifest genesisHash must be the cluster's own; mainnet manifests MUST carry it", () => {
  assert.throws(() => assertManifestForCluster("mainnet", mainnetManifest({ genesisHash: GENESIS_HASH.devnet })), /genesisHash .* is not mainnet's/);
  assert.throws(() => assertManifestForCluster("devnet", { ...FIX, cluster: "devnet", genesisHash: GENESIS_HASH.mainnet }), /is not devnet's/);
  assert.throws(() => assertManifestForCluster("mainnet", mainnetManifest({ genesisHash: undefined })), /carries no genesisHash/);
  assert.throws(() => assertManifestForCluster("mainnet", { ...mainnetManifest(), cluster: undefined }), /names no cluster/);
  assert.throws(() => assertManifestForCluster("local", { ...FIX, genesisHash: GENESIS_HASH.mainnet }), /names a public cluster/);
  assert.doesNotThrow(() => assertManifestForCluster("devnet", { ...FIX, cluster: "devnet" })); // devnet / local keep working without one
});
test("LEAN_CLUSTER=mainnet needs a manifest with no UNSET / placeholder value and no mock mode", () => {
  assert.throws(() => assertManifestForCluster("mainnet", mainnetManifest({ funder: "UNSET" })), /1 UNSET .*first: funder/);
  assert.throws(() => assertManifestForCluster("mainnet", mainnetManifest({ nested: { deep: ["<from deploy plan>"] } })), /nested\.deep\.0/);
  assert.throws(() => assertManifestForCluster("mainnet", mainnetManifest({ pythOracle: { mode: "mock" } })), /mock mode/);
  assert.throws(() => assertManifestForCluster("mainnet", mainnetManifest({ mockFeeds: {} })), /mock mode/);
  // devnet is not held to the release rules
  assert.doesNotThrow(() => assertManifestForCluster("devnet", { ...FIX, cluster: "devnet", funder: "UNSET" }));
  assert.deepEqual(unsetPaths({ a: ["UNSET"], b: "<x>", c: "ok" }), ["a.0", "b"]);
  assert.deepEqual(mockPaths({ a: { mode: "mock-pyth" }, b: "fine" }), ["a.mode"]);
  // council keeper-stack-r1 #3: an address chosen by a market launcher that happens to contain "mock" (any case) is not a mock mode; a real mock word still is, even next to an address
  const ADDR = "7mockZ4wLq9V8xT2yUe3Hn5RdKjC6pXaBfQs1GtMv9Ye", RELAY = `relay-${ADDR}`;
  assert.deepEqual(mockPaths({ market: ADDR, name: RELAY, cfg: { [ADDR]: ADDR.toUpperCase() } }), []);
  assert.deepEqual(mockPaths({ priceSource: `mock ${ADDR}` }), ["priceSource"]);
  assert.deepEqual(mockPaths({ mockFeed: ADDR }), ["mockFeed"]);
});
test("stack manifest cluster for discovery: env must agree, mainnet only explicitly", () => {
  const dev = { network: "devnet", genesisHash: GENESIS_HASH.devnet };
  const main = { network: "mainnet-beta", genesisHash: GENESIS_HASH.mainnet };
  assert.equal(resolveStackCluster(dev, {}), "devnet");
  assert.throws(() => resolveStackCluster(main, {}), /needs LEAN_CLUSTER=mainnet-beta/);
  assert.equal(resolveStackCluster(main, { LEAN_CLUSTER: "mainnet-beta" }), "mainnet");
  assert.throws(() => resolveStackCluster(main, { LEAN_CLUSTER: "devnet" }), /is for mainnet but LEAN_CLUSTER is devnet/);
  assert.throws(() => resolveStackCluster(dev, { LEAN_CLUSTER: "mainnet-beta" }), /is for devnet but LEAN_CLUSTER is mainnet/);
  assert.throws(() => resolveStackCluster({ ...main, genesisHash: "UNSET" }, { LEAN_CLUSTER: "mainnet" }), /genesisHash/);
  assert.throws(() => resolveStackCluster({ ...main, dex: "UNSET" }, { LEAN_CLUSTER: "mainnet" }), /UNSET/);
  assert.throws(() => resolveStackCluster({ network: "testnet" }, {}), /unknown network/);
});
test("NOT_DEPLOYED program (RiskController may be left out of a release): no id, no crash; UNSET is an error", () => {
  assert.equal(deployedProgramId({ programs: { risk_controller: { id: "NOT_DEPLOYED" } } }, "risk_controller"), null);
  assert.equal(deployedProgramId({ programs: { risk_controller: { id: Keypair.generate().publicKey.toBase58() } } }, "risk_controller")?.length! > 30, true);
  assert.throws(() => deployedProgramId({ programs: { risk_controller: { id: "UNSET" } } }, "risk_controller"), /no usable programs\.risk_controller\.id/);
  assert.throws(() => deployedProgramId({ programs: {} }, "risk_controller"), /no usable/);
});

// the genesis assertion against the RPC: cluster constant AND manifest
const conn = (g: string) => ({ getGenesisHash: async () => g, rpcEndpoint: "http://x" });
test("genesis assertion: a mainnet manifest against a devnet RPC and the reverse never signs", async () => {
  await assert.rejects(() => assertLeanCluster(conn(GENESIS_HASH.devnet), "mainnet", GENESIS_HASH.mainnet), /manifest's|not mainnet/);
  await assert.rejects(() => assertLeanCluster(conn(GENESIS_HASH.mainnet), "devnet", GENESIS_HASH.devnet), /manifest's|not devnet/);
  await assert.doesNotReject(() => assertLeanCluster(conn(GENESIS_HASH.mainnet), "mainnet", GENESIS_HASH.mainnet));
  // the manifest's hash is checked even when the cluster constant would pass
  await assert.rejects(() => assertLeanCluster(conn(GENESIS_HASH.devnet), "devnet", GENESIS_HASH.mainnet), /not the manifest's/);
  await assert.doesNotReject(() => assertLeanCluster(conn(GENESIS_HASH.devnet), "devnet")); // no manifest hash (old manifests): the cluster constant only
});

// ---------------------------------------------------------------- run mode, price source
test("mainnet run: explicit LEAN_CLUSTER + CONFIRM_MAINNET=yes for any run, signing only with --live", () => {
  assert.doesNotThrow(() => assertMainnetRun("devnet", {}, true));
  assert.throws(() => assertMainnetRun("mainnet", { CONFIRM_MAINNET: "yes" }, false), /explicitly/);
  assert.throws(() => assertMainnetRun("mainnet", { LEAN_CLUSTER: "mainnet-beta" }, false), /CONFIRM_MAINNET=yes \(dry run\)/);
  assert.throws(() => assertMainnetRun("mainnet", { LEAN_CLUSTER: "mainnet-beta", CONFIRM_MAINNET: "true" }, true), /CONFIRM_MAINNET=yes \(live\)/);
  assert.doesNotThrow(() => assertMainnetRun("mainnet", { LEAN_CLUSTER: "mainnet-beta", CONFIRM_MAINNET: "yes" }, false));
});
test("mainnet price setup: no mock fixtures; a Hermes credential or a non-public HERMES_URL is required", () => {
  const ok = { PYTH_KEY: "k" };
  assert.doesNotThrow(() => assertMainnetPriceSetup("mainnet", ok));
  assert.doesNotThrow(() => assertMainnetPriceSetup("mainnet", { HERMES_KEY_FILE: "/f" }));
  assert.doesNotThrow(() => assertMainnetPriceSetup("mainnet", { HERMES_URL: "https://hermes.provider.example" }));
  assert.throws(() => assertMainnetPriceSetup("mainnet", {}), /Hermes credential/);
  assert.throws(() => assertMainnetPriceSetup("mainnet", { HERMES_URL: "https://hermes.pyth.network" }), /Hermes credential/);
  for (const k of ["LEAN_TARGETS_FILE", "LEAN_RELAY_TARGETS_FILE", "LEAN_FEED_KEYPAIR", "LEAN_LOCAL_ADMIN_RPC"]) assert.throws(() => assertMainnetPriceSetup("mainnet", { ...ok, [k]: "/x" }), new RegExp(`${k} is a mock-price fixture`));
  assert.doesNotThrow(() => assertMainnetPriceSetup("devnet", { LEAN_TARGETS_FILE: "/x" }));
  // the existing config refusal still holds, also under the mainnet-beta spelling
  assert.throws(() => loadLeanConfig(FIX, { LEAN_CLUSTER: "mainnet-beta", LEAN_PRICE_SOURCE: "mock" }), /refused on mainnet/);
});
test("HERMES_KEY_FILE feeds PYTH_KEY (first line); PYTH_KEY wins; an open file is refused on mainnet", () => {
  const d = tmp(), f = path.join(d, "hermes.key"); fs.writeFileSync(f, "the-key\nignored\n", { mode: 0o600 });
  assert.equal(withHermesKey({ HERMES_KEY_FILE: f }, "mainnet").PYTH_KEY, "the-key");
  assert.equal(withHermesKey({ HERMES_KEY_FILE: f, PYTH_KEY: "env-key" }, "mainnet").PYTH_KEY, "env-key");
  assert.equal(withHermesKey({}, "mainnet").PYTH_KEY, undefined);
  fs.chmodSync(f, 0o644);
  assert.throws(() => withHermesKey({ HERMES_KEY_FILE: f }, "mainnet"), /HERMES_KEY_FILE: .* mode 644; it must be 0600/);
  const warns: string[] = [];
  assert.equal(withHermesKey({ HERMES_KEY_FILE: f }, "devnet", (l) => warns.push(l)).PYTH_KEY, "the-key");
  assert.match(warns[0], /WARNING .*must be 0600/);
  const e = path.join(d, "empty.key"); fs.writeFileSync(e, "\n", { mode: 0o600 });
  assert.throws(() => withHermesKey({ HERMES_KEY_FILE: e }, "mainnet"), /empty/);
});

// ---------------------------------------------------------------- key files
test("key file: 0600 or tighter on mainnet (group / other bits refuse), a loose mode only warns elsewhere", () => {
  const d = tmp();
  for (const mode of [0o600, 0o400]) assert.doesNotThrow(() => loadKeypairFile(writeKey(d, mode), { cluster: "mainnet", what: "LEAN_KEYPAIR" }));
  for (const mode of [0o640, 0o644, 0o604, 0o660, 0o700 | 0o010]) assert.throws(() => loadKeypairFile(writeKey(d, mode), { cluster: "mainnet", what: "LEAN_KEYPAIR" }), /must be 0600/, mode.toString(8));
  const warns: string[] = [];
  assert.ok(loadKeypairFile(writeKey(d, 0o644), { cluster: "devnet", what: "LEAN_KEYPAIR", warn: (l) => warns.push(l) }));
  assert.equal(warns.length, 1);
});
test("key file: a malformed file reports the path and the problem, never a byte of its content", () => {
  const d = tmp();
  const secret = "SUPERSECRETKEYMATERIAL123456";
  for (const content of [`${secret}{not json`, JSON.stringify([1, 2, 3]), JSON.stringify({ k: secret }), JSON.stringify(Array(64).fill(999))]) {
    const p = writeKey(d, 0o600, content);
    let msg = "";
    try { loadKeypairFile(p, { cluster: "mainnet", what: "LEAN_KEYPAIR" }); } catch (e) { msg = String((e as Error).message); }
    assert.match(msg, /LEAN_KEYPAIR: .* is not (a|valid)/, content.slice(0, 12));
    assert.ok(!msg.includes("SUPERSECRET") && !msg.includes("999") && !msg.includes("1,2,3"), msg);
  }
  assert.throws(() => readSecretFile(path.join(d, "missing.json"), { cluster: "mainnet", what: "X" }), /X: cannot read/);
  assert.throws(() => readSecretFile(d, { cluster: "mainnet", what: "X" }), /not a regular file/);
});

// ---------------------------------------------------------------- fee payer balance alarm
test("balance thresholds: mainnet defaults 0.5 / 0.1 SOL, off elsewhere, env overrides, validated", () => {
  assert.equal(balanceThresholds("devnet", {}), null);
  assert.equal(balanceThresholds("local", {}), null);
  assert.deepEqual(balanceThresholds("mainnet", {}), { warnLamports: 0.5 * LAMPORTS_PER_SOL, critLamports: 0.1 * LAMPORTS_PER_SOL, pollMs: 60_000 });
  assert.deepEqual(balanceThresholds("devnet", { LEAN_PAYER_WARN_SOL: "2", LEAN_PAYER_CRIT_SOL: "0.5", LEAN_PAYER_BALANCE_MS: "5000" }), { warnLamports: 2e9, critLamports: 5e8, pollMs: 5000 });
  assert.equal(balanceThresholds("mainnet", { LEAN_PAYER_WARN_SOL: "0", LEAN_PAYER_CRIT_SOL: "0" }), null);
  assert.throws(() => balanceThresholds("mainnet", { LEAN_PAYER_WARN_SOL: "0.1", LEAN_PAYER_CRIT_SOL: "0.5" }), /must not exceed/);
  assert.throws(() => balanceThresholds("mainnet", { LEAN_PAYER_WARN_SOL: "lots" }), /LEAN_PAYER_WARN_SOL must be a number/);
  assert.throws(() => balanceThresholds("mainnet", { LEAN_PAYER_BALANCE_MS: "5" }), /LEAN_PAYER_BALANCE_MS/);
});
test("payer balance watch: ok -> warn -> critical -> recovered, alarm lines, health codes, repeat every 10 min, RPC errors", async () => {
  let lamports = 2 * LAMPORTS_PER_SOL, fail = false, t = 1_000_000;
  const lines: string[] = [];
  const payer = Keypair.generate().publicKey;
  const w = new PayerBalanceWatch({ conn: { getBalance: async () => { if (fail) throw new Error("HTTP 429"); return lamports; } }, payer, thresholds: balanceThresholds("mainnet", {})!, log: (l) => lines.push(l), now: () => t });
  assert.equal(await w.check(), "ok"); assert.deepEqual(w.health(), { code: 0, reasons: [] }); assert.equal(lines.length, 0);
  lamports = 0.4 * LAMPORTS_PER_SOL;
  assert.equal(await w.check(), "warn"); assert.equal(w.health().code, 1); assert.match(lines.at(-1)!, /ALARM payer balance WARN: 0\.4000 SOL .*fund /);
  await w.check(); assert.equal(lines.length, 1, "no repeat inside 10 minutes");
  t += 600_000; await w.check(); assert.equal(lines.length, 2, "repeats after 10 minutes");
  lamports = 0.05 * LAMPORTS_PER_SOL;
  assert.equal(await w.check(), "critical"); assert.equal(w.health().code, 2); assert.match(lines.at(-1)!, /CRITICAL/);
  fail = true;
  for (let i = 0; i < 3; i++) await w.check();
  assert.equal(w.level, "critical", "an RPC error keeps the last level");
  lamports = 3 * LAMPORTS_PER_SOL; fail = false;
  assert.equal(await w.check(), "ok"); assert.match(lines.at(-1)!, /recovered: 3\.0000 SOL/); assert.equal(w.health().code, 0);
  fail = true; for (let i = 0; i < 3; i++) await w.check();
  assert.deepEqual(w.health(), { code: 1, reasons: ["payer balance not readable"] });
});
test("payer balance watch: the alarm is on in the keeper only when live (a dry run signs nothing)", async () => {
  const { LeanKeeper } = await import("./keeper.ts");
  const mk = (live: boolean, env: Record<string, string>) => new LeanKeeper({ cfg: loadLeanConfig({ ...FIX, cluster: "mainnet-beta" }, { LEAN_CLUSTER: "mainnet", ...env }), conn: { getBalance: async () => 1 } as any, payer: Keypair.generate(), live, env: { LEAN_CLUSTER: "mainnet", ...env }, log: () => {} });
  assert.ok(mk(true, {}).balance, "mainnet live: alarm on by default");
  assert.equal(mk(false, {}).balance, null, "dry: off");
  assert.equal(mk(true, { LEAN_PAYER_WARN_SOL: "0", LEAN_PAYER_CRIT_SOL: "0" }).balance, null, "explicitly off");
  const k = mk(true, {});
  await k.balance!.check(); // 1 lamport: critical
  const h = k.health();
  assert.ok(h.code >= 2, "critical balance is at least health code 2 (the un-initialised crank loop of this bare keeper is 3)"); assert.ok(h.reasons.some((r) => /payer balance critical/.test(r)));
  assert.equal((h.payerBalance as any).level, "critical");
});

// ---------------------------------------------------------------- scripts/lean-service.sh
const SERVICE = path.join(HERE, "../../scripts/lean-service.sh");
function service(env: Record<string, string>) {
  const r = spawnSync("bash", [SERVICE], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LEAN_STACK_MANIFEST: "/x", LEAN_KEYPAIR: "/y", SVC_DIR: path.join(tmp(), "svc"), LEAN_SERVICE_CHECK_ONLY: "1", ...env } });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}
test("lean-service.sh: devnet stays the default (live, public fallback); mainnet-beta is dry, explicit and keyless-default-free", () => {
  assert.match(service({}).out, /cluster=devnet mode=live price=pyth fallbacks=1/);
  const main = { LEAN_CLUSTER: "mainnet-beta" };
  assert.deepEqual(service(main).code, 2); assert.match(service(main).out, /LEAN_RPC_URL is required on mainnet-beta/);
  assert.match(service({ ...main, LEAN_RPC_URL: "https://x.invalid" }).out, /CONFIRM_MAINNET=yes/);
  assert.match(service({ ...main, LEAN_RPC_URL: "http://x.invalid", CONFIRM_MAINNET: "yes" }).out, /must be https/);
  assert.match(service({ ...main, LEAN_RPC_URL: "https://x.invalid", CONFIRM_MAINNET: "yes" }).out, /cluster=mainnet-beta mode=dry price=pyth fallbacks=0/);
  assert.match(service({ ...main, LEAN_RPC_URL: "https://x.invalid", CONFIRM_MAINNET: "yes", LEAN_SERVICE_LIVE: "1", LEAN_RPC_FALLBACKS: "https://y.invalid" }).out, /cluster=mainnet-beta mode=live price=pyth fallbacks=1/);
  assert.match(service({ LEAN_CLUSTER: "mainnet", LEAN_RPC_URL: "https://x.invalid", CONFIRM_MAINNET: "yes" }).out, /cluster=mainnet-beta/);
  assert.equal(service({ LEAN_CLUSTER: "testnet" }).code, 2);
  assert.match(service({ LEAN_PRICE_SOURCE: "mock" }).out, /pyth only/);
  assert.ok(!/x\.invalid/.test(service({ ...main, LEAN_RPC_URL: "https://x.invalid", CONFIRM_MAINNET: "yes" }).out), "no url in the output");
});

// ---------------------------------------------------------------- claim (b): plain http:// HERMES_URL would send the key in clear
test("HERMES_URL on mainnet must be https (loopback http allowed), with or without a key, never echoing the url; public spellings still need a key", () => {
  for (const url of ["http://hermes.provider.example", "http://hermes.pyth.network", "http://localhost.example.com", "ftp://x.example", "hermes.provider.example"]) {
    for (const key of [{}, { PYTH_KEY: "secret-key" }, { HERMES_KEY_FILE: "/f" }]) {
      assert.throws(
        () => assertMainnetPriceSetup("mainnet", { ...key, HERMES_URL: url }),
        (e: Error) => /HERMES_URL (must be https|is not a URL)/.test(e.message) && !e.message.includes(url) && !e.message.includes("secret-key"),
        url,
      );
    }
  }
  for (const url of ["https://hermes.provider.example/x", "http://127.0.0.1:8080", "http://localhost:8080"]) {
    assert.doesNotThrow(() => assertMainnetPriceSetup("mainnet", { HERMES_URL: url }));
  }
  for (const url of ["https://HERMES.pyth.network", "https://hermes.pyth.network:443/", "https://hermes.pyth.network/v2", "https://hermes.pyth.network./"]) {
    assert.throws(() => assertMainnetPriceSetup("mainnet", { HERMES_URL: url }), /Hermes credential/, url);
  }
  assert.doesNotThrow(() => assertMainnetPriceSetup("devnet", { HERMES_URL: "http://hermes.provider.example" }));
});

// ---------------------------------------------------------------- claim (c): contradictory settings in mainnet-guard.ts
test("contradictory manifest cluster fields (network vs cluster) are refused on every cluster; agreement is fine", () => {
  for (const [network, cluster] of [["mainnet-beta", "devnet"], ["devnet", "mainnet-beta"], ["mainnet", "local"]]) {
    for (const run of ["mainnet", "devnet", "local"] as const) {
      assert.throws(
        () => assertManifestForCluster(run, { ...mainnetManifest(), network, cluster, genesisHash: run === "local" ? undefined : GENESIS_HASH[run] }),
        /names two clusters/,
        `${network} vs ${cluster} on ${run}`,
      );
    }
  }
  assert.throws(() => resolveStackCluster({ network: "devnet", cluster: "mainnet-beta", genesisHash: GENESIS_HASH.devnet }, {}), /names two clusters/);
  assert.throws(() => assertManifestForCluster("mainnet", { ...mainnetManifest(), network: "mainnet-beta", cluster: "moon" }), /unknown cluster/);
  assert.doesNotThrow(() => assertManifestForCluster("mainnet", { ...mainnetManifest(), network: "mainnet-beta", cluster: "mainnet" }));
});

test("contradictory env settings in mainnet-guard.ts are refused (LEAN_CLUSTER vs mainnet run, LEAN_PRICE_SOURCE=mock on mainnet)", () => {
  for (const badCluster of ["devnet", "local", "testnet"]) {
    assert.throws(
      () => assertMainnetRun("mainnet", { LEAN_CLUSTER: badCluster, CONFIRM_MAINNET: "yes" }, true),
      /contradicts LEAN_CLUSTER/,
      badCluster,
    );
  }
  assert.throws(
    () => assertMainnetPriceSetup("mainnet", { PYTH_KEY: "k", LEAN_PRICE_SOURCE: "mock" }),
    /refused on mainnet/,
  );
  assert.doesNotThrow(() => assertMainnetPriceSetup("mainnet", { PYTH_KEY: "k", LEAN_PRICE_SOURCE: "pyth" }));
});

test("the keeper's HERMES_URL must be https on every cluster (loopback http allowed): the key goes along in a header", () => {
  for (const cluster of ["local", "devnet", "mainnet"] as const) {
    for (const key of [{}, { PYTH_KEY: "secret-key" }]) {
      for (const url of ["http://hermes.provider.example", "http://localhost.example.com", "hermes.provider.example"]) {
        assert.throws(() => withHermesKey({ ...key, HERMES_URL: url }, cluster), (e: Error) => /HERMES_URL (must be https \(|must be https on|is not a URL)/.test(e.message) && !e.message.includes(url) && !e.message.includes("secret-key"), `${cluster} ${url}`);
      }
      for (const url of ["https://hermes.provider.example/x", "http://127.0.0.1:8080", "http://localhost:8080", ""]) {
        assert.doesNotThrow(() => withHermesKey({ ...key, HERMES_URL: url }, cluster), `${cluster} ${url}`);
      }
    }
  }
});

test("HERMES_URL with user:password@ is refused by the keeper on every cluster and by the mainnet guard, and not printed", () => {
  for (const url of ["https://user:pa55word@hermes.provider.example", "https://pa55word@hermes.provider.example"]) {
    const said = (e: Error) => /must not carry user:password@/.test(e.message) && !e.message.includes("pa55word");
    for (const cluster of ["local", "devnet", "mainnet"] as const) assert.throws(() => withHermesKey({ HERMES_URL: url }, cluster), said, `${cluster} ${url}`);
    assert.throws(() => assertMainnetPriceSetup("mainnet", { HERMES_URL: url, PYTH_KEY: "k" }), said, url);
  }
});
