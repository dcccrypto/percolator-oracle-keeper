/**
 * One drawn course of a long stop of the chain (halt.test.ts): one provider that is wrong, one honest one that is silent for a while, refusals with a rest of 10 s, a start of ours, a leap of the slot number at the end.
 * What must hold: no price until the chain has made its 150 slots, no opening until it has made its 1,500, and both are back after that.
 */
import { Sim } from "./sim.ts";
import { rng } from "./world.ts";

type Any = any; // the fakes are changed from outside here
export async function course(seed: number, /** two are wrong: the control, which must fail */ two = false): Promise<{ bad: string[]; what: string; price: number; opening: number; shut: number }> {
  const r = rng(9_000 + seed), pick = <T,>(x: T[]) => x[Math.floor(r() * x.length)]!, ms = pick([220, 400, 600]), stop = pick([1_300, 1_500, 3_600]), on = 150 + stop, key = r() < 0.5, busy = r() < 0.5;
  const liar = pick([-1, 0, 1, 2]), lie = pick(["went", "went", "went", "stood", "flips", "far ahead", "hangs"]), second = two ? (liar + 1) % 3 : -1;
  const still = pick([-1, 0, 1, 2].filter((x) => x < 0 || (x !== liar && liar >= 0) || liar < 0)), from = on + pick([-stop - 60, -300, -20, -3, 10, 70, 100]), long = pick([5, 25, 60, 200, 900]), share = pick([0, 0.1, 0.3]), again = pick([undefined, undefined, -200, -5, 3, 20, 80, 200, 400]), forget = r() < 0.5, leap = pick([0, 0, 1, 5, 140, 200, 1_400, Math.floor((stop * 1_000) / ms)]);
  const sim: Any = await Sim.make({ markets: [{ id: "A", sol: true, pools: [{ kind: "cl", depth: 500_000 }] }], seed, slotMs: ms }), P = sim.world.providers, set = sim.cfg.providers, w = sim.world, real = w.fetch, make = sim.make, bad: string[] = []; let base = Infinity, prices = 0, firstPrice = Infinity, firstOpen = Infinity, shut = 0;
  const made = () => sim.slot - base; // slots with a block since the chain goes on
  set[1].callsPerSecond = 0.6; if (!key) { P[2].maxAccounts = set[2].maxAccounts = 10; set[2].callsPerSecond = 0.9; }
  w.fetch = async (u: string, o: unknown) => { const i = P.findIndex((p: { url: string }) => String(u).startsWith(new URL(p.url).origin)); if ((i === 1 || (i === 2 && !key)) && r() < share) { await sim.clock.sleep(60); return new Response("no", { status: 429, headers: { "retry-after": "10" } }); } return real(u, o); };
  sim.make = (...x: unknown[]) => { const p = make(...x); p.onReading = () => { const n = made(); if (n < 0 || base === Infinity) return; prices++; firstPrice = Math.min(firstPrice, n); if (n < 148) bad.push(`price ${n} slots after`); }; return p; };
  try {
    sim.start(); sim.at(150, () => { sim.chain.pace(0); const s0 = sim.slot, t0 = sim.clock.t;
      const ans = w.answer.bind(w); w.answer = (k: number, m: string, p: number[]) => { const x = ans(k, m, p); if ((k !== liar && k !== second) || (lie === "hangs" && k === liar)) return x; const ran = s0 + Math.floor((sim.clock.t - t0) / ms), s = k === second || lie === "went" ? Math.max(ran, sim.slot) : lie === "stood" ? s0 : lie === "flips" ? (Math.floor(sim.clock.t / 7_000) % 2 ? ran : s0) : ran + 100_000;
        if (m === "getSlot") return { result: s }; if (m === "getBlockTime") return { result: lie === "stood" && k !== second ? Math.floor(t0 / 1_000) : Math.floor(sim.clock.t / 1_000 - ((s - p[0]) * ms) / 1_000) }; if (x.result?.context) x.result.context.slot = s; return x; }; if (lie === "hangs" && liar >= 0) P[liar].fault.hang = true; });
    if (still >= 0) { sim.at(Math.max(1, from), () => { P[still].fault.hang = true; }); sim.at(Math.max(1, from) + long, () => { P[still].fault.hang = false; }); }
    sim.at(on, () => { sim.chain.pace(ms, leap); base = sim.slot; }); if (again !== undefined) sim.at(on + again, () => sim.restart(forget));
    if (busy) sim.every(2, () => sim.impl.want("A"), 10); const end = on + (1_500 * ms) / 1_000 + 120;
    sim.every(0.5, () => { const open = sim.impl.room("A") > 0, s = sim.s; if (s > 40 && s < 150) { if (!open) shut++; } if (s <= on || base === Infinity) return; const n = made(); if (open && n < 1_498) bad.push(`opening ${n} slots after`); if (open) firstOpen = Math.min(firstOpen, n); }, 0.7);
    await sim.run(end)
    // liveness: nobody silent any more in the last part, and at most one wrong: prices and openings are back
    const quiet = still < 0 || Math.max(1, from) + long < on + 60; if (quiet && !prices) bad.push("no price at all after it"); if (quiet && firstOpen === Infinity) bad.push("no opening until 120 s after the 1,500 slots");
  } finally { sim.close(); }
  return { bad: [...new Set(bad)], price: firstPrice, opening: firstOpen, shut: shut / 2, what: `slots ${ms} ms, stop ${stop} s, leap ${leap}, liar ${liar + 1} ${liar < 0 ? "" : lie}, silent ${still + 1} ${still < 0 ? "" : `from ${from - on} s for ${long}`}, refusals ${share}, again ${again ?? "no"}${again === undefined ? "" : forget ? " empty" : " disk"}, third ${key ? "key" : "publicnode"}, ${busy ? "orders" : "no orders"}` };
}

/**
 * A drawn course in which the chain may also stand in pieces, and its slot number leap at any moment, more than once; the wrong provider may be another one later. There is no scene to know here: at every reading the slots that the chain really made are counted.
 * What must hold: a price only when it made its last 150 slots within 330 s; one with a limit over $0 only when it made these within 130 s and its last 1,500 within 20 minutes. (`LATE_S`: a reading is some seconds old.) And both are back in the end.
 * What README leaves open is taken off: a leap of fewer than 120 numbers may count; so may a larger one that was not seen: ours was started after it, or so many right providers as make two with a wrong one were not heard for so long that they could have made the slots.
 */
export async function pieces(seed: number, two = false): Promise<{ bad: string[]; what: string; readings: number; open: number; strict: boolean }> {
  const r = rng(50_000 + seed), pick = <T,>(x: T[]) => x[Math.floor(r() * x.length)]!, LATE_S = 12, ms = pick([220, 400, 600]), stop = pick([0, 100, 600, 1_500, 1_500, 1_500, 3_600]), on = 1_000 + stop, key = r() < 0.5, busy = r() < 0.6;
  const go = pick([0.4, 1, 1, 5, 20]), stand = pick([10, 20, 25, 29, 45]), times = pick([0, 0, 0, 3, 12, 40]), n = Math.min(times, Math.floor(700 / (go + stand))), whole = on + n * (go + stand), leaps = Array.from({ length: pick([0, 1, 1, 1, 2]) }, () => ({ s: on + pick([0, 0.7, 2, 3, 6, 17, 30, 55, 100, 300, 500]) + r(), size: pick([5, 21, 60, 140, 200, 700, 1_400, 1_500, 1_500, 5_000]) })).sort((a, b) => a.s - b.s);
  const liar = pick([-1, 0, 1, 2]), lie = pick(["went", "went", "stood", "flips", "far ahead", "hangs", "first another"]), second = two ? (liar + 1) % 3 : -1, still = pick([-1, 0, 1, 2].filter((x) => x < 0 || x !== liar)), quiet = Math.max(400, on + pick([-stop - 60, -300, -20, -3, 10, 70, 300])), long = pick([5, 25, 60, 200, 900]), share = pick([0, 0, 0.1, 0.3]);
  const again = Array.from({ length: pick([0, 0, 0, 1, 2]) }, () => ({ s: Math.max(450, on + pick([-200, -5, 3, 20, 80, 200, 400, 700]) + r()), forget: r() < 0.5 }));
  const sim: Any = await Sim.make({ markets: [{ id: "A", sol: true, pools: [{ kind: "cl", depth: 500_000 }] }], seed, slotMs: ms }), P = sim.world.providers, set = sim.cfg.providers, w = sim.world, real = w.fetch, make = sim.make, bad: string[] = []; let gone = 0, readings = 0, open = 0, last = 0, ours = 0, held = 0;
  const made = () => sim.slot - gone, past: { s: number; made: number }[] = [], did: { made: number; size: number; s: number; missed: Set<number> }[] = [], heard = [0, 0, 0];
  /** how long ago had the chain all but its last `n` slots (less those that a leap may give away)? */
  const age = (n: number) => { const now = made(), given = did.filter((l) => now - l.made < n && (l.size < 120 || l.missed.size >= (liar < 0 ? 2 : 1))).reduce((x, l) => x + l.size, 0), then = now - Math.max(1, n - 2 - given); let a = 0, b = past.length; while (a < b) { const m = (a + b) >> 1; if (past[m]!.made <= then) a = m + 1; else b = m; } return a ? sim.s - past[a - 1]!.s : Infinity; };
  set[1].callsPerSecond = 0.6; if (!key) { P[2].maxAccounts = set[2].maxAccounts = 10; set[2].callsPerSecond = 0.9; }
  w.fetch = async (u: string, o: unknown) => { const i = P.findIndex((p: { url: string }) => String(u).startsWith(new URL(p.url).origin)); if ((i === 1 || (i === 2 && !key)) && r() < share) { await sim.clock.sleep(60); return new Response("no", { status: 429, headers: { "retry-after": "10" } }); } const x = await real(u, o), s = sim.s, j = JSON.parse((o as { body: string }).body); if (i === liar || i === second || !(j.method === "getMultipleAccounts" || j.params?.[0]?.commitment === "confirmed")) return x;
    const gap = s - heard[i]!; for (const l of did) if (heard[i]! < l.s && (gap > 130 || l.size + (gap * 1_000) / ms <= (gap * 1_000) / 180 + 4)) l.missed.add(i); heard[i] = s; return x; };
  sim.make = (...x: unknown[]) => { const p = make(...x); p.onReading = () => { if (sim.s < 420) return; readings++; last = sim.s; const a = age(150); if (a > 330 + LATE_S) bad.push(`price: the last 150 slots took ${a.toFixed(0)} s`); if (!(p.room("A") > 0)) return; open++; const b = age(1_500); if (a > 130 + LATE_S) bad.push(`limit: the last 150 slots took ${a.toFixed(0)} s`); if (b > 1_200 + LATE_S) bad.push(`limit: the last 1,500 slots took ${b.toFixed(0)} s`); }; return p; };
  let stands = false, owed = 0; const run = () => { stands = false; sim.chain.pace(ms, owed); if (owed) did.push({ made: made() - owed, size: owed, s: sim.s, missed: new Set() }); gone += owed; owed = 0; }, halt = () => { stands = true; sim.chain.pace(0); };
  try {
    past.push({ s: 0, made: made() - 3_600_000 / ms }); sim.start(); sim.every(0.5, () => { past.push({ s: sim.s, made: made() }); }, 0.1);
    const begin = 1_000, lying = lie === "first another" ? Math.max(500, on - 100) : 400; sim.at(lying, () => { const s0 = sim.slot, t0 = sim.clock.t, ans = w.answer.bind(w); if (lie === "hangs" && liar >= 0) { P[liar].fault.hang = true; return; }
      w.answer = (k: number, m: string, p: number[]) => { const x = ans(k, m, p); if (k !== liar && k !== second) return x; const ran = s0 + Math.floor((sim.clock.t - t0) / ms), s = k === second || lie === "went" || lie === "first another" ? Math.max(ran, sim.slot) : lie === "stood" ? s0 : lie === "flips" ? (Math.floor(sim.clock.t / 7_000) % 2 ? Math.max(ran, sim.slot) : s0) : ran + 100_000;
        if (m === "getSlot") return { result: s }; if (m === "getBlockTime") return { result: lie === "stood" && k !== second ? Math.floor(t0 / 1_000) - 36_000 : Math.floor(sim.clock.t / 1_000 - ((s - p[0]!) * ms) / 1_000) }; if (x.result?.context) x.result.context.slot = s; return x; }; });
    // one that is wrong about its blocks, and true again 130 s and more before the next one is wrong
    if (lie === "first another" && liar >= 0 && stop >= 600) { const k = (liar + 1) % 3, ans = w.answer.bind(w); w.answer = (i: number, m: string, p: number[]) => (i === k && m === "getBlockTime" && sim.s > begin + 5 && sim.s < on - 240 ? { result: Math.floor(sim.clock.t / 1_000) - 100 } : ans(i, m, p)); }
    if (still >= 0) { sim.at(quiet, () => { P[still].fault.hang = true; }); sim.at(quiet + long, () => { P[still].fault.hang = false; }); }
    if (stop) { sim.at(begin, halt); sim.at(on, run); } for (let i = 0; i < n; i++) { sim.at(on + i * (go + stand) + go, halt); sim.at(on + (i + 1) * (go + stand), run); }
    for (const l of leaps) sim.at(l.s, () => { owed += l.size; if (!stands) run(); }); for (const a of again) sim.at(a.s, () => { for (const l of did) for (const i of [0, 1, 2]) l.missed.add(i); sim.restart(a.forget); });
    if (busy) sim.every(2, () => sim.impl.want("A"), 410); const end = Math.max(whole, ...leaps.map((l) => l.s), ...again.map((a) => a.s), still < 0 ? 0 : quiet + long) + (1_500 * ms) / 1_000 + 150;
    // (at the end only this rule must be out of the way. With one that is wrong and refusals the two others may not agree for minutes, and the depth may be unknown, by an older rule: the health text says $0 then too)
    sim.every(1, () => { if (!(sim.impl.room("A") > 0) && JSON.parse(sim.impl.health()).markets.A.room > 0) ours++; if (JSON.parse(sim.impl.health()).nodes.some((x: Any, i: number) => i !== liar && i !== second && x.steady === false)) held++; }, end - 100); await sim.run(end);
    if (last < end - (1_500 * ms) / 1_000 - 150) bad.push("no price since the chain goes on for good"); if (held > 30) bad.push(`a right provider does not count in ${held} of the last 100 s`); if (ours > 30) bad.push(`openings shut by the rule in ${ours} of the last 100 s`);
  } finally { sim.close(); }
  return { bad: [...new Set(bad)], readings, open, strict: did.some((l) => l.size >= 120 && l.missed.size < (liar < 0 ? 2 : 1)), what: `slots ${ms} ms, stop ${stop} s, then ${n} times ${go} s going and ${stand} s standing, leaps ${leaps.map((l) => `${l.size} at ${(l.s - on).toFixed(0)}`).join(" and ") || "none"}, liar ${liar + 1} ${liar < 0 ? "" : lie}, silent ${still + 1} ${still < 0 ? "" : `from ${(quiet - on).toFixed(0)} s for ${long}`}, refusals ${share}, starts ${again.map((a) => `${(a.s - on).toFixed(0)}${a.forget ? " empty" : ""}`).join(" and ") || "none"}, third ${key ? "key" : "publicnode"}, ${busy ? "orders" : "no orders"}` };
}
