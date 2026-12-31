/** table 2: a quiet market and a switch, stamps and closes */
import { USER_TERMS, missingPush } from "../../rewrite/e2e/pushworld.js";
import { test } from "../../rewrite/e2e/world.js";
import * as FR from "../../rewrite/vendor/companions/feedrelay.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Sim, crankOf } from "./sim.js";
const T = { skip: missingPush, timeout: 600_000 };
for (const before of [100, 5]) for (const long of [0, 60, 300, 700]) for (const move of [1, 1.004]) test(`row ${before} ${long} ${move}`, T, async () => {
  const life = 4_500, hold = 3_937, terms = { ...USER_TERMS }; Object.assign(USER_TERMS, { maxStaleness: BigInt(life), fundingCfg: (3_600n << 48n) | (5n << 32n) }); try {
    const s = new Sim(97_001), { w } = s; s.slotMs = [300, 300]; const p = await s.market("T0", 50_000), a = s.sit(p, 300, true, 9_000); s.sit(p, 300, false, 9_000); s.sit(p, 40, true, 9_000);
    const m = () => w.M(p.l.market), owed = () => FR.parseRelayCfg(Buffer.from(w.get(p.l.relay)!.data)).fundCarry, age = () => w.slot - Number(m().lastOracleSlot); let x = 1, by = 150; s.each.push((slot) => { if (slot % (by || 40) === 0) s.price(p, x); if (by && slot % by === 0) w.send([crankOf(w, p.l)]); });
    await s.run(40_000, () => w.slot % 150 === 0 && m().premiumEwma === 1n << 62n); by = 0; const left = owed(); await s.run(200); s.saver([s.node()]); s.saver([s.node()], { as: Helper as any, perMin: 60 }); await s.run(life, () => age() >= hold - before); const from = age();
    const set = (halt: boolean) => w.must([FR.setHalt(w.ids.feed_relay, { cfg: p.l.relay, guardian: w.admin.publicKey, halt })]); let took = -1; if (long) { set(true); x = move; await s.run(5); const r = w.send([ord.askClose(p.keys, { seat: a.seat, signer: a.kp.publicKey, qty: ord.ALL })], [a.kp]); took = await s.run(long - 5, () => !s.open(a)); await s.run(Math.max(0, long - 5 - took)); set(false); void r; }
    const at = m().lastOracleSlot, old = age(); let most = old; const back = await s.run(900, () => { most = Math.max(most, age()); return m().lastOracleSlot !== at; });
    console.log(`C before ${before} long ${long} move ${move}: left ${left}, age at the switch ${from}, after ${old}, new stamp ${back} slots later, oldest ${most} of ${life}, mark ${m().markPrice}; close open ${s.open(a)} after ${took}; conserved ${w.conserved()}`);
  } finally { Object.assign(USER_TERMS, terms); }
});
