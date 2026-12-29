/** Seat risk, round 9, local simulator only: does the limit keep closes out when rounds follow each other? The helper runs beside <old> markets (0: before the exchange has one) for <warm> slots; then <M> markets come at once, or one every <each> slots, 2 seats each, and N owners ask in them (one every <gap> slots).
 *  un: a stranger launches one market every <every> slots and never finishes it (no first price), so that the helper has a new round as soon as the last is paid. pm: requests a minute. held: so many more markets with a position of a stranger, from the start (dearer rounds).
 *  risk9-first.ts '<json>' seeds.. */
import { Keypair } from "@solana/web3.js"; import * as ord from "../../rewrite/vendor/companions/orders.js"; import { Helper } from "../helper.js"; import { Sim, U, crankOf } from "./sim.js";
const o = { pm: 60, old: 0, held: 0, warm: 300, M: 10, each: 0, N: 10, gap: 0, un: 0, every: 20, tail: 0, ...JSON.parse(process.argv[2]!) } as any; let filled = 0, all = 0; const took: number[] = [], per: string[] = []; void Keypair;
for (const seed of process.argv.slice(3).map(Number)) {
  const s = new Sim(seed), { w } = s; s.slotMs = [240, 240]; const l: any[] = []; for (let i = 0; i < o.old; i++) l.push(await s.market(`O${i}`, 50_000)); for (let i = 0; i < o.held; i++) { const p = await s.market(`H${i}`, 5_000); s.sit(p, 10, true, 9_000); } s.saver([s.node()], { perMin: 240 }); await s.run(60); for (const p of l) { s.sit(p, 100, true, 9_000); s.sit(p, 100, false, 9_000); }
  s.saver([s.node()], { perMin: o.pm, as: Helper }); let n = 0, last = -1e9; if (o.un) s.each.push((slot) => { if (slot - last < o.every || n >= o.un) return; last = slot; w.launchUser(w.pushFeed(`U${n++}`, U)); }); await s.run(o.warm);
  const born = new Map<any, number>(), done = new Map<any, number>(); s.each.push((slot) => { for (const [x, b] of born) if (!done.has(x) && !s.open(x)) done.set(x, slot - b); });
  const fresh: any[] = []; for (let i = 0; i < o.M; i++) { const p = await s.market(`T${i}`, 50_000); s.sit(p, 100, i % 2 === 0, 9_000); s.sit(p, 100, i % 2 === 1, 9_000); fresh.push(p); if (o.each) await s.run(o.each); } const at = o.M ? fresh : l;
  const us = Array.from({ length: o.N }, (_, i) => s.sit(at[i % at.length], 60 + (i % 7) * 20, i % 2 === 0, 9_000));
  for (const x of us) { w.must([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]); born.set(x, w.slot); if (o.gap) await s.run(o.gap); } await s.run(152, () => done.size === us.length); if (o.tail) await s.run(o.tail);
  const f = us.filter((x) => (done.get(x) ?? 999) <= 151); filled += f.length; all += us.length; took.push(...f.map((x) => done.get(x)!)); per.push(`${f.length}${n ? `(${n} unfinished)` : ""}`); for (const x of s.savers) x.stop.abort(); void crankOf;
}
took.sort((a, b) => a - b); console.log(`first filled ${filled}/${all} [${per.join(" ")}], median ${took[took.length >> 1]} most ${took.at(-1)}`); process.exit(0);
