// How much the lowering of somebody else's room depends on the node's speed, on how often the position moves, and on how big the pool is.
import { BEGIN, play, type Pos } from "./zz-scene.ts";
const slotAt = (t: number) => 1_000 + Math.floor((t - BEGIN + 40 * 216) / 216), ON = slotAt(BEGIN + 20_000);
const run = async (what: string, side: number, share: number, p: number, secsOn: number, rtt: number, phase = 0, quote = 0) => {
  const L = side * 1e6 /* $1,000 a SOL: 1e6 atoms a dollar */, wide: Pos = { lo: -443_632, hi: 443_632, l: L }, OFF = ON + Math.round((secsOn * 1_000) / 216); let before = 0, least = Infinity, end = 0;
  const x = await play({ secs: 20 + secsOn + 70, nodes: [{ rtt }, { rtt: 2 * rtt, ready: 100, late: 60 }], markets: Array.from({ length: 10 }, (_, i) => [{ every: 8, vault: L * 1.02, pos: (s: number) => (i === 0 && s >= ON && s < OFF && (s + phase) % p < p / 2 ? [wide, { lo: 0, hi: 8, l: share * L }] : [wide]) }]), hot: (i) => i === 0,
    onTick: (q, t) => { if (q.m !== "m0") return; const c = Number(q.capUsd) / 1e6; if (t < BEGIN + 20_000) before = c; else least = Math.min(least, c); end = c; } });
  void quote; console.log(`${what.padEnd(66)} position $${(share * side * 2 * (1 - 1.0001 ** -4)).toFixed(0)}, about ${Math.round((2 * secsOn * 1_000) / 216 / p)} transactions | room $${before.toFixed(0)} -> least $${least.toFixed(0)}, 70 s after it ended $${end.toFixed(0)} | longest gap ${x.gap.get("m0")} ms`);
};
await run("control: share 0", 50_000, 0, 4, 60, 60);
for (const rtt of [20, 60, 150]) for (const p of [4, 20]) await run(`node ${rtt} ms, every ${p} slots, 60 s`, 50_000, 0.85, p, 60, rtt);
for (const phase of [0, 1, 2, 3]) await run(`node 40 ms, every 4 slots, only 20 s, phase ${phase}`, 50_000, 0.85, 4, 20, 40, phase);
await run("a big pool: $1,000,000 a side, node 40 ms, every 4 slots, 60 s", 1_000_000, 0.98, 4, 60, 40);
