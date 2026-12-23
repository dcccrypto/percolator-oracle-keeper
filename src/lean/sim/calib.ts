/**
 * lean/sim/calib.ts — the numbers of the liquidator that are chosen, not derived: the margin steps after a refusal, the failed-sends alarm, after how many slots
 * an unlanded transaction counts as lost for its takeover portfolio, and how long a simulation is waited for.
 *   node --import tsx/esm src/lean/sim/calib.ts final|ladder|ladder2 SEED N [1 = no lag]      node --import tsx/esm src/lean/sim/calib.ts alarm SEED N
 *   node --import tsx/esm src/lean/sim/calib.ts lost|sim SEED N [profile]
 */
import { randomWorlds, revOf, tightWorlds, type Profile } from "./invariants.js";
import { World } from "./world.js";

const what = process.argv[2], seed = Number(process.argv[3]), n = Number(process.argv[4]), rev = await revOf("head");
const q = (a: number[], p: number) => a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(p * a.length))];

/** [name, steps, slots from which a read counts as old] */
const FINAL: [string, bigint[], number][] = [["fixed 1 %", [100n], Infinity], ["after a refusal only, 1/8/32 %", [100n, 800n, 3_200n], Infinity], ["after a refusal only, 1/5/16 %", [100n, 500n, 1_600n], Infinity], ["refusal or old read, 1/5/16 % (shipped)", [100n, 500n, 1_600n], 4], ["refusal or old read, 1/8/32 %", [100n, 800n, 3_200n], 4]];
if (what === "final") for (const noLag of [false, true]) for (const [name, steps, old] of FINAL) {
  rev.LeanLiquidator.OLD_READ_SLOTS = old; const z = await tightWorlds(rev, n, seed, steps, noLag);
  console.log(`seed ${seed} n ${n} ${noLag ? "fresh reads" : "old reads  "} ${name}: buffer $${z.buffer.toFixed(2)} mode0 ${z.mode0} refused on chain ${z.landRefused} servable ${z.servableS.toFixed(0)}s wait p90 ${q(z.waits, 0.9)} max ${Math.max(...z.waits)}s`);
}
const SETS: Record<string, bigint[][]> = { ladder: [[100n], [100n, 200n, 400n], [100n, 400n, 1_600n], [100n, 800n, 3_200n], [100n, 1_600n, 3_200n], [100n, 3_200n], [300n], [800n]], ladder2: [[100n], [100n, 800n, 3_200n], [300n], [300n, 800n, 3_200n], [300n, 1_600n], [500n, 1_600n], [800n], [800n, 1_600n, 3_200n]] };
if (SETS[what]) {
  for (const steps of SETS[what]) {
    const z = await tightWorlds(rev, n, seed, steps, process.argv[5] === "1");
    console.log(`seed ${seed} n ${n} steps ${steps.join("/")} bps: buffer $${z.buffer.toFixed(2)} mode0 ${z.mode0} landed ${z.slices} refused on chain ${z.landRefused} servable ${z.servableS.toFixed(0)}s wait p50 ${q(z.waits, 0.5)} p90 ${q(z.waits, 0.9)} p99 ${q(z.waits, 0.99)} max ${Math.max(...z.waits)}s`);
  }
}

if (what === "lost" || what === "sim") for (const v of what === "lost" ? [10, 20, 30, 50, 75, 1e9] : [1_500, 3_000, 5_000, 8_000, 1e9]) {
  rev.LeanLiquidator[what === "lost" ? "LOST_SLOTS" : "SIM_MS"] = v; const z = await randomWorlds(rev, n, seed, (process.argv[5] ?? "assumed") as Profile);
  console.log(`seed ${seed} n ${n} ${process.argv[5] ?? "assumed"} ${what} ${v}: buffer $${z.buffer.toFixed(2)} all bad debt $${z.badDebt.toFixed(2)} mode0 ${z.mode0} sends ${z.sigs} refused on chain ${z.landRefused} servable ${z.servableS.toFixed(0)}s longest ${z.maxServableS}s broken ${z.broken.length} refreshes ${z.refreshes} second signatures ${z.doubleLive}`);
}
if (what === "alarm") {
  type Ev = { ms: number; ok: boolean };
  const all: Ev[][] = [], run = World.prototype.run;
  World.prototype.run = async function (this: World, ms: number, stop?: (w: World) => boolean) {
    const w = await run.call(this, ms, stop);
    all.push([...w.c.txs.values()].filter((t) => t.liq && t.slot !== null).map((t) => ({ ms: (t.slot! - w.c.slot0) * 400 + (t.err ? 12_800 : 0), ok: !t.err })).sort((x, y) => x.ms - y.ms));
    return w;
  };
  await randomWorlds(rev, n, seed); await tightWorlds(rev, n, seed);
  const f = all.flat(), bad = f.filter((x) => !x.ok).length;
  console.log(`seed ${seed}: ${all.length} worlds, ${f.length} liquidations settled, ${((100 * bad) / f.length).toFixed(1)}% failed on chain`);
  for (const min of [3, 4, 5, 6, 8]) {
    const row = [0.2, 0.3, 0.4, 0.5, 0.6].map((rate) => {
      const c = all.filter((E) => E.some((_, i) => { const win = E.slice(0, i + 1).filter((x) => E[i].ms - x.ms <= 600_000), b = win.filter((x) => !x.ok).length; return b >= min && b >= rate * win.length; })).length;
      return `rate ${rate}: ${c}`;
    });
    console.log(`  worlds that alarm at >= ${min} failed: ${row.join(", ")}`);
  }
}
