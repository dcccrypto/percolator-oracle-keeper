/** The outsider when nobody saves, against nodes that leave seats out and strangers who crank (the scripts of the review of 27 Dec, S2 and S3); and that it says nothing while somebody does */
import assert from "node:assert/strict";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { test } from "../../rewrite/e2e/world.js";
import { Lanes } from "../lanes.js";
import { Bench, Outsider } from "../outsider.js";
import { Sim, crankOf, type Habit } from "./sim.js";

const T = { skip: missingPush, timeout: 300_000 };
const outsider = (s: Sim, habits: Habit[] = [{}]) => { const o = new Lanes<Outsider>({ nodes: habits.map((h) => s.node(h)), clock: s.clock, log: () => undefined, make: (nodes) => new Outsider({ nodes, pins: s.pins, log: () => undefined }) }), b = new Bench(() => o.is, () => s.t); void o.run(new AbortController().signal); return b; };
for (const [name, every, dead] of [["and somebody opens a small seat in that market every 10 slots", 10, false], ["the same, and its second node never answers", 10, true], ["and nobody opens anything", 0, false]] as const) test(`REVIEW_S2 nobody saves, the outsider's list leaves out all seats that go broke, ${name}: it says 2`, T, async (c) => {
  const s = new Sim(12), { w } = s; s.slotMs = [240, 240]; const p = await s.market("T0", 50_000), no = new Set(Array.from({ length: 10 }, (_, i) => s.sit(p, i < 7 ? 900 : 20, true, 2_300).pfl.toBase58()));
  const cut: Habit = { also: (m, a) => (m === "getProgramAccounts" && a[0].equals(s.pins.percolator) ? (w.conn as any).getProgramAccounts(...a).then((r: any) => ({ ...r, value: r.value.filter((x: any) => !no.has(x.pubkey.toBase58())).map((x: any) => (a[1].dataSlice ? { ...x, account: { ...x.account, data: Buffer.from(x.account.data).subarray(a[1].dataSlice.offset, a[1].dataSlice.offset + a[1].dataSlice.length) } } : x)) })) : undefined) }, b = outsider(s, [cut, ...(dead ? [{ hangs: 1 }] : [])]);
  let px = 1, n = 0, first = 0, zero = 0; await s.run(60); s.each.push((slot) => { if (slot % 5 === 0) { if (px > 0.7) s.price(p, (px *= 1 - 5 / 1_700)); w.send([crankOf(w, p.l)]); } if (every && slot % every === 0) s.sit(p, 5 + (n++ % 37) * 0.31, n % 2 === 0, 9_000); }); const at = w.slot; await s.run(600, () => { const v = b.verdict(); if (v.code === 2) first ||= w.slot - at; else if (first) zero++; return false; });
  c.diagnostic(`2 after ${first} slots: ${b.verdict().reasons[0]}`); assert.ok(first && first <= 400, `${first}`); assert.equal(zero, 0, "and never takes it back"); assert.match(b.verdict().reasons[0], /nobody has seen everything/); assert.ok(b.verdict().reasons[0].includes(p.l.market.toBase58()));
});
for (const to of [2, 1.3, 0.7]) test(`REVIEW_S3 the price leaps to ${to}: nobody saves and a stranger cranks every 95 slots: 2; a saver runs: 0 all the way`, T, async (c) => {
  const go = async (save: boolean): Promise<{ first: number; worst: number; text: string; gap: number }> => { const s = new Sim(12), { w } = s; s.slotMs = [240, 240]; const p = await s.market("T0", 50_000); for (let i = 0; i < 12; i++) s.sit(p, 400, i % 2 === 0, 20_000); const b = outsider(s); if (save) s.saver([s.node()]); await s.run(60); s.price(p, to); const at = w.slot; if (!save) s.each.push((slot) => { if ((slot - at) % 95 === 0) w.send([crankOf(w, p.l)]); }); let first = 0, worst = 0, text = ""; const gap = () => Math.abs(Number(w.M(p.l.market).markPrice) / 1e6 / to - 1);
    await s.run(save ? 1_200 : 700, () => { const v = b.verdict(); if (v.code > worst) { worst = v.code; text = v.reasons[0]; } if (v.code === 2) first ||= w.slot - at; return save && gap() < 0.002; }); return { first, worst, text, gap: gap() }; };
  const none = await go(false), one = await go(true); c.diagnostic(`nobody: 2 after ${none.first} slots, ${none.text}. A saver: ${one.worst}, the mark got to ${(one.gap * 100).toFixed(1)} % from the price`); assert.ok(none.first && none.first <= 400, `${none.first}`); assert.match(none.text, /the mark of .* stands/); assert.equal(one.worst, 0, one.text); assert.ok(one.gap < 0.002);
});
