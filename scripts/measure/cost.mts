// what the rule costs when nothing stops: provider 1 stands (or is dead), the two others refuse; readings and the longest time without one, 1,200 s, an order every 2 s
import { pathToFileURL } from "node:url"; const [,, root, from, to] = process.argv; const { Sim } = await import(pathToFileURL(`${root}/src/lean/price/corpus/sim.ts`).href);
for (let seed = Number(from); seed <= Number(to); seed++) for (const [what, share] of [["all well", 0], ["all well", 0.3], ["1 stands", 0], ["1 stands", 0.1], ["1 stands", 0.3], ["1 dead", 0.3]] as const) {
  const sim: any = await Sim.make({ markets: [{ id: "A", pools: [{ kind: "cp" }] }], seed }), P = sim.world.providers, set = sim.cfg.providers, real = sim.world.fetch, make = sim.make; let n = 0, last = 100, worst = 0;
  set[1].callsPerSecond = 0.6; P[2].maxAccounts = set[2].maxAccounts = 10; set[2].callsPerSecond = 0.9;
  sim.world.fetch = async (u: string, o: unknown) => { const i = P.findIndex((p: any) => String(u).startsWith(new URL(p.url).origin)); if (i > 0 && sim.random() < share) { await sim.clock.sleep(60); return new Response("no", { status: 429, headers: { "retry-after": "10" } }); } return real(u, o); };
  sim.make = (...x: unknown[]) => { const p = make(...x); p.onReading = () => { if (sim.s < 100) return; n++; worst = Math.max(worst, sim.s - last); last = sim.s; }; return p; };
  try { sim.start(); sim.at(100, () => { if (what === "1 stands") P[0].fault = { frozen: sim.slot }; if (what === "1 dead") P[0].fault = { hang: true }; }); sim.every(2, () => sim.impl.want("A"), 100); await sim.run(1_300); worst = Math.max(worst, sim.s - last); } finally { sim.close(); }
  console.log(`COST ${seed} ${what}, the others refuse ${share * 100} %: ${n} readings, longest without one ${worst.toFixed(0)} s`);
}
