/**
 * INV-045 round 2 (council inv045-pr848-r1 finding 4): build the keeper's OWN push transactions for wrapper worlds dumped from
 * LiteSVM, so the wrapper replays the exact bytes this keeper sends.
 *
 *   1. percolator-prog: INV045R2_DUMP=worlds.json cargo test --features devnet --test v16_cu inv045r2_dump_worlds -- --ignored
 *   2. here:            node --import tsx/esm scripts/inv045-replay-fixture.ts worlds.json keeper-catchup.json
 *   3. percolator-prog: tests/fixtures/inv045r2/keeper-catchup.json, replayed by inv045r2_replay_keeper_tx_bytes
 *
 * Runs the real pushAuthMarkBatch (plan, size checks, preflight handling, send) against a fake RPC that serves the dumped
 * market account bytes and captures the raw transactions it sends. Its simulate answers the INV-045 push rule at the read slot
 * (Custom 19 when a changed mark on an exposed asset is more than one window behind after the tx's own cranks, each accruing
 * min(window, lag)); everything else is accepted. The replay on the real wrapper is the check, this only decides what is sent. Each captured tx is written with
 * its accounts as ROLES (wrapper, compute_budget, market, anchor, authority = the keeper / oracle authority), since the
 * keeper signs with its own key here; the replay maps the roles back onto the LiteSVM world. Offline: no network, no keys.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { pushAuthMarkBatch, resetPushLandingState, WRAPPER_PROGRAM_ID } from "../src/cross-cluster/auth-mark-pusher.ts";
import { resetCommitCrankState, setCommitCrankConfig } from "../src/cross-cluster/commit-crank.ts";
import { bindObservationRegistry } from "../src/cross-cluster/multi-asset.ts";
import { decodeInv045View } from "../src/cross-cluster/inv045-catchup.ts";
import { simInstructions } from "../src/cross-cluster/sim-tx-test-helper.ts";

interface DumpCase {
  name: string;
  window: number;
  lag: number;
  assets: number;
  asset_index: number;
  read_slot: number;
  mark_e6: number;
  program: string;
  market: string;
  anchor: string;
  authority: string;
  market_data: string;
}

const [dumpPath, outPath] = process.argv.slice(2);
if (!dumpPath || !outPath) throw new Error("usage: inv045-replay-fixture.ts worlds.json out.json");
const dump = JSON.parse(readFileSync(dumpPath, "utf8")) as { cases: DumpCase[] };
const BLOCKHASH = { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 };
const commit = (() => {
  try {
    return execSync("git rev-parse HEAD", { encoding: "utf8" }).trim() + (execSync("git status --porcelain -uno", { encoding: "utf8" }).trim() ? "-dirty" : "");
  } catch {
    return "unknown";
  }
})();

const out: unknown[] = [];
for (const c of dump.cases) {
  resetCommitCrankState();
  resetPushLandingState();
  const keeper = Keypair.generate();
  const market = new PublicKey(c.market);
  const anchor = new PublicKey(c.anchor);
  const data = Buffer.from(c.market_data, "hex");
  setCommitCrankConfig({
    commitOnPush: true,
    clockKeeper: false,
    anchors: new Map([[c.market, anchor]]),
    tickMs: 2000,
    catchupSlots: 60n,
    commitLagAlertSlots: 25n,
    clockLagAlertSlots: 150n,
    commitCooldownMs: 300_000,
    dryRun: false,
  });
  // A multi-asset row: every asset of it (the commit crank hints them all; round 3: the catch-up cranks only the pushed asset).
  bindObservationRegistry(
    c.assets > 1
      ? () => [
          {
            marketAddress: c.market,
            assets: Array.from({ length: c.assets }, (_, i) => ({ assetIndex: i, source: "fixed" as const, fixedPriceE6: String(c.mark_e6) })),
          } as never,
        ]
      : null,
  );
  const sent: Buffer[] = [];
  const conn = {
    async getMultipleAccountsInfo(keys: PublicKey[]) {
      return keys.map((k) => (k.equals(market) ? { data, owner: new PublicKey(c.program), lamports: 1, executable: false } : null));
    },
    async getMultipleAccountsInfoAndContext(keys: PublicKey[]) {
      return { context: { slot: c.read_slot }, value: await conn.getMultipleAccountsInfo(keys) };
    },
    async simulateTransaction(tx: unknown) {
      const v = decodeInv045View(data, c.asset_index);
      let slotLast = v ? v.slotLast : 0n;
      const ixs = simInstructions(tx);
      for (let i = 0; i < ixs.length; i++) {
        const ix = ixs[i];
        if (!ix.programId.equals(WRAPPER_PROGRAM_ID) || !v) continue;
        const now = BigInt(c.read_slot);
        if (ix.data[0] === 5) {
          if (now > slotLast) slotLast = now - slotLast > v.maxAccrualDtSlots ? slotLast + v.maxAccrualDtSlots : now;
        } else if (ix.data[0] === 63) {
          if (BigInt(c.mark_e6) !== v.stagedTarget && v.exposed && now - slotLast > v.maxAccrualDtSlots) {
            return { context: { slot: c.read_slot }, value: { err: { InstructionError: [i, { Custom: 19 }] }, logs: [] } };
          }
        }
      }
      return { context: { slot: c.read_slot }, value: { err: null, logs: [] } };
    },
    async sendRawTransaction(raw: Buffer | Uint8Array) {
      sent.push(Buffer.from(raw));
      return "sig" + sent.length;
    },
    async getSignatureStatuses() {
      return { context: { slot: c.read_slot }, value: [] };
    },
  };
  const res = await pushAuthMarkBatch(
    conn as never,
    keeper,
    [{ marketAddress: c.market, assetIndex: c.asset_index, priceE6: BigInt(c.mark_e6), ...(c.assets > 1 ? { multi: true } : {}) } as never],
    BigInt(c.read_slot),
    BLOCKHASH,
    false,
  );
  // pushAuthMarkBatch sends a backlog's catch-up-only tx fire-and-forget: let it run.
  await new Promise((r) => setTimeout(r, 50));
  const role = (k: PublicKey): string => {
    if (k.equals(WRAPPER_PROGRAM_ID)) return "wrapper";
    if (k.equals(ComputeBudgetProgram.programId)) return "compute_budget";
    if (k.equals(market)) return "market";
    if (k.equals(anchor)) return "anchor";
    if (k.equals(keeper.publicKey)) return "authority";
    throw new Error(`${c.name}: unknown account ${k.toBase58()}`);
  };
  const txs = sent.map((raw) => {
    const tx = Transaction.from(raw);
    return {
      bytes: raw.length,
      ixs: tx.instructions.map((ix) => ({
        program: role(ix.programId),
        accounts: ix.keys.map((m) => ({ role: role(m.pubkey), signer: m.isSigner, writable: m.isWritable })),
        data: Buffer.from(ix.data).toString("hex"),
      })),
    };
  });
  const shape = txs.map((t) => t.ixs.filter((i) => i.program === "wrapper").map((i) => (i.data.startsWith("3f") ? "P" : (i.data.length / 2 - 10) % 3 === 1 ? "c" : "C")).join(""));
  console.log(`${c.name}: window ${c.window} lag ${c.lag} -> ${txs.length} tx(s) [${shape.join(" | ")}] pushed=${res.pushedMarkets.length} deferred=${(res.inv045DeferredMarkets ?? []).length}`);
  const { market_data: _d, ...meta } = c;
  out.push({ ...meta, txs, shape, pushed: res.pushedMarkets.length > 0 });
}
writeFileSync(outPath, JSON.stringify({ keeper_commit: commit, built: new Date().toISOString().slice(0, 19) + "Z", max_delay: 20, cases: out }, null, 1) + "\n");
console.log(`wrote ${outPath} (keeper ${commit})`);
