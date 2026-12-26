// A stranger puts a one-step position in and out of a Whirlpool that is not his, while the feed reads the pool and its steps in two calls.
import { BEGIN, play, type Pos } from "./zz-scene.ts";
const L = 50e9 /* 50 SOL a side at $1,000: $50,000 a side */, ON = BEGIN + 20_000, OFF = BEGIN + 80_000, slotAt = (t: number) => 1_000 + Math.floor((t - BEGIN + 40 * 216) / 216);
const run = async (what: string, every: number, share: number, on: (s: number) => boolean, order = 0) => {
  const top = Math.floor(443_632 / every) * every, wide: Pos = { lo: -top, hi: top, l: L }, a = slotAt(ON), b = slotAt(OFF); let before = 0, least = Infinity, during = 0, end = 0;
  const x = await play({ secs: 150, markets: Array.from({ length: 10 }, (_, i) => [{ every: i ? 64 : every, vault: L * 1.02, pos: (s: number) => (i === 0 && s >= a && s < b && on(s) ? [wide, { lo: 0, hi: every, l: share * L }] : [wide]) }]),
    order: (t) => (order && t % order === 0 && t > BEGIN + 15_000 ? [0] : []), onTick: (p, t) => { if (p.m !== "m0") return; const c = Number(p.capUsd) / 1e6; if (t < ON) before = c; else least = Math.min(least, c); if (t >= ON && t < OFF) during++; end = c; } });
  const cost = share * 50_000 * 2 * (1 - 1.0001 ** (-every / 2));
  console.log(`${what.padEnd(58)} position $${cost.toFixed(0).padStart(4)} | room before $${before.toFixed(0)}, least $${least.toFixed(0)}, 70 s after it ended $${end.toFixed(0)} | prices in the 60 s ${during}, longest gap ${x.gap.get("m0")} ms | orders ${x.orders}, without a price ${x.none}`);
};
await run("control: nobody", 8, 0, () => false, 2_000);
await run("control: the position is put in once and stays 60 s", 8, 0.8, () => true, 2_000);
for (const every of [8, 64]) for (const share of [0.8, 1.5]) for (const p of [2, 4, 10]) await run(`spacing ${every}, ${share} of the liquidity, in and out, ${p} slots`, every, share, (s) => s % p < p / 2, 2_000);
