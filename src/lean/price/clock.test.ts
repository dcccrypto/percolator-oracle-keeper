/**
 * From when a pool's own program lets a swap through, by the chain's clock: Raydium CPMM and CLMM `open_time` (CLMM: only after it), Meteora DAMM v2 `activation_point` (a time or a slot), Orca with an adaptive fee
 * `trade_enable_timestamp` in its oracle account. From the programs: raydium-cp-swap 4de1349 (swap_base_input.rs), raydium-clmm 7eb1844 (swap.rs), whirlpools 044d082 (state/oracle.rs is_trade_enabled),
 * damm-v2-sdk (helpers/common.ts isSwapEnabled). Real accounts from __fixtures__; the fields in question are set here.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { inflateSync } from "node:zlib";
import { Keypair, PublicKey } from "@solana/web3.js";
import type { PoolLeg } from "../pushfeed/policy.ts";
import { createPrices } from "./index.ts";
import type { Account } from "./nodes.ts";
import { accountsOf, More, Plan, PROGRAMS, says, SHARED, type MarketCfg, type Says } from "./pools.ts";
import { sleep } from "./settings.ts";
import { CLOCK_KEY, clockAt, fakeProvider, type Made } from "./testkit.ts";

const load = (n: string) => JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "__fixtures__", `${n}.json`), "utf8"));
const F = load("launch-pools") as { markets: MarketCfg[]; accounts: Record<string, [string, string] | null> }, U = load("pools-user");
type World = Map<string, Account | null>;
const NOW = 1_798_782_432n, SLOT = 488_481_868n;
/** our own clock, beside the chain's */
const ours = () => Number(NOW) * 1000, plan0 = () => new Plan(ours);
/** the same, running on */
const running = () => { const t0 = Date.now(); return () => ours() + Date.now() - t0; };
const chain = (): World => new Map<string, Account | null>([...Object.entries(F.accounts).map(([k, a]) => [k, a && { owner: a[0], data: inflateSync(Buffer.from(a[1], "base64")) }] as const), ...["account", "vaultA", "vaultB"].map((k) => U.damm2_met_usdc[k]).map((r: { address: string; owner: string; data: string }) => [r.address, { owner: r.owner, data: Buffer.from(r.data, "base64") }] as const), [CLOCK_KEY, clockAt(NOW, SLOT)]]);
/** as the engine asks: what is missing is asked for once more, of the same moment */
const ask = (m: MarketCfg, w: World, deep = false, plan = plan0()): Says | undefined => { for (let i = 0; i < 4; i++) try { return says(m, new Map(plan.keys(m, deep).map((k) => [k, w.get(k) ?? null])), plan, deep); } catch (e) { if (!(e instanceof More)) throw e; } return undefined; };
const changed = (w: World, k: string, f: (d: Buffer) => void): World => { const a = w.get(k)!, data = Buffer.from(a.data); f(data); return new Map(w).set(k, { ...a, data }); };

/** one pool of a market of the launch, alone */
const only = (id: string, dex: string, n = 0): MarketCfg => { const m = F.markets.find((x) => x.id === id)!; return { ...m, pools: [m.pools.filter((p) => p.dex === dex)[n]!] }; };
const damm: MarketCfg = { id: "damm", pools: [U.damm2_met_usdc.leg as PoolLeg], maxSpreadBps: 200, dexVol24hUsd: 0 };
const ADAPTIVE = only("ZEC", "orca-whirlpool", 1), ORACLE = PublicKey.findProgramAddressSync([Buffer.from("oracle"), new PublicKey(ADAPTIVE.pools[0]!.pool).toBuffer()], new PublicKey(PROGRAMS["orca-whirlpool"]!))[0].toBase58();

/** `set`: the pool's own field says `t`. `now`: the chain's clock in the same unit. `first`: the first value of the field at which a swap is still refused */
interface Kind { m: MarketCfg; now: bigint; first: bigint; set(w: World, t: bigint): World }
const field = (m: MarketCfg, f: (d: Buffer, t: bigint) => void) => (w: World, t: bigint) => changed(w, m.pools[0]!.pool, (d) => f(d, t));
const KINDS: Record<string, Kind> = {
  "raydium-cpmm": { m: only("USELESS", "raydium-cpmm"), now: NOW, first: NOW + 1n, set: field(only("USELESS", "raydium-cpmm"), (d, t) => { d.writeBigUInt64LE(t, 373); }) },
  "raydium-clmm": { m: only("BIRB", "raydium-clmm"), now: NOW, first: NOW, set: field(only("BIRB", "raydium-clmm"), (d, t) => { d.writeBigUInt64LE(t, 1080); }) },
  "meteora-damm-v2, by time": { m: damm, now: NOW, first: NOW + 1n, set: field(damm, (d, t) => { d.writeBigUInt64LE(t, 472); d[480] = 1; }) },
  "meteora-damm-v2, by slot": { m: damm, now: SLOT, first: SLOT + 1n, set: field(damm, (d, t) => { d.writeBigUInt64LE(t, 472); d[480] = 0; }) },
  "orca-whirlpool with an adaptive fee": { m: ADAPTIVE, now: NOW, first: NOW + 1n, set: (w, t) => changed(w, ORACLE, (d) => { d.writeBigUInt64LE(t, 40); }) },
};

for (const [what, { m, now, first, set }] of Object.entries(KINDS)) test(`clock, ${what}: price and depth at the values of its field around the chain's clock`, () => {
  const w = chain(), pool = m.pools[0]!.pool;
  for (const deep of [false, true]) {
    const open = ask(m, set(w, first - 1n), deep)!; assert.ok(open.px! > 0 && (!deep || open.depth > 0), JSON.stringify(open));
    for (const t of [first, first + 3_600n, 2n ** 62n]) { const plan = plan0(); assert.equal(ask(m, set(w, t), deep, plan), undefined, `deep ${deep}, ${t - now} from the clock`); assert.equal(plan.mute.get(pool), "not open yet"); }
    const plan = plan0(); ask(m, set(w, first), deep, plan); assert.equal(ask(m, set(w, first - 1n), deep, plan)!.px, open.px, "the same memory, once it is time"); assert.equal(plan.mute.size, 0);
  }
  const plan = plan0(); ask(m, set(w, first - 1n), false, plan); assert.ok(plan.keys(m).length <= accountsOf(m, (p) => plan.fine(p) === true) + SHARED, `${plan.keys(m).length} accounts`); assert.ok(plan.keys(m).includes(CLOCK_KEY), "also after its start");
});

test("clock: a start more than a day before our own clock asks nothing of the chain's; one within the day, and any start in slots, does", () => {
  for (const [what, { m, first, set }] of Object.entries(KINDS)) {
    if (what.startsWith("orca")) continue; // its start is in the oracle, which is read with the clock
    const inSlots = what.endsWith("slot"), without = (t: bigint) => new Map(set(chain(), t)).set(CLOCK_KEY, null);
    for (const [t, asks] of [[first - 86_402n, inSlots], [first - 86_401n, true]] as const) { const plan = plan0(); assert.equal(ask(m, without(t), false, plan)?.px === undefined, asks, `${what} ${t - first}`); assert.equal(plan.keys(m).includes(CLOCK_KEY), asks, what); }
  }
});

test("clock, orca with an adaptive fee: once a node has shown a start more than a day past, its next looks ask neither the oracle nor the clock; ten minutes later they ask again", () => {
  const { m, set } = KINDS["orca-whirlpool with an adaptive fee"]!, at = (start: bigint) => set(chain(), start), oracleAsked = (plan: Plan) => plan.keys(m, true).includes(ORACLE) || plan.keys(m, true).includes(CLOCK_KEY);
  for (const deep of [false, true]) {
    let t = ours(); const plan = new Plan(() => t), long = at(NOW - 86_401n), px = ask(m, long, deep, plan)!.px!; assert.ok(px > 0);
    assert.equal(ask(m, long, deep, plan)!.px, px); assert.ok(!oracleAsked(plan), `deep ${deep}`);
    const without = new Map(long).set(ORACLE, null).set(CLOCK_KEY, null); assert.equal(ask(m, without, deep, plan)!.px, px);
    // a node that said so wrongly is believed for ten minutes and no longer
    const later = at(NOW + 3_600n); t += 9 * 60_000; assert.equal(ask(m, later, deep, plan)!.px, px); t += 60_000; assert.equal(ask(m, later, deep, plan), undefined, `deep ${deep}`); assert.equal(plan.mute.get(m.pools[0]!.pool), "not open yet"); assert.ok(oracleAsked(plan));
  }
  const plan = plan0(), near = at(NOW - 86_400n); ask(m, near, false, plan); ask(m, near, false, plan); assert.ok(plan.keys(m).includes(ORACLE) && plan.keys(m).includes(CLOCK_KEY), "a start within the day is asked each time");
});

test("clock: a pool with such a field says nothing without the chain's clock, nor with an account that is not it", () => {
  for (const [what, { m, set, first }] of Object.entries(KINDS)) {
    const w = set(chain(), first - 1n); assert.ok(ask(m, w)?.px, what);
    const c = w.get(CLOCK_KEY)!; for (const x of [null, { ...c, owner: "11111111111111111111111111111111" }, { ...c, data: c.data.subarray(0, 39) }]) assert.equal(ask(m, new Map(w).set(CLOCK_KEY, x)), undefined, what);
  }
});

test("clock, orca with an adaptive fee: its oracle account has to be there, of that program, marked as one and of this pool", () => {
  const w = chain(), o = w.get(ORACLE)!; assert.ok(ask(ADAPTIVE, w)?.px);
  for (const x of [null, { ...o, owner: "11111111111111111111111111111111" }, { ...o, data: o.data.subarray(0, 47) }]) assert.equal(ask(ADAPTIVE, new Map(w).set(ORACLE, x)), undefined);
  for (const at of [0, 8]) assert.equal(ask(ADAPTIVE, changed(w, ORACLE, (d) => { d[at]! ^= 1; })), undefined, `byte ${at}`);
});

test("clock, meteora-damm-v2: a kind of activation point that is neither a slot nor a time says nothing", () => {
  assert.equal(ask(damm, changed(chain(), damm.pools[0]!.pool, (d) => { d[480] = 2; })), undefined);
});

test("clock: of three pools, one that is before its time has no vote in the price and counts $0 of depth", () => {
  const m = KINDS["raydium-cpmm"]!.m, real = m.pools[0]!, w = changed(chain(), real.pool, (e) => { for (const o of [341, 349, 357, 365, 397, 405]) e.writeBigUInt64LE(0n, o); }), d = w.get(real.pool)!.data; // (nothing is owed)
  /** the same pool again, at another address with vaults of its own that hold `part` of the money */
  const copy = (part: bigint): PoolLeg => { const e = Buffer.from(d), at = Keypair.generate().publicKey.toBase58(); for (const o of [72, 104]) { const v = new PublicKey(d.subarray(o, o + 32)).toBase58(), mine = Keypair.generate().publicKey; w.set(mine.toBase58(), changed(w, v, (x) => { x.writeBigUInt64LE((x.readBigUInt64LE(64) * part) / 10n, 64); }).get(v)!); mine.toBuffer().copy(e, o); } w.set(at, { ...w.get(real.pool)!, data: e }); return { ...real, pool: at }; };
  const three = { ...m, pools: [real, copy(5n), copy(8n)] }, all = ask(three, w, true)!;
  const x = changed(w, three.pools[2]!.pool, (e) => { e.writeBigUInt64LE(NOW + 3_600n, 373); }), two = ask(three, x, true)!;
  assert.ok(two.px! > 0 && two.share === 0); assert.ok(two.depth < 0.5 * all.depth && two.depth > 0, `$${two.depth} of $${all.depth}`);
});

test("clock: pools without such a field need no clock; shut in their own ways they say nothing", () => {
  const without = new Map(chain()).set(CLOCK_KEY, null);
  for (const m of [only("Fartcoin", "raydium-amm-v4"), only("AgenC", "pumpswap"), only("PENGU", "orca-whirlpool"), KINDS["raydium-clmm"]!.m]) { const plan = plan0(); assert.ok(ask(m, without, false, plan)?.px, m.id); assert.ok(!plan.keys(m, true).includes(CLOCK_KEY), m.id); }
  const w = chain(), PUMP = PublicKey.findProgramAddressSync([Buffer.from("global_config")], new PublicKey(PROGRAMS.pumpswap!))[0].toBase58();
  const shut = (m: MarketCfg, k: string, f: (d: Buffer) => void) => assert.equal(ask(m, changed(w, k, f)), undefined, `${m.id} ${f}`), at = (m: MarketCfg) => m.pools[0]!.pool;
  const v4 = only("Fartcoin", "raydium-amm-v4"); for (const status of [1n, 4n, 7n]) shut(v4, at(v4), (d) => { d.writeBigUInt64LE(status, 0); }); // 7: waiting for its open time
  for (const bit of [0b1000, 0b10000]) shut(only("AgenC", "pumpswap"), PUMP, (d) => { d[56]! |= bit; }); // no buys, or no sells
  shut(damm, at(damm), (d) => { d[481] = 1; }); shut(KINDS["raydium-cpmm"]!.m, at(KINDS["raydium-cpmm"]!.m), (d) => { d[329]! |= 4; }); shut(KINDS["raydium-clmm"]!.m, at(KINDS["raydium-clmm"]!.m), (d) => { d[389]! |= 16; });
});

test("clock: robots, orders and room over three providers get nothing from a pool before its time, and a price when the chain's clock reaches it", { timeout: 90_000 }, async () => {
  const { m, set } = KINDS["raydium-cpmm"]!, opens = NOW + 1_000n, made = set(chain(), opens) as unknown as Made, env = () => ({ now: running(), sleep, fetch, log: () => {}, store: { get: () => undefined, set: () => {} } });
  const nodes = await Promise.all(["a", "b", "c"].map((k) => fakeProvider(made, k))), cfg = { providers: nodes.map((n, i) => ({ url: n.url, headers: { "x-api-key": "abc"[i]! } })), markets: [m], devnet: true, limits: { least: 0, share: 0.1, most: Infinity, rise: Infinity, fullFeeBp: 0 } };
  const p = createPrices(env(), cfg); let q: ReturnType<typeof createPrices> | undefined;
  try {
    let readings = 0; p.onReading = () => { readings++; }; assert.equal(await p.order(m.id, "long"), null); await sleep(3_000);
    assert.equal(p.mean(m.id), undefined); assert.equal(await p.robot(m.id), null); assert.equal(p.last(m.id), undefined); assert.equal(readings, 0); assert.equal(p.room(m.id), 0);
    made.set(CLOCK_KEY, clockAt(opens, SLOT + 2_500n));
    const end = Date.now() + 30_000; while (!p.mean(m.id) && Date.now() < end) await sleep(100); assert.ok((await p.robot(m.id))!.px > 0); assert.ok((await p.order(m.id, "long"))!.px > 0);
    q = createPrices(env(), cfg); const until = Date.now() + 20_000; while (!(q.room(m.id) > 0) && Date.now() < until) await sleep(100); assert.ok(q.room(m.id) > 0, "the room of a pool that is open");
  } finally { p.stop(); q?.stop(); for (const n of nodes) n.close(); }
});

test("clock: one provider whose clock says otherwise than that of the two others decides nothing", { timeout: 90_000 }, async () => {
  const { m, set } = KINDS["raydium-cpmm"]!, opens = NOW + 1_000n, before = set(chain(), opens) as unknown as Made, after = new Map(before).set(CLOCK_KEY, clockAt(opens + 1_000n, SLOT + 5_000n));
  for (const [maps, priced] of [[[after, before, before], false], [[before, after, after], true]] as const) {
    const nodes = await Promise.all(["a", "b", "c"].map((k, i) => fakeProvider(maps[i]!, k))), p = createPrices({ now: running(), sleep, fetch, log: () => {}, store: { get: () => undefined, set: () => {} } }, { providers: nodes.map((n, i) => ({ url: n.url, headers: { "x-api-key": "abc"[i]! } })), markets: [m], devnet: true, rooms: false });
    try { const end = Date.now() + (priced ? 30_000 : 14_000); while (!p.mean(m.id) && Date.now() < end) await sleep(100); assert.equal(!!p.mean(m.id), priced); } finally { p.stop(); for (const n of nodes) n.close(); }
  }
});
