/** How long a round of the helper takes, and when somebody who waits has the next one, with token accounts that the node refuses among those of the payouts. The helper's own rounds, on a clock of the test's; nothing goes to a chain. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { LAUNCHER_CFG_SIZE } from "../rewrite/vendor/companions/launcher.js";
import { Helper } from "./helper.js";
import { Nodes } from "./nodes.js";

const D = 1_000_000n, key = () => Keypair.generate().publicKey, mint = key(), owner = key(), cfg = key(), usual = (of: PublicKey) => getAssociatedTokenAddressSync(mint, of, true).toBase58(), cfgData = Buffer.alloc(LAUNCHER_CFG_SIZE); cfgData.writeUInt32LE(0x46434c50, 0); mint.toBuffer().copy(cfgData, 72); owner.toBuffer().copy(cfgData, 104);
/** `n` markets whose fees come back as soon as they are paid, of which the node refuses each `every`th's token account; `reads`: requests of the look at the seats. Every answer takes 150 ms. A payout is not counted as a request, so that a world in which more are paid is not slower by that. Runs for `mins` */
export async function run(o: { n: number; every: number; perMin: number; reads?: number; mins: number; code?: number; /** somebody waits in every round, from its beginning on */ waits?: boolean }) {
  let ms = 1_000, count = 0; const timers: { at: number; n: number; f: () => void }[] = [], clock = { now: () => ms, sleep: (x: number) => new Promise<void>((f) => { timers.push({ at: ms + Math.max(0, x), n: count++, f }); }) }, nodes = new Nodes([{} as any], clock), pins = Object.fromEntries(["percolator", "dex", "launcher", "riskController"].map((x) => [x, key()]));
  const h = new Helper({ nodes, pins: { ...pins, launcherCfgs: [cfg] } as any, payer: Keypair.generate(), live: true, perMin: o.perMin, dice: () => 0.5, log: () => undefined }) as any, paid = new Map<string, number>(), ask = async (n = 1) => { for (let i = 0; i < n; i++) { nodes.asked++; await clock.sleep(150); } }, bad = new Set<string>(), whose = new Map<string, PublicKey>(), all: string[] = [];
  for (let i = 0; i < o.n; i++) { const k = key(), c = key(); all.push(k.toBase58()); h.records.set(k.toBase58(), { key: key(), cfg, market: k, creator: c, liquidityBps: 0n, launchSlot: -1_000n }); h.places.set(k.toBase58(), { cfg: key(), lp: key() }); h.pools.set(k.toBase58(), { slot: 0, pool: { name: k.toBase58(), cfg: Buffer.alloc(0), m: { rewardAccrued: 9n * D, bufferAuth: owner } } }); whose.set(usual(c), c); if (o.every && i % o.every === 3) bad.add(usual(c)); }
  const account = (of: PublicKey) => { const d = Buffer.alloc(165); mint.toBuffer().copy(d, 0); of.toBuffer().copy(d, 32); d[108] = 1; return { data: d, owner: TOKEN_PROGRAM_ID }; };
  let began = 0; const rounds: number[] = [];
  h.launched = () => ask(); h.recs = () => ask(); h.see = async () => { await ask(o.reads ?? 1); h.slot = Math.floor(ms / 250); for (const x of h.pools.values()) x.slot = h.slot; }; h.wants = () => h.pays; h.made = () => [];
  h.grew = async () => { await ask(); return !!o.waits; };
  h.get = async (keys: PublicKey[], _good: unknown, no?: (e: unknown) => boolean) => { for (const until = ms + 4_000; ; ) { await ask(); if (!keys.some((k) => bad.has(k.toBase58()))) break; const e = Object.assign(new Error(o.code === -32603 ? "Internal error" : "Invalid param"), { code: o.code ?? -32602 }); if (no?.(e) || ms >= until) throw e; await clock.sleep(500); } return { slot: h.slot, unix: 0n, of: new Map(keys.map((k) => [k.toBase58(), k.equals(cfg) ? { data: cfgData, owner: pins.launcher } : whose.has(k.toBase58()) ? account(whose.get(k.toBase58())!) : null])) }; };
  const fire = h.fire.bind(h); let load: string[] = []; h.fire = (x: any[][]) => { load = x.flat().map((j) => j.market); return fire(x); }; h.hand = async () => { for (const k of load) paid.set(k, (paid.get(k) ?? 0) + 1); await clock.sleep(150); return { ok: true, sig: "s" }; };
  let over = false; void (async () => { while (ms < o.mins * 60_000) { began = ms; const left = await h.round(); await clock.sleep(left); rounds.push(ms - began); } over = true; })();
  while (!over) { for (let i = 0; i < 4; i++) await new Promise((f) => setImmediate(f)); if (over) break; timers.sort((a, b) => a.at - b.at || a.n - b.n); const x = timers.shift()!; ms = Math.max(ms, x.at); x.f(); }
  const mean = (l: number[]) => l.reduce((a, b) => a + b, 0) / Math.max(1, l.length) / 1_000, good = all.filter((k) => !bad.has(usual(h.records.get(k).creator)));
  return { rounds: rounds.length, round: mean(rounds), longest: Math.max(...rounds) / 1_000, perMin: nodes.asked / (ms / 60_000), payouts: [...paid.values()].reduce((a, b) => a + b, 0), creators: good.filter((k) => paid.has(k)).length, of: good.length };
}
const line = (x: Awaited<ReturnType<typeof run>>) => `${x.rounds} rounds of ${x.round.toFixed(1)} s (at most ${x.longest.toFixed(1)}), ${x.perMin.toFixed(0)} requests a minute, ${x.payouts} payouts, ${x.creators} of ${x.of} creators paid`;
for (const [perMin, n, reads, code] of [[30, 25, 1, -32602], [60, 25, 1, -32603], [60, 200, 10, -32602], [60, 200, 10, -32603], [120, 200, 10, -32602]] as const) for (const waits of [false, true]) test(`PACE ${n} markets, ${perMin} requests a minute, ${waits ? "somebody waits in every round" : "nobody waits"}: with every tenth token account refused (${code}) the next round comes as soon as with none refused`, async () => {
  const o = { n, reads, perMin, mins: 12, code, waits }, none = await run({ ...o, every: 0 }), some = await run({ ...o, every: 10 }); console.log(`  none refused: ${line(none)}\n  some refused: ${line(some)}`);
  // (a round in which nobody waits lasts as long as it may. With -32603 the first refusal is waited for, four seconds and the requests of that time, once)
  assert.ok(waits ? some.round <= none.round * 1.03 + (code === -32603 ? 0.5 : 0.2) : some.round <= none.longest + (code === -32603 ? 1.5 : 0.5), `a round: ${some.round} s; with none refused ${none.round}, at most ${none.longest}`); assert.ok(some.creators > 0, "somebody is paid");
});
