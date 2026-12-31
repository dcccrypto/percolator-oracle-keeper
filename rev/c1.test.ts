/** table 1: random made-up chains, the real `due` and Saver; prints figures only */
import { test } from "node:test";
import { Keypair, type TransactionInstruction } from "@solana/web3.js";
import { STATUS } from "../rewrite/vendor/core2/index.js";
import { holdSlots } from "../rewrite/vendor/companions/feedrelay.js";
import { Nodes } from "./nodes.js";
import { Purse } from "./purse.js";
import { Saver } from "./saver.js";
import { due } from "./work.js";
const key = () => Keypair.generate().publicKey, seeded = (x: number) => () => (x = (x * 48_271) % 2_147_483_647) / 2_147_483_647;
const hash = (a: number, b: number, c: number) => { let h = (a * 374761393 + b * 668265263 + c * 2147483647) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };
type O = { seed: number; life: bigint; n: number; lost: number; least: number; vol: number; bad: boolean; others: boolean; look: number; slots: number; day: number };
async function chain(o: O) {
  let ms = 0, slot = 1_000, txs = 0, lam = 0, nth = 0; const clock = { now: () => ms, sleep: async () => undefined }, pins = { percolator: key(), dex: key() }, luck = seeded(o.seed * 77 + 5);
  const s = new Saver({ nodes: new Nodes([{} as any], clock), pins: pins as any, payer: Keypair.generate(), live: true, perMin: 240, dice: seeded(o.seed + 11), purse: new Purse(o.day, clock), log: () => undefined }), z = s as any;
  const all = Array.from({ length: o.n }, (_, i) => ({ k: key(), i, held: luck() < 0.5, stamp: 1_000 - Math.floor(luck() * 140), mark: 1_000_000, px: 1_000_000, agreed: 1_000_000, agg: 1, paid: { slot: 1_000, agg: 0 }, lands: [] as number[], keys: { percolator: pins.percolator, market: null as any, cfg: key() }, ids: [key(), key(), key(), key()], away: 0, worst: 0, area: 0, soft: 0, softMost: 0, old: 0 }));
  for (const m of all) m.keys.market = m.k; const hold = Number(holdSlots(o.life));
  const room = (m: (typeof all)[0], now: number) => (m.agg !== m.paid.agg ? Math.floor((m.mark * Math.min(25, Math.max(0, now - m.paid.slot))) / 1_500) : 0);
  const pool = (m: (typeof all)[0]) => { const r = room(m, slot); return { keys: m.keys, name: "T", relay: m.ids[0], source: m.ids[1], authority: m.ids[2], feedRelay: m.ids[3], cfg: Buffer.alloc(0), lp: null, seats: [], feed: { target: BigInt(m.agreed), price: BigInt(m.agreed), age: 0n, still: (r + 1) * 1_500 <= m.mark * 10, room: BigInt(r) }, m: { key: m.k.toBase58(), status: STATUS.ACTIVE, markPrice: BigInt(m.mark), lastOracleSlot: BigInt(m.stamp), maxStaleness: o.life, maxMoveBps: 90n, fundingCfg: 1n, oiLong: 1_000_000n, oiShort: 1_000_000n } }; };
  const refused = (m: (typeof all)[0]) => o.bad && m.i === 0 && Math.floor(slot / 60) % 3 === 0;
  z.hand = async (ixs: TransactionInstruction[], fee: number, units: number) => { const which = ixs.map((ix) => all.find((x) => ix.keys.some((k) => k.pubkey.equals(x.k)))!), no = which.findIndex(refused); if (no >= 0) return { ok: false, refused: true, index: no, code: 1, why: "no", logs: [] }; if (o.bad && hash(o.seed, slot, 9) < 0.05) return { ok: false, refused: false, index: -1, code: null, why: "none", logs: [] }; txs++; if (hash(o.seed, slot, nth++ % 7) >= o.lost && fee >= o.least) { lam += 5_000 + (fee * units) / 1e6; for (const m of which) m.lands.push(slot + 2 + Math.floor(hash(o.seed, slot, 3) * 2)); } return { ok: true, sig: "s" }; };
  const crank = (m: (typeof all)[0]) => { const r = room(m, slot), d = m.agreed - m.mark; if (!d && m.held && slot - m.stamp < hold) return; if (d && r) { m.mark += Math.max(-r, Math.min(r, d)); m.paid = { slot, agg: m.agg }; } m.stamp = slot; };
  const end = 1_000 + o.slots; for (; slot < end; slot++) { ms = slot * 250;
    for (const m of all) { const q = seeded(o.seed * 1_000 + m.i * 31 + slot); q(); if (slot % 15 === m.i % 15) { const calm = Math.floor(slot / 900) % 3 === m.i % 3, step = calm ? 0 : (q() - 0.5) * 2 * o.vol; m.px = Math.max(500_000, Math.min(2_000_000, Math.round(m.px * (1 + step)))); m.agreed = m.px; m.agg++; } if (o.others && slot % 39 === m.i) crank(m);
      while (m.lands.length && m.lands[0] <= slot) { m.lands.shift(); crank(m); } const gap = (Math.abs(m.agreed - m.mark) * 10_000) / m.mark; m.away = gap >= 25 ? m.away + 1 : 0; m.worst = Math.max(m.worst, m.away); m.area += gap; m.soft = gap >= 5 ? m.soft + 1 : 0; m.softMost = Math.max(m.softMost, m.soft); m.old = Math.max(m.old, slot - m.stamp); }
    if (slot % o.look === 0) { for (const m of all) s.pools.set(m.k.toBase58(), { slot, pool: pool(m) as any }); s.slot = slot; s.send(s.plan(), 20); await new Promise((r) => setImmediate(r)); } }
  const sum = (f: (m: (typeof all)[0]) => number) => all.reduce((a, m) => a + f(m), 0), top = (f: (m: (typeof all)[0]) => number) => Math.max(...all.map(f)); return { txs, sol: lam / 1e9, gap: sum((m) => m.area) / all.length / o.slots, worst: top((m) => m.worst), soft: top((m) => m.softMost), old: top((m) => m.old) };
}
test("table 1", { timeout: 900_000 }, async () => {
  for (const life of [4_500n, 9_000n]) for (const [lost, least] of [[0, 0], [0.5, 0], [0, 80_000]] as const) for (const bad of [false, true]) for (const vol of [0.0008, 0.004]) { const l: any[] = []; for (let seed = 1; seed <= 6; seed++) l.push(await chain({ seed, life, n: 1 + (seed * 3) % 8, lost, least, vol, bad, others: seed % 3 === 0, look: seed % 2 ? 4 : 5, slots: 12_000, day: 1e9 }));
    const avg = (k: string) => l.reduce((a, x) => a + x[k], 0) / l.length, list = (k: string) => l.map((x) => x[k]).join("/"); console.log(`T1 ${process.env.WHICH} life ${life} lost ${lost} least ${least} bad ${bad} vol ${vol}: txs ${avg("txs").toFixed(0)} sol ${avg("sol").toFixed(4)} gap ${avg("gap").toFixed(2)} bps, >=25bps longest ${list("worst")}, >=5bps longest ${list("soft")}, oldest ${list("old")}`); }
});
