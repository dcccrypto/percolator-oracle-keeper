// the row "ten orders a second on 14 markets" of quorum.test.ts with many seeds: how many of 100 orders are late, and what the providers were asked
import { pathToFileURL } from "node:url"; const [,, root, from, to] = process.argv; const { Sim } = await import(pathToFileURL(`${root}/src/lean/price/corpus/sim.ts`).href);
for (const [second, third] of [[3, 0.4], [0.6, 0.9]] as const) { const all: string[] = [];
  for (let seed = Number(from); seed <= Number(to); seed++) {
    const ids = Array.from({ length: 14 }, (_, i) => `m${i}`), sim: any = await Sim.make({ markets: ids.map((id) => ({ id, sol: true, pools: [{ kind: "cp" }] })), seed }), P = sim.world.providers, set = sim.cfg.providers; set[1].callsPerSecond = second; set[2].callsPerSecond = third; P[2].maxAccounts = set[2].maxAccounts = 10; sim.cfg.rooms = false;
    let n = 0; const log: string[] = [], real = sim.world.fetch; sim.world.fetch = async (u: string, o: any) => { const i = P.findIndex((p: any) => String(u).startsWith(new URL(p.url).origin)); if (i === 2 && seed === 1) log.push(`${sim.s.toFixed(1)}${JSON.parse(o.body).method === "getSlot" ? "s" : "p"}`); return real(u, o); };
    try { sim.start(); sim.every(0.1, () => sim.order(ids[n++ % 14], "long"), 30, 39.95); await sim.run(55); const late = sim.orderRecs.filter((r: any) => !r.res || r.ret - r.t > 6); all.push(String(late.length)); if (seed === 1) console.log("third:", log.join(" "), "late:", late.map((r: any) => `${r.t.toFixed(1)}>${r.ret?.toFixed(1)}${r.res ? "" : " none"}`).join(" ")); } finally { sim.close(); }
  }
  console.log(`ORDERS ${second} ${third}: late of 100 by seed: ${all.join(" ")}`);
}
