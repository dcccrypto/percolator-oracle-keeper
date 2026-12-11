// SIMULATION ONLY (sigVerify false, nothing is sent). Isolates the commit-crank Custom(14): runs a list of
// instruction sequences (c = observation crank on the anchor, p = PushAuthMark +bump bps, P = push of the SAME mark)
// against the live market state, and prints the failing instruction and code for each.
import { Connection, PublicKey, Transaction, ComputeBudgetProgram, VersionedTransaction } from "@solana/web3.js";
import { buildPushAuthMarkIx, parsePushAuthMarkGenerationFields } from "../../src/cross-cluster/auth-mark-pusher.ts";
import { buildObservationCrankIx } from "../../src/cross-cluster/positioned-refresh.ts";
import { decode } from "./sim-commit-decode.ts";
const a = process.argv.slice(2);
const arg = (k: string) => (a.includes(k) ? a[a.indexOf(k) + 1] : undefined);
const market = new PublicKey(arg("--market")!);
const anchor = new PublicKey(arg("--anchor")!);
const keeperPk = new PublicKey(arg("--keeper")!);
const bump = BigInt(arg("--bump-bps") ?? "20");
const conn = new Connection(process.env.J12_RPC ?? "https://api.devnet.solana.com", "confirmed");
for (const seq of (arg("--seqs") ?? "pc,cpc,cc,cpcpc,ppc").split(",")) {
  const info = await conn.getAccountInfoAndContext(market, "confirmed");
  const d0 = new Uint8Array(info.value!.data); const before = decode(d0);
  const slot = BigInt(info.context.slot);
  const g = parsePushAuthMarkGenerationFields(d0, 0)!;
  const ixs: any[] = [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 })];
  let seqNo = g.observationSequence; let mark = before.mark;
  for (const ch of seq) {
    if (ch === "c") ixs.push(buildObservationCrankIx(keeperPk, market, anchor));
    else { if (ch === "p") mark = mark + (mark * bump) / 10000n; if (ch === "m") mark = mark - (mark * bump) / 10000n; seqNo += 1n; ixs.push(buildPushAuthMarkIx(keeperPk, market, 0, g.marketId, slot, mark, seqNo, null as any)); }
  }
  const tx = new Transaction().add(...ixs); tx.feePayer = keeperPk; tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  const sim = await conn.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: { encoding: "base64", addresses: [market.toBase58()] } });
  console.log(JSON.stringify({ seq, slot: String(slot), clockLag: String(slot - before.slotLast), mark0: String(before.mark), target0: String(before.target), p0: String(before.pLast), fpl0: String(before.fundPxLast), post: sim.value.accounts?.[0] ? Object.fromEntries(Object.entries(decode(new Uint8Array(Buffer.from(sim.value.accounts[0].data[0], "base64")))).map(([k, v]) => [k, String(v)])) : null, err: sim.value.err, cu: sim.value.unitsConsumed, logs: (sim.value.logs ?? []).filter((l) => !/invoke \[|success|consumed/.test(l)).slice(-3) }));
}
