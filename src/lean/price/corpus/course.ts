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
