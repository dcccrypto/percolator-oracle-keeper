// SIMULATION ONLY (sigVerify false, nothing is sent). Does a PermissionlessCrank observation in the SAME tx as a PushAuthMark
// commit the pushed mark? Modes: --portfolio <pk> (existing) | --anchor (create+InitUser a fresh flat portfolio in the same sim).
import { Connection, Keypair, PublicKey, Transaction, ComputeBudgetProgram, SystemProgram, VersionedTransaction } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import * as sdk from "@percolatorct/sdk";
import { detectLayout, engineSlotBase, assetSlotsOff } from "../../src/cross-cluster/market-layout.ts";
import { buildPushAuthMarkIx, parsePushAuthMarkGenerationFields, perLotMarkE6 } from "../../src/cross-cluster/auth-mark-pusher.ts";
import { buildObservationCrankIx } from "../../src/cross-cluster/positioned-refresh.ts";
import { buildCreateAnchorIxs } from "../../src/cross-cluster/v22/create-anchor.ts";
import { WRAPPER_PROGRAM_ID } from "../../src/program-ids.ts";
const a = process.argv.slice(2);
const arg = (k: string) => (a.includes(k) ? a[a.indexOf(k) + 1] : undefined);
const market = new PublicKey(arg("--market")!);
const keeperPk = new PublicKey(arg("--keeper")!);
const conn = new Connection(process.env.J12_RPC ?? "https://api.devnet.solana.com", "confirmed");
const u64 = (d: Uint8Array, o: number) => new DataView(d.buffer, d.byteOffset).getBigUint64(o, true);
export function decode(d: Uint8Array) {
  const det: any = detectLayout(d); const L = det.layout; const e = engineSlotBase(L, 0);
  const prof: any = (sdk as any).parseAssetOracleProfileV17(d, assetSlotsOff(L));
  return { target: u64(d, e + L.asset.rawOracleTargetPrice), pLast: u64(d, e + L.asset.effectivePrice), slotLast: u64(d, e + L.asset.slotLast), mark: prof.markEwmaE6 as bigint, markSlot: prof.markEwmaLastSlot as bigint };
}
const info = await conn.getAccountInfoAndContext(market, "confirmed");
const d0 = new Uint8Array(info.value!.data); const before = decode(d0);
const slot = BigInt(info.context.slot);
const ixs: any[] = [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ComputeBudgetProgram.requestHeapFrame({ bytes: 131072 })];
let portfolio: PublicKey;
if (a.includes("--anchor")) {
  const kp = Keypair.generate(); portfolio = kp.publicKey;
  const len = (sdk as any).LAYOUT_V22.portfolio.accountLen; const lamports = await conn.getMinimumBalanceForRentExemption(len);
  ixs.push(...buildCreateAnchorIxs({ keeper: keeperPk, anchor: portfolio, market, programId: WRAPPER_PROGRAM_ID, lamports }));
} else portfolio = new PublicKey(arg("--portfolio")!);
if (a.includes("--push")) {
  const g = parsePushAuthMarkGenerationFields(d0, 0)!;
  const bump = BigInt(arg("--bump-bps") ?? "20");
  const newMark = before.mark + (before.mark * bump) / 10000n;
  const dep = arg("--depth") ? { depthE6: BigInt(arg("--depth")!), source: "j12" } : null;
  ixs.push(buildPushAuthMarkIx(keeperPk, market, 0, g.marketId, slot + BigInt(arg("--slot-ahead") ?? "0"), newMark, g.observationSequence + 1n, dep as any));
}
for (let i = 0; i < Number(arg("--cranks") ?? "1"); i++) ixs.push(buildObservationCrankIx(keeperPk, market, portfolio));
const tx = new Transaction().add(...ixs); tx.feePayer = keeperPk; tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
const sim = await conn.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: { encoding: "base64", addresses: [market.toBase58()] } });
const post = sim.value.accounts?.[0] ? decode(new Uint8Array(Buffer.from(sim.value.accounts[0].data[0], "base64"))) : null;
const s = (o: any) => o && Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]));
console.log(JSON.stringify({ slot: String(slot), err: sim.value.err, cu: sim.value.unitsConsumed, before: s(before), after: s(post), logsTail: (sim.value.logs ?? []).filter((l) => !/invoke|success|consumed/.test(l)).slice(-6) }, null, 1));
