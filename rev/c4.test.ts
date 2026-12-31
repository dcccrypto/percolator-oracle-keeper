/** table 4: two that pay the same market at the same moment, one key and two keys */
import { Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { FOUR, U, test } from "../../rewrite/e2e/world.js";
import { deriveSplitPda, parseMarketRecord } from "../../rewrite/vendor/companions/launcher.js";
import { Helper } from "../helper.js";
import { Sim } from "./sim.js";
const T = { skip: missingPush, timeout: 280_000 };
for (const same of [true, false]) for (const four of [false, true]) for (const seed of [7, 8, 9]) test(`row ${same} ${four} ${seed}`, T, async () => {
  const s = four ? new Sim(seed, FOUR) : new Sim(seed), { w } = s, him = Keypair.generate(), p = await s.market("T0", 50_000, 5_000, undefined, him), q = await s.market("T1", 50_000, 5_000, undefined, him), M = (x: any) => w.M(x.l.market), ata = (o: PublicKey) => getAssociatedTokenAddressSync(w.mint, o, true), amt = (k: PublicKey) => w.get(k)?.data.length === 165 ? w.get(k)!.data.readBigUInt64LE(64) : 0n;
  const b = Buffer.alloc(165); w.mint.toBuffer().copy(b, 0); w.owner.publicKey.toBuffer().copy(b, 32); b[108] = 1; w.set(ata(him.publicKey), b, TOKEN_PROGRAM_ID);
  for (const x of [p, q]) { const a = s.sit(x, 500, true, 9_000); for (let i = 0; M(x).rewardAccrued < 6n * U && i < 400; i++) w.fill(a, i % 2 === 1, 500n * U); } const all = M(p).rewardAccrued + M(q).rewardAccrued, lp = [p, q].reduce((n, x) => n + w.P(x.lp).capital, 0n);
  const two = same ? w.keeperKey : Keypair.generate(); s.saver([s.node({ takes: [100, 100] })], { perMin: 60, as: Helper, payer: w.keeperKey }); s.saver([s.node({ takes: [100, 100] })], { perMin: 60, as: Helper, payer: two }); await s.run(900);
  const made: string[] = []; let got = 0n; for (const k of new Set([w.keeperKey, two])) for (let i = 0; i < 4; i++) { const at = await PublicKey.createWithSeed(k.publicKey, `fees${i}:${him.publicKey.toBase58()}`.slice(0, 32), TOKEN_PROGRAM_ID); if (w.get(at)) { made.push(`${i}:${amt(at)}`); got += amt(at); } }
  const rec = [p, q].map((x) => parseMarketRecord(w.get(x.l.record)!.data)), prot = amt(ata(w.owner.publicKey)), buf = [p, q].reduce((n, x) => n + amt(ata(deriveSplitPda(s.pins.launcher, x.l.record)[0])), 0n), pools = [p, q].reduce((n, x) => n + w.P(x.lp).capital, 0n) - lp;
  console.log(`T4 same key ${same} four ${four} seed ${seed}: fees ${all} left ${M(p).rewardAccrued + M(q).rewardAccrued}; creator ${got} (records ${rec[0].cumCreator + rec[1].cumCreator}) in ${made.join(" ")}, protocol ${prot}, buffer ${buf}, pools ${pools}, sum ${got + prot + buf + pools}; conserved ${w.conserved()}; refused ${s.lines.filter((l) => /REFUSED/.test(l)).length}, failed on chain ${w.landed.filter((x) => !x.ok).length}`);
});
