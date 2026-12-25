/**
 * Admin changes of the price pushers' key set (devnet). Simulates and prints unless --send.
 *   npx tsx scripts/push-set.ts show   --manifest M [--rpc URL]
 *   npx tsx scripts/push-set.ts add    --manifest M --admin KEYFILE --idx 3 --key PUBKEY [--send]
 *   npx tsx scripts/push-set.ts swap   --manifest M --admin KEYFILE --out 2 --expect PUBKEY [--next-idx 2 --next-key PUBKEY] [--send]
 *   npx tsx scripts/push-set.ts cancel --manifest M --admin KEYFILE [--send]
 * Why in this shape: src/lean/pushfeed/seats.ts.
 */
import * as fs from "node:fs";
import { Connection, PublicKey, Transaction, sendAndConfirmTransaction, type TransactionInstruction } from "@solana/web3.js";
import { loadKeypairFile } from "../src/lean/mainnet-guard.ts";
import { DEVNET_GENESIS } from "../src/lean/pushfeed/endpoints.ts";
import { planAdd, planCancel, planSwap, setView, type SetView } from "../src/lean/pushfeed/seats.ts";

const [cmd, ...rest] = process.argv.slice(2);
const opt = (n: string) => { const i = rest.indexOf(`--${n}`); return i < 0 ? undefined : rest[i + 1]; };
const need = (n: string) => { const v = opt(n); if (!v) throw new Error(`--${n} is required`); return v; };
const show = (v: SetView, slot: number) => {
  console.log(`k=${v.k} live keys=${v.nLive}`);
  for (const k of v.keys) if (k.live) console.log(`  index ${k.idx}: ${k.key.toBase58()}`);
  if (v.pending) console.log(`  pending: index ${v.pending.idx} = ${v.pending.key.toBase58()}, due at slot ${v.pending.effectiveSlot} (now ${slot}, ${BigInt(slot) >= v.pending.effectiveSlot ? "due" : `about ${(Number(v.pending.effectiveSlot - BigInt(slot)) * 0.4 / 3600).toFixed(1)} h`})`);
};

async function main() {
  if (!cmd || !["show", "add", "swap", "cancel"].includes(cmd)) throw new Error("usage: push-set.ts show|add|swap|cancel --manifest M ...");
  const m = JSON.parse(fs.readFileSync(need("manifest"), "utf8")) as { programs: { push_feed: { id: string } }; singletons: { pushSet: string } };
  const conn = new Connection(opt("rpc") ?? "https://api.devnet.solana.com", "confirmed");
  if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error("devnet only");
  const program = new PublicKey(m.programs.push_feed.id), set = new PublicKey(m.singletons.pushSet);
  const read = async () => {
    const r = await conn.getAccountInfoAndContext(set, "confirmed");
    if (!r.value || !r.value.owner.equals(program)) throw new Error("the set account is missing or not of this program");
    return { data: Buffer.from(r.value.data), slot: r.context.slot };
  };
  const now = await read();
  show(setView(now.data), now.slot);
  if (cmd === "show") return;
  const admin = loadKeypairFile(need("admin"), { cluster: "devnet", what: "--admin" }), ids = { program, set, admin: admin.publicKey };
  const index = (n: string) => { const v = need(n); if (!/^\d+$/.test(v)) throw new Error(`--${n} is a number`); return Number(v); };
  const nextKey = opt("next-key"), nextIdx = opt("next-idx");
  if (!nextKey !== !nextIdx) throw new Error("--next-idx and --next-key go together");
  const ixs: TransactionInstruction[] = cmd === "add" ? planAdd(ids, now.data, { idx: index("idx"), key: new PublicKey(need("key")) })
    : cmd === "swap" ? planSwap(ids, now.data, BigInt(now.slot), { out: index("out"), expect: new PublicKey(need("expect")), ...(nextKey ? { next: { idx: index("next-idx"), key: new PublicKey(nextKey) } } : {}) })
      : planCancel(ids, now.data);
  const tx = new Transaction({ feePayer: admin.publicKey }).add(...ixs);
  const sim = await conn.simulateTransaction(tx, [admin]);
  if (sim.value.err) throw new Error(`the simulation refuses it, nothing was sent: ${JSON.stringify(sim.value.err)}\n${(sim.value.logs ?? []).join("\n")}`);
  if (!rest.includes("--send")) { console.log(`simulated ok (${ixs.length} instruction(s)). Nothing was sent: add --send.`); return; }
  console.log(`sent and confirmed: ${await sendAndConfirmTransaction(conn, tx, [admin], { commitment: "confirmed" })}`);
  const after = await read(); show(setView(after.data), after.slot);
}
main().catch((e) => { console.error(String((e as Error)?.message ?? e)); process.exit(1); });
