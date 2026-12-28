/** The helper starts while wishes stand and knows one of its markets sooner than the others. M markets, N owners (all in the last market if `last`=1, else spread), wishes <late> slots old.
 * slow = ms by which the record of the LAST market comes later (only that one request); from,to = the node's own answer times. conv4-part.ts <M> <N> <last> <late> <perMin> <slow> <from> <to> <seeds,comma> */
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js"; import { Sim } from "./sim.js";
/* CAUSE2=1: only this is changed: closes wait until EVERY market with positions that the helper has seen is known, not only one */ if (process.env.CAUSE2) { const p = Helper.prototype as any, o = p.serve; p.serve = async function () { const l = [...this.live()]; if (!l.length || l.some((k: string) => !this.places.has(k))) return 250; return o.call(this); }; }
const a = process.argv.slice(2), [M, N, last, late, perMin, slow, from, to] = a.slice(0, 8).map(Number) as number[], seeds = a[8]!.split(",").map(Number); let sum = 0, all_ = 0; const firsts: number[] = [], per: string[] = [];
for (const seed of seeds) {
  const s = new Sim(seed); s.slotMs = [240, 240]; const l: any[] = []; for (let i = 0; i < M!; i++) l.push(await s.market(`T${i}`, 50_000)); for (let i = 0; i < 2 * M!; i++) s.sit(l[i % M!], 100, i < M!, 9_000);
  const all = Array.from({ length: N! }, (_, i) => s.sit(last ? l[M! - 1] : l[i % M!], 60 + (i % 7) * 20, i % 2 === 0, 9_000)); s.saver([s.node()], { perMin: 240 }); await s.run(60);
  for (const x of all) s.w.send([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]); const t0 = s.w.slot, done = new Map<unknown, number>(); s.each.push((n) => { for (const x of all) if (!done.has(x) && !s.open(x)) done.set(x, n - t0); }); await s.run(late!);
  const c = s.node({ takes: [from!, to!], ...(process.env.FAILS ? { fails: Number(process.env.FAILS) } : {}) }) as any, g = c.getProgramAccounts, name = (l[M! - 1].l?.market ?? l[M! - 1].keys.market ?? l[M! - 1].market).toBase58(); let hit = 0;
  c.getProgramAccounts = async (p: any, o: any) => { if (slow && o.filters?.some((f: any) => f.memcmp?.bytes === name)) { hit++; await s.clock.sleep(slow!); } return g(p, o); };
  const k = s.saver([c], { perMin, as: Helper }), at = s.w.slot; await s.run(152 - late!, () => done.size === N); const t = [...done.values()].sort((x, y) => x - y); sum += t.length; all_ += N!; firsts.push(t.length ? t[0]! - (at - t0) : -1); per.push(`${t.length}${slow ? `(hit ${hit})` : ""}`); if (s.w.conserved() !== 0n) console.log("NOT CONSERVED"); for (const x of s.savers) x.stop.abort();
}
console.log(`[${a.join(" ")}] filled ${sum} of ${all_}; per seed ${per.join(" ")}; first so many slots after the start ${firsts.join(" ")}`); process.exit(0);
