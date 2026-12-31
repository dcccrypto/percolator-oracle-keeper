/** table 3: a pool that has nothing for a while: how long until there is a price again */
import test from "node:test";
import { Sim, one } from "./corpus/sim.ts";
const scene = async (kind: "one" | "sol" | "many", secs: number, phase: number): Promise<number> => {
  const s = await Sim.make({ markets: kind === "many" ? Array.from({ length: 10 }, (_, i) => one(i ? `T${i}` : "A")) : [kind === "sol" ? { ...one("A"), sol: true } : one("A")], seed: 5 }); s.cfg.providers[1]!.callsPerSecond = 0.3; (s.cfg as { rooms?: boolean }).rooms = false;
  const off = 60 + phase, on = off + secs; let first = -1;
  try { s.start(); const pool = s.m("A").pools[0]!; s.at(off, () => pool.set(s.slot + 1, { depth: 0 })); s.at(on, () => pool.set(s.slot + 1, { depth: 100_000 }));
    s.every(0.25, () => { void s.impl.robot("A", null).then((r) => { if (r && first < 0) first = s.s; }); }, on + 0.5, on + 40); let gone = false; s.at(on - 0.1, () => { void s.impl.robot("A", null).then((r) => { gone = !r; }); }); await s.run(on + 41); if (!gone) return -2; return first < 0 ? 99 : first - on; } finally { s.close(); }
};
for (const kind of ["one", "sol", "many"] as const) for (const secs of [15, 60]) test(`row ${kind} ${secs}`, { timeout: 170_000 }, async () => {
  const l: number[] = []; for (let phase = 0; phase < 3; phase += 0.3) l.push(await scene(kind, secs, phase)); console.log(`D ${process.env.WHICH} ${kind} away ${secs} s: back after ${l.map((x) => x.toFixed(1)).join(" ")} s, most ${Math.max(...l).toFixed(1)}`);
});
