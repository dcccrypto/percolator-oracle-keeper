// Probe: sizes of the Hermes payload and how many transactions each post needs. Prints no key.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { fetchHermesLatest, planPythPost, trimVaaSignatures } from "../src/lean/vendor/percolator-cli/lean/pyth.js";
import { groupInstructions } from "../src/lean/pyth-pusher.ts";
import { ComputeBudgetProgram, Keypair } from "@solana/web3.js";
const m = JSON.parse(fs.readFileSync(process.env.LEAN_STACK_MANIFEST!, "utf8"));
const key = execFileSync("security", ["find-generic-password", "-a", "percolator", "-s", "PYTH_HERMES_API_KEY", "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const payer = Keypair.generate().publicKey;
for (const names of [["BTC"], ["BTC", "SOL", "ETH"]]) {
  const ids = names.map((n) => m.pythFeeds[n].feedId);
  const t0 = Date.now(); const h = await fetchHermesLatest(ids, { apiKey: key, timeoutMs: 5000 }); const ms = Date.now() - t0;
  const plan = await planPythPost({ payer, update: h.update, feeds: ids, shardId: 0, rentLamports: 1_000_000 });
  const units = plan.computeUnits + 40_000;
  const g = groupInstructions([...plan.open, ...plan.verifyAndUpdate, plan.close], payer, units);
  console.log(names.join(","), { hermesMs: ms, binaryBytes: h.binary.length, vaaBytes: h.update.vaa.length, sigs: h.update.numSignatures, updates: h.update.updates.length,
    updateBytes: h.update.updates.map((u) => u.message.length + u.proof.length * 20), txs: g.length, ixPerTx: g.map((x) => x.length) });
  const t = trimVaaSignatures(h.update.vaa, 13);
  console.log("  trimmed to 13 sigs: vaaBytes", t.length);
}
