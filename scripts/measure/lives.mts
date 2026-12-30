// lives.mts ROOT FROM TO [devnet] : drawn lives of one market's room. Somebody puts money into the pool and takes it out, trades with himself, the fee changes, ours starts again now and then. Three honest providers, each in its own time.
// The property: the room is never more than twice what the most money that lay there in the last 142 s gives by itself (devnet: or the floor)
import { pathToFileURL } from "node:url";
const [, , root, a, b, net] = process.argv;
const { Rooms, REVIEWED, DEVNET_ROOM } = await import(pathToFileURL(`${root}/src/lean/price/room.ts`).href);
const devnet = net === "devnet", l = devnet ? DEVNET_ROOM : REVIEWED, T0 = 1_800_000_000_000, FEES = [1, 2, 5, 16, 25, 100];
const own = (depth: number, fee: number) => Math.min(l.most, l.share * (l.fullFeeBp > 0 ? Math.min(1, fee / l.fullFeeBp) : 1) * depth);
let bad = 0, looks = 0, lives = 0, lifted = 0;
const worst: string[] = [];
for (let seed = Number(a); seed <= Number(b); seed++) {
  let x = Math.imul(seed, 2654435761) >>> 0;
  const rnd = () => { x = (x + 0x6d2b79f5) >>> 0; let t = Math.imul(x ^ (x >>> 15), 1 | x); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  let t = T0, disk: string | undefined;
  const env = { now: () => t, log: () => {}, sleep: async () => {}, store: { get: () => disk, set: (v: string) => { disk = v; } }, fetch };
  const make = () => new Rooms(env, devnet, devnet ? DEVNET_ROOM : undefined);
  const fees = () => FEES[Math.floor(FEES.length * rnd())]!;
  let rooms = make(), depth = 10 ** (2 + 5 * rnd()), fee = fees(), minute = t + 30_000, over = 0, top = 0;
  const wash: [number, number][] = [], due = [t, t + 7_000, t + 14_000];
  let past: [number, number][] = [];
  for (let k = 0; k < 6 * 60 * 20; k++) { // 20 hours, 10 s a step
    t += 10_000;
    if (rnd() < 0.004) { const r = rnd(); if (r < 0.35) depth = 10 ** (1 + 6 * rnd()); else if (r < 0.5) depth *= 0.001; else if (r < 0.9) wash.push([t, 10 ** (3 + 5.7 * rnd())]); else fee = fees(); }
    past.push([t, own(depth, fee)]); past = past.filter(([at]) => at >= t - 142_000);
    if (rnd() < 0.0008) rooms = make(); // a start of ours, its disk kept
    const vol = wash.reduce((n, [at, v]) => n + (t - at < 86_400_000 ? v : 0), 0), m = { id: "A", pools: [], maxSpreadBps: 200, dexVol24hUsd: vol };
    for (const i of [0, 1, 2]) if (t >= due[i]!) { due[i] = t + 60_000; rooms.say(m, i, { px: 1, depth, feeBp: fee, share: 1 }); }
    if (t >= minute) { minute = t + 60_000; rooms.minute(["A"]); }
    const r: number = rooms.room("A"), alone = Math.max(...past.map(([, o]) => o)), most = Math.max(l.least, 2 * alone);
    looks++; if (r > l.least && r > 1.5 * own(depth, fee) && r <= 2 * own(depth, fee) * (1 + 1e-9)) top++;
    if (r > most * (1 + 1e-9) + 1e-6) { over++; if (over === 1 && worst.length < 5) worst.push(`life ${seed}, minute ${((t - T0) / 60_000).toFixed(0)}: room $${r.toFixed(2)}, the bound $${most.toFixed(2)}, volume $${vol.toFixed(0)}`); }
  }
  lives++; if (over) bad++; if (top) lifted++;
}
for (const w of worst) console.log(w);
console.log(`LIVES ${devnet ? "devnet" : "mainnet"}: ${lives} lives of 20 hours, ${looks} looks, ${bad} lives with a room over the bound; in ${lifted} the volume lifted it by half or more`);
