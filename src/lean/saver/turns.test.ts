/** The 25 places of a round of payouts: who has one when. The helper's own rounds, over markets whose fees and token accounts the test sets; nothing goes to a chain. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { LAUNCHER_CFG_SIZE } from "../rewrite/vendor/companions/launcher.js";
import { Helper } from "./helper.js";
import { Nodes } from "./nodes.js";
import { further } from "./payto.js";

const D = 1_000_000n, key = () => Keypair.generate().publicKey, mint = key(), owner = key(), cfg = key(), stranger = key(), usual = (of: PublicKey) => getAssociatedTokenAddressSync(mint, of, true).toBase58();
const account = (of: PublicKey) => { const d = Buffer.alloc(165); mint.toBuffer().copy(d, 0); of.toBuffer().copy(d, 32); d[108] = 1; return { data: d, owner: TOKEN_PROGRAM_ID }; };
const cfgData = Buffer.alloc(LAUNCHER_CFG_SIZE); cfgData.writeUInt32LE(0x46434c50, 0); mint.toBuffer().copy(cfgData, 72); owner.toBuffer().copy(cfgData, 104);
interface Market { k: string; creator: PublicKey; fees: bigint; /** false: the creator has handed on every account that could take fees */ takes: boolean; /** the program turns its payout down */ no?: boolean }

/** `n` markets and a helper with `nodes` nodes. Those in `down` turn every payout down; through the others each lands at once */
async function world(n: number, nodes = 1, down: readonly number[] = [], /** so many of the markets have one creator, who has handed on the usual account; a further one is not made yet */ one = 0) {
  let ms = 1_000, slot = 1_000, sent: string[] = [], load: string[] = []; const payer = Keypair.generate(), clock = { now: () => ms, sleep: async () => undefined }, pins = Object.fromEntries(["percolator", "dex", "launcher", "riskController", "oracleAdapter"].map((x) => [x, key()]));
  const h = new Helper({ nodes: new Nodes(Array.from({ length: nodes }, () => ({}) as any), clock as any), pins: { ...pins, launcherCfgs: [cfg] } as any, payer, live: true, perMin: 6_000, dice: () => 0.5, log: () => undefined }) as any;
  const l: Market[] = Array.from({ length: n }, () => ({ k: key().toBase58(), creator: key(), fees: 0n, takes: true })), same = l.slice(n - one), made = new Set<string>(), by = new Map(l.map((m) => [m.k, m])), whose = new Map<string, Market>();
  for (const m of same) m.creator = same[0].creator; const gone = one ? usual(same[0].creator) : "";
  for (const m of l) { h.records.set(m.k, { key: key(), cfg, market: new PublicKey(m.k), creator: m.creator, liquidityBps: 0n }); h.places.set(m.k, { cfg: key(), lp: key() }); for (const a of [usual(m.creator), ...(await further(payer.publicKey, m.creator)).map((x) => x.at.toBase58())]) whose.set(a, m); }
  let asked = 0; h.get = async (keys: PublicKey[]) => { asked++; return { slot, unix: 0n, of: new Map(keys.map((p) => { const a = p.toBase58(), m = whose.get(a); return [a, a === cfg.toBase58() ? { data: cfgData, owner: pins.launcher } : a === gone ? account(stranger) : m && same.includes(m) ? (made.has(a) ? account(m.creator) : null) : m ? account(m.takes ? m.creator : stranger) : null]; })) }; };
  const fire = h.fire.bind(h); h.fire = (x: any[][]) => { load = x.flat().map((j) => j.market); return fire(x); }; h.wants = () => h.pays; h.made = () => [];
  h.hand = async (_: unknown, _fee: number, _units: number, tries: number) => { sent.push(...load); if (down.includes(tries % nodes) || load.some((k) => by.get(k)!.no)) return { ok: false, refused: true, index: -1, code: 908, why: "no", logs: [] }; for (const k of load) { const m = by.get(k)!; m.fees = 0n; if (same.includes(m)) made.add((await further(payer.publicKey, m.creator))[0].at.toBase58()); } return { ok: true, sig: "s" }; };
  /** one round: the markets that had a place in it, and how many requests it made */
  return { l, round: async () => {
    ms += 20_000; h.slot = slot += 80; sent = []; asked = 0; for (const m of l) h.pools.set(m.k, { slot, pool: { name: m.k, m: { rewardAccrued: m.fees, bufferAuth: owner } } });
    await h.fees(); const n = h.pays.length; h.send(h.plan(), 1_000); for (let i = 0; i < 1_000 && sent.length < n; i++) await new Promise((r) => setImmediate(r)); assert.equal(sent.length, n); assert.ok(n <= 25); return { sent: new Set(sent), asked };
  } };
}

test("fifty-one markets, fifty of them earn again after each payout: every one is paid within three rounds", async () => {
  const w = await world(51), [quiet, ...busy] = w.l; quiet.fees = 2n * D; for (const m of busy) m.fees = 9n * D; let paid = 0;
  // (a market earns again when a round has seen that nothing waits there)
  for (let n = 1; n <= 12 && !paid; n++) { const none = busy.filter((m) => !m.fees); await w.round(); if (!quiet.fees) paid = n; for (const m of none) m.fees = 9n * D; }
  assert.ok(paid >= 1 && paid <= 3, `paid in round ${paid || "none of 12"}`);
});
test("sixty markets can not be paid, and each had its place: another one that has fees again is paid in the first round, with a look at no more than fifty", async () => {
  const w = await world(61), [one, ...rest] = w.l; for (const m of rest) { m.fees = 9n * D; m.takes = false; } one.fees = 2n * D; for (let n = 0; n < 5; n++) await w.round();
  for (let n = 0; n < 6; n++) { one.fees = 2n * D; const { asked } = await w.round(); assert.equal(one.fees, 0n, `time ${n}`); assert.ok(asked <= 9, `${asked} requests`); await w.round(); }
});
test("sixty markets of one creator whose further account is not made yet, and the program turns all but one of them down: another creator's market is paid within three rounds, and so is that one within sixty-one", async () => {
  const w = await world(61, 1, [], 60), [other, ...same] = w.l; other.fees = 2n * D; for (const m of same) { m.fees = 9n * D; m.no = true; } const good = same[41]; good.no = false; let a = 0, b = 0;
  for (let n = 1; n <= 80 && !(a && b); n++) { await w.round(); if (!other.fees) a ||= n; if (!good.fees) b ||= n; } console.log(`the other creator's after ${a} rounds, the good one of the sixty after ${b}`); assert.ok(a >= 1 && a <= 3, `${a}`); assert.ok(b >= 1 && b <= 61, `${b}`);
});
for (const down of [[], [0], [1]]) test(`any markets, ${down.length ? `two nodes, number ${down[0]} turns every payout down` : "one node"}: who can be paid has a place within (markets / 25) rounds, rounded up, and the money at the ${down.length ? "second" : "first"} place at the latest`, async () => {
  let x = 7; const dice = () => (x = (x * 48_271) % 2_147_483_647) / 2_147_483_647; let most = 0;
  for (const n of [1, 25, 26, 51, 77, 120]) for (const busy of [0.3, 1]) {
    const w = await world(n, down.length + 1, down), since = new Map<Market, number>(), places = new Map<Market, number>(), turn = Math.ceil(n / 25);
    for (let r = 0; r < 40; r++) {
      for (const m of w.l) { if (!m.fees && dice() < busy) m.fees = D + BigInt(Math.floor(dice() * 1e8)); if (dice() < 0.05) { m.takes = !m.takes; since.delete(m); } }
      const can = w.l.filter((m) => m.fees && m.takes), { sent } = await w.round();
      for (const m of w.l) if (!can.includes(m)) { since.delete(m); if (!m.fees) places.delete(m); } else if (sent.has(m.k)) { since.delete(m); const p = m.fees ? (places.get(m) ?? 0) + 1 : 0; places.set(m, p); assert.ok(p <= down.length, `${n} markets: ${p} places and not paid`); } else { const s = (since.get(m) ?? 0) + 1; since.set(m, s); most = Math.max(most, s); assert.ok(s < turn, `${n} markets: ${s} rounds without a place`); }
    }
  }
  console.log(`the longest without a place: ${most} rounds`);
});
