// READ-ONLY: dump the market + anchor portfolio account bytes and the p/c instruction bytes for an offline replay. Prints no keys.
import { Connection, PublicKey } from "@solana/web3.js";
import { writeFileSync } from "node:fs";
import { buildPushAuthMarkIx, parsePushAuthMarkGenerationFields } from "../../src/cross-cluster/auth-mark-pusher.ts";
import { buildObservationCrankIx } from "../../src/cross-cluster/positioned-refresh.ts";
import { decode } from "./sim-commit-decode.ts";
const [market, anchor, keeper, out] = [new PublicKey(process.argv[2]), new PublicKey(process.argv[3]), new PublicKey(process.argv[4]), process.argv[5]];
const conn = new Connection(process.env.J12_RPC ?? "https://api.devnet.solana.com", "confirmed");
const info = await conn.getAccountInfoAndContext(market, "confirmed");
const pf = await conn.getAccountInfo(anchor, "confirmed");
const d0 = new Uint8Array(info.value!.data); const before = decode(d0);
const slot = BigInt(info.context.slot); const g = parsePushAuthMarkGenerationFields(d0, 0)!;
const mk = (ix: any) => ({ programId: ix.programId.toBase58(), keys: ix.keys.map((k: any) => ({ pk: k.pubkey.toBase58(), s: k.isSigner, w: k.isWritable })), data: Buffer.from(ix.data).toString("hex") });
const p = (mark: bigint, seq: bigint) => mk(buildPushAuthMarkIx(keeper, market, 0, g.marketId, slot, mark, seq, null as any));
const m1 = before.mark + (before.mark * 20n) / 10000n; const m2 = m1 + (m1 * 20n) / 10000n;
writeFileSync(out, JSON.stringify({ slot: String(slot), market: market.toBase58(), marketOwner: info.value!.owner.toBase58(), marketData: Buffer.from(d0).toString("base64"), anchor: anchor.toBase58(), anchorOwner: pf!.owner.toBase58(), anchorData: pf!.data.toString("base64"), keeper: keeper.toBase58(),
  c: mk(buildObservationCrankIx(keeper, market, anchor)), p1: p(m1, g.observationSequence + 1n), p2: p(m2, g.observationSequence + 2n), before: Object.fromEntries(Object.entries(before).map(([k, v]) => [k, String(v)])) }));
console.log("ok slot", String(slot), "mark", String(before.mark));
