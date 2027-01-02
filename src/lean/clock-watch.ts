/**
 * A machine has two clocks. The time of day is for others to read, and can be set. The running clock (process.hrtime) is for how long something takes: setting the time of day does not move it.
 * `watchClock` says when the two move against each other.
 */
const precise = (): number => { const [s, ns] = process.hrtime(); return s * 1000 + ns / 1e6; };
export interface ClockSteps { count: number; lastMs: number; lastAt: string | null }

/** Looks once a second. `say` hears once of each move of more than 50 ms of the time of day against the running clock since the last look (one that is taken back before the next look is not seen).
 *  What it returns is for the health page: how many moves, the last one and the time of day after it */
export function watchClock(say: (s: string) => void, { day = (): number => Date.now(), run = precise, every = 1000 } = {}): ClockSteps {
  const seen: ClockSteps = { count: 0, lastMs: 0, lastAt: null };
  /** undefined: we were held up between the two clocks, and the readings do not belong together */
  const apart = () => { const a = run(), d = day(), b = run(); return b - a > 10 ? undefined : d - (a + b) / 2; };
  let was = apart();
  setInterval(() => {
    const is = apart(); if (is === undefined) return;
    if (was !== undefined && Math.abs(is - was) > 50) { seen.count++; seen.lastMs = Math.round(is - was); seen.lastAt = new Date(day()).toISOString(); say(`the time of day moved by ${seen.lastMs} ms against the running clock`); }
    was = is;
  }, every).unref();
  return seen;
}
