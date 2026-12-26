// The other way round: does money that is NOT at the price count? A pool whose vaults are full of money that lies far away; near the price only a one-step position (about $40).
import { BEGIN, play, type Pos } from "./zz-scene.ts";
const L = 50e9, wide: Pos = { lo: -443_632, hi: 443_632, l: L }, step: Pos = { lo: 0, hi: 8, l: L }, ON = BEGIN + 20_000, a = 1_000 + Math.floor((20_000 + 40 * 216) / 216);
const run = async (what: string, pos: (s: number) => Pos[], order: number, secs = 380) => {
  let n = 0, last = 0, room = 0, first = 0; const x = await play({ secs, markets: [[{ every: 8, vault: L * 1.02, pos }], ...Array.from({ length: 9 }, () => [{ every: 64, vault: L * 1.02, pos: () => [{ lo: -443_584, hi: 443_584, l: L }] }])], order: (t) => (order && t % order === 0 && t > BEGIN + 15_000 ? [0] : []),
    onTick: (p, t) => { if (p.m !== "m0" || t < ON + 1_000) return; n++; first ||= t; last = t; room = Math.max(room, Number(p.capUsd) / 1e6); } });
  console.log(`${what.padEnd(84)} prices given from 1 s after the move ${n}, first after ${first ? ((first - ON) / 1000).toFixed(1) : "-"} s, last after ${last ? ((last - ON) / 1000).toFixed(1) : "-"} s, most room $${room.toFixed(0)} | orders without a price ${x.none} of ${x.orders}`);
};
await run("control: one step only, from the start", () => [step], 0, 100);
await run("control: one step only, from the start, 5 orders a second", () => [step], 200, 100);
await run("the money moves from everywhere to one step of the same liquidity, no orders", (s) => [s < a ? wide : step], 0);
await run("the same, 5 orders a second on that market", (s) => [s < a ? wide : step], 200);
await run("never any wide money: the step goes in and out every 4 slots for 60 s, then stays", (s) => (s < a ? [] : s > a + 278 || s % 4 < 2 ? [step] : []), 0, 150);
await run("the same, 5 orders a second on that market", (s) => (s < a ? [] : s > a + 278 || s % 4 < 2 ? [step] : []), 200);
