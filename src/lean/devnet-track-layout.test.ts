// The client reads both the devnet programs of today and the upgraded ones ("devnet track"): account sizes, new ops / errors / events, and the coreRules switch.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs"; import * as os from "node:os"; import * as path from "node:path"; import { spawnSync } from "node:child_process";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  INS_MODULE_ERRORS, MAGIC_PVAULT, MAGIC_PVREC, MAGIC_REWARD, PV_ERRORS, PV_RECEIPT_SIZE, PV_VAULT_SIZE, PV_VAULT_SIZE_V2, PvOff, PvRecOff, REWARD_CFG_SIZE, REWARD_CFG_SIZE_V2, RewOff,
  accountKind, decodeSolLog64, discoverRewardCfgs, explainLeanError, insDeposit, insForfeit, parsePvReceipt, parsePvVault, parseRewardCfg, pvCancelVaultAmmExit, pvRequestVaultAmmExit, pvSettleMaturedWithdraw, pvWithdraw,
} from "./vendor/percolator-cli/lean/index.js";
import { loadLeanConfig, parseCoreRules } from "./config.js";
import { reloadRefusal } from "./reload.js";

const k = () => Keypair.generate().publicKey;
test("a vault of 304 B and one of 320 B both parse; the missing fields are 0; any other size is refused", () => {
  const b = Buffer.alloc(PV_VAULT_SIZE_V2); b.writeUInt32LE(MAGIC_PVAULT, 0); b.writeUInt8(1, PvOff.allowedCount); b.writeBigUInt64LE(77n, PvOff.totalPendingShares); b.writeBigUInt64LE(3n, 304); b.writeBigUInt64LE(9n, 312);
  const n = parsePvVault(b), o = parsePvVault(b.subarray(0, PV_VAULT_SIZE));
  assert.deepEqual([n.ammExitEpoch, n.armedPendingShares, n.totalPendingShares], [3n, 9n, 77n]); assert.deepEqual([o.ammExitEpoch, o.armedPendingShares, o.totalPendingShares], [0n, 0n, 77n]);
  for (const s of [303, 312]) assert.throws(() => parsePvVault(b.subarray(0, s)), /bad size/);
});
test("a receipt with an arm epoch in bytes 4..7 is still a receipt", () => {
  const b = Buffer.alloc(PV_RECEIPT_SIZE); b.writeUInt32LE(MAGIC_PVREC, 0); b.writeUInt32LE(5, PvRecOff.armEpoch); b.writeBigUInt64LE(8n, PvRecOff.shares); const r = parsePvReceipt(b); assert.deepEqual([r.armEpoch, r.shares], [5, 8n]);
});
test("a RewardCfg of 400 B and one of 408 B both parse and are both discovered", async () => {
  const b = Buffer.alloc(REWARD_CFG_SIZE_V2); b.writeUInt32LE(MAGIC_REWARD, 0); b.writeBigUInt64LE(6n, RewOff.totalTargetBurned); b.writeBigUInt64LE(42n, RewOff.marketId); const old = b.subarray(0, REWARD_CFG_SIZE);
  assert.deepEqual([parseRewardCfg(b).marketId, parseRewardCfg(old).marketId, parseRewardCfg(old).totalTargetBurned], [42n, 0n, 6n]); assert.deepEqual([b, old, b.subarray(0, 404)].map(accountKind), ["rewardCfg", "rewardCfg", null]);
  const conn = { getProgramAccounts: async (_: PublicKey, c: any) => [{ pubkey: k(), account: { lamports: 1, data: b.subarray(0, c.filters[0].dataSize) } }] }; assert.deepEqual((await discoverRewardCfgs(conn as any, k())).map((x) => x.data.marketId), [0n, 42n]);
});
test("instructions both programs take: Deposit is 17 B, op 7 has the vault writable; the new ops 9 and 6", () => {
  const P = k(), v = { dex: k(), mint: k(), vault: k() }, base = { market: k(), receipt: k(), owner: k(), percolatorProgram: k(), poolCooldownSlots: 0n };
  const d = insDeposit(P, v, { ...base, sourceToken: k(), amount: 5n }); assert.equal(d.data.length, 17); assert.equal(d.keys.length, 10); assert.equal(d.data.readBigUInt64LE(1), 5n); assert.equal(d.data.readBigUInt64LE(9), 0n);
  assert.equal(insDeposit(P, v, { ...base, sourceToken: k(), amount: 5n, minShares: 4n }).data.readBigUInt64LE(9), 4n);
  const f = insForfeit(P, base); assert.deepEqual([[...f.data], f.keys.map((x) => [x.isWritable, x.isSigner])], [[6], [[true, false], [true, false], [false, true], [false, false]]]);
  const a = { vault: k(), vaultPortfolio: k(), matcherProgram: k(), matcherCtx: k() }; assert.deepEqual([pvRequestVaultAmmExit(P, a).keys[0].isWritable, pvCancelVaultAmmExit(P, a).keys[0].isWritable], [true, false]);
  const w = { vault: k(), receipt: k(), owner: k(), vaultPortfolio: k(), percolatorProgram: k(), destToken: k(), openLegMarkets: [k()] }, x = pvSettleMaturedWithdraw(P, v, w), y = pvWithdraw(P, v, { ...w, burnShares: 1n });
  assert.deepEqual([...x.data], [9]); assert.deepEqual(x.keys.map((q) => q.pubkey.toBase58()), y.keys.map((q) => q.pubkey.toBase58())); assert.ok(x.keys.every((q) => !q.isSigner)); assert.deepEqual(x.keys.map((q) => q.isWritable), y.keys.map((q) => q.isWritable));
});
test("the new errors and events have names", () => {
  assert.equal(PV_ERRORS[515], "withdrawAlreadyPending"); assert.deepEqual([INS_MODULE_ERRORS[515], INS_MODULE_ERRORS[516]], ["minPayoutNotMet", "sharesWorthSomething"]);
  const p = k().toBase58(), e = explainLeanError({ [p]: "insurance" }, [`Program ${p} failed: custom program error: 0x204`]); assert.equal(e.name, "ins.sharesWorthSomething"); assert.ok(e.help);
  const ev = (t: number) => decodeSolLog64([`Program log: 0x${t.toString(16)}, 0x1, 0x2, 0x3, 0x4`])[0];
  assert.deepEqual([57, 65, 66].map((t) => ev(t).name), ["EVT_INS_FORFEIT", "EVT_PV_REQ_WITHDRAW", "EVT_PV_CANCEL_WITHDRAW"]); assert.deepEqual(ev(65).fields, { shares: 1n, unlockSlot: 2n, capPayout: 3n, slot: 4n });
});
test("coreRules: missing = leg-v1, both names pass, anything else stops the start; a change needs a restart", () => {
  const m = { cluster: "devnet", percolator: k().toBase58(), dex: k().toBase58(), markets: { A: { market: k().toBase58() } } }, cfg = (x: object) => loadLeanConfig({ ...m, ...x }, { LEAN_ROLE: "crank" });
  assert.equal(cfg({}).coreRules, "leg-v1"); assert.equal(cfg({ coreRules: "leg-v1" }).coreRules, "leg-v1"); assert.equal(cfg({ coreRules: "portfolio-v1" }).coreRules, "portfolio-v1");
  for (const bad of ["portfolio-v2", "", null, "Portfolio-v1", 1]) { assert.throws(() => cfg({ coreRules: bad }), /coreRules must be leg-v1 \| portfolio-v1/); assert.throws(() => parseCoreRules(bad)); }
  assert.equal(reloadRefusal(cfg({}), cfg({})), null); assert.match(reloadRefusal(cfg({}), cfg({ coreRules: "portfolio-v1" }))!, /restart/);
});
test("the service restarts its keepers when coreRules changes in the run dir's manifest", () => {
  const sh = fs.readFileSync(new URL("../../scripts/lean-service.sh", import.meta.url), "utf8"), fn = sh.split("\n").find((l) => l.startsWith("prog_sig()"))!, R = fs.mkdtempSync(path.join(os.tmpdir(), "sig-"));
  const sig = (rules?: string) => { fs.writeFileSync(path.join(R, "manifest.json"), JSON.stringify({ percolator: "P", dex: "D", ...(rules ? { coreRules: rules } : {}) }, null, 2)); return spawnSync("bash", ["-c", `R="${R}"; ${fn}; prog_sig`], { encoding: "utf8" }).stdout; };
  try { assert.equal(sig("leg-v1"), sig("leg-v1")); assert.notEqual(sig("leg-v1"), sig("portfolio-v1")); assert.notEqual(sig(), sig("portfolio-v1")); } finally { fs.rmSync(R, { recursive: true, force: true }); }
  for (const v of ["PROG", "LASTPROG"]) assert.match(sh, new RegExp(`[ ;]${v}=\\$\\(prog_sig\\)`), `${v} comes from the one signature`);
});
