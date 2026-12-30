/**
 * One drawn stop of the chain of 2 minutes to an hour (halt.test.ts): one provider that is wrong, one honest one that is silent for a while, refusals with a rest of 10 s, starts of ours with the disk kept or empty and after having been away, leaps of the slot number.
 * What must hold: no reading from its end until 55 s after it, and prices again once everybody honest is heard. It is a robot or the orders feed.
 */
import { Sim } from "./sim.ts";
import { rng } from "./world.ts";

type Any = any; // the fakes are changed from outside here
export async function drawn(seed: number, /** two are wrong: the control, which must fail */ two = false): Promise<{ bad: string[]; what: string }> {
  const r = rng(7_000 + seed), pick = <T,>(x: T[]) => x[Math.floor(r() * x.length)]!, ms = pick([220, 400, 600]), stop = pick([130, 300, 600, 1_500, 3_600]), on = 150 + stop, few = r() < 0.5, share = pick([0, 0.1, 0.3]);
  const liar = two ? pick([0, 1, 2]) : pick([-1, 0, 1, 2]), lie = two ? "goes on" : pick(["goes on", "goes on", "flips", "far ahead", "old slots", "hangs"]), second = two ? (liar + 1) % 3 : -1;
  const still = two ? -1 : pick([-1, 0, 1, 2].filter((x) => x < 0 || x !== liar)), from = pick([-stop - 140, -stop - 20, -stop + 5, -Math.floor(stop / 2), -20, -3, 1, 10]), long = pick([5, 25, 59, 200, 900]), again = [pick([undefined, undefined, -Math.floor(stop / 2), -5]), pick([undefined, 2, 20, 50])], leap = pick([0, 0, 1, 5, 21, 200, 1_500]), later = pick([0, 0, 2, 17]), robot = r() < 0.5, empty = r() < 0.2, gone = pick([0, 0, 15, 45, 100]);
  const sim: Any = await Sim.make({ markets: [{ id: "A", sol: true, pools: [{ kind: "cl", depth: 500_000 }] }], seed, slotMs: ms }), P = sim.world.providers, set = sim.cfg.providers, w = sim.world, real = w.fetch, make = sim.make, bad: string[] = []; let after = 0;
  if (robot) sim.cfg.rooms = false; set[1].callsPerSecond = 0.6; if (few) { P[2].maxAccounts = set[2].maxAccounts = 10; set[2].callsPerSecond = 0.9; }
  w.fetch = async (u: string, o: unknown) => { const i = P.findIndex((p: { url: string }) => String(u).startsWith(new URL(p.url).origin)); if ((i === 1 || (i === 2 && few)) && r() < share) { await sim.clock.sleep(60); return new Response("no", { status: 429, headers: { "retry-after": "10" } }); } return real(u, o); };
  sim.make = (...x: unknown[]) => { const p = make(...x); p.onReading = () => { const s = sim.s - on; if (s > 0 && s < 55) bad.push(`a reading ${s.toFixed(1)} s after`); if (s >= 55) after++; }; return p; };
  try {
    sim.start(); const end = on + Math.max(200, still >= 0 ? from + long + 150 : 0);
    sim.at(150, () => { sim.chain.pace(0); const s0 = sim.slot, t0 = sim.clock.t, ans = w.answer.bind(w);
      w.answer = (k: number, m: string, p: unknown[]) => { const x = ans(k, m, p); if ((k !== liar && k !== second) || lie === "hangs") return x; const ran = Math.max(sim.slot, s0 + Math.floor((sim.clock.t - t0) / ms)), s = lie === "goes on" ? ran : lie === "flips" ? (Math.floor(sim.clock.t / 7_000) % 2 ? ran : s0) : lie === "far ahead" ? ran + 100_000 : ran - 1_450; if (m === "getSlot") return { result: s }; if (x.result?.context) x.result.context.slot = s; return x; }; if (lie === "hangs" && liar >= 0) P[liar].fault.hang = true; });
    if (still >= 0) { sim.at(on + from, () => { P[still].fault.hang = true; }); sim.at(on + from + long, () => { P[still].fault.hang = false; }); }
    sim.at(on, () => sim.chain.pace(ms, later ? 0 : leap)); if (later) sim.at(on + later, () => sim.chain.pace(ms, leap)); for (const a of again) if (a !== undefined) { sim.at(on + a - gone, () => sim.impl.stop()); sim.at(on + a, () => sim.restart(empty && "all")); }
    if (r() < 0.5) sim.every(2, () => sim.impl.want("A"), 10); await sim.run(end); if (after < 5) bad.push(`${after} readings from 55 s after it to the end`);
  } finally { sim.close(); }
  return { bad: [...new Set(bad)], what: `slots ${ms} ms, stop ${stop} s, leap ${leap} at ${later} s, liar ${liar + 1} ${liar < 0 ? "" : lie}, silent ${still + 1} ${still < 0 ? "" : `from ${from} s for ${long}`}, refusals ${share}, starts ${again.filter((a) => a !== undefined).join(" and ") || "none"}, third ${few ? "with few calls" : "no limit"}, ${robot ? "robot" : "feed"}, away ${gone} s before a start${empty ? ", disk empty" : ""}` };
}
