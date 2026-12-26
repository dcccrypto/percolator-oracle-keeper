// Two listed pools: A is honest ($50,000 a side), B belongs to somebody who first has real money in it and then only one step, with the money far away in the same vaults. Then he moves B by 1.5 % or 3 %.
import { BEGIN, play, type PoolOf, type Pos } from "./zz-scene.ts";
const L = 50e9, wide: Pos = { lo: -443_632, hi: 443_632, l: L }, honest: PoolOf = { every: 64, vault: L * 1.02, pos: () => [{ lo: -443_584, hi: 443_584, l: L }] }, slotAt = (t: number) => 1_000 + Math.floor((t - BEGIN + 40 * 216) / 216), a = slotAt(BEGIN + 20_000);
const run = async (what: string, move: number, after: (s: number) => Pos[], order: number) => {
  const B: PoolOf = { every: 8, vault: L * 1.02, price: (s) => (s < a + 10 ? 1 : 1 + move), pos: (s) => (s < a ? [wide] : after(s)) }; let base = 0, worst = 0, last = 0, n = 0;
  const x = await play({ secs: 200, markets: [[honest, B], ...Array.from({ length: 9 }, () => [honest])], order: (t) => (order && t > BEGIN + 15_000 && t % order === 0 ? [0] : []), onTick: (p, t) => { if (p.m !== "m0") return; const px = Number(p.px); if (t < BEGIN + 20_000) base = px; else { n++; const off = (px / base - 1) * 100; if (off > 0.05) last = t; worst = Math.max(worst, off); } } });
  console.log(`${what.padEnd(76)} most off the honest price ${worst.toFixed(2)} %, until ${last ? ((last - BEGIN - 20_000) / 1000).toFixed(0) : "-"} s after; prices ${n}; longest gap ${(x.gap.get("m0")! / 1000).toFixed(0)} s; orders without a price ${x.none} of ${x.orders}`);
};
// after the move the step stands where the price is
const one = (move: number) => (s: number): Pos[] => { const t = Math.floor(Math.log(s < a + 10 ? 1.000001 : 1 + move) / Math.log(1.0001) / 8) * 8; return [{ lo: t, hi: t + 8, l: L }]; };
for (const move of [0.015, 0.03]) {
  await run(`control: B takes its money out of the pool's range, nothing left, moves ${move * 100} %`, move, () => [], 200);
  await run(`one step of the same liquidity, moves ${move * 100} %, 5 orders a second`, move, one(move), 200);
  await run(`one step of the same liquidity, moves ${move * 100} %, no orders`, move, one(move), 0);
}
