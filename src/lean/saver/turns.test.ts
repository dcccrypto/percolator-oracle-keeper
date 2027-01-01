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
interface Market { k: string; creator: PublicKey; fees: bigint; /** false: the creator has handed on every account that could take fees */ takes: boolean; /** the program turns its payout down */ no?: boolean; /** it was closed after the helper's last look at it */ closed?: boolean; /** the creator has no token account */ bare?: boolean }

/** `n` markets and a helper with `nodes` nodes. Those in `down` turn every payout down; through the others each lands at once */
async function world(n: number, nodes = 1, down: readonly number[] = [], /** so many of the markets have one creator, who has handed on the usual account; a further one is not made yet */ one = 0) {
  let ms = 1_000, slot = 1_000, sent: string[] = [], load: string[] = [], logs: string[] = []; const payer = Keypair.generate(), clock = { now: () => ms, sleep: async () => undefined }, pins = Object.fromEntries(["percolator", "dex", "launcher", "riskController", "oracleAdapter"].map((x) => [x, key()]));
  const h = new Helper({ nodes: new Nodes(Array.from({ length: nodes }, () => ({}) as any), clock as any), pins: { ...pins, launcherCfgs: [cfg] } as any, payer, live: true, perMin: 6_000, dice: () => 0.5, log: (x: string) => logs.push(x) }) as any;
  const l: Market[] = Array.from({ length: n }, () => ({ k: key().toBase58(), creator: key(), fees: 0n, takes: true })), same = l.slice(n - one), made = new Set<string>(), by = new Map(l.map((m) => [m.k, m])), whose = new Map<string, Market>();
  for (const m of same) m.creator = same[0].creator; const gone = one ? usual(same[0].creator) : "";
  for (const m of l) { h.records.set(m.k, { key: key(), cfg, market: new PublicKey(m.k), creator: m.creator, liquidityBps: 0n }); h.places.set(m.k, { cfg: key(), lp: key() }); for (const a of [usual(m.creator), ...(await further(payer.publicKey, m.creator)).map((x) => x.at.toBase58())]) whose.set(a, m); }
  const far = { places: 1_000, /** requests that are left over between two rounds: so many steps of the search for refused accounts go then */ spare: 1_000, /** the launcher's config is left out of the answers */ noCfg: false, /** the so-manyth request of a round is answered by nobody */ dead: 0, /** accounts that the node refuses: a request that holds one throws, with `code` (-32602 or -32603) */ refuse: new Set<string>(), code: -32602, /** the last error of the four seconds, when it is another one */ last: "", /** so many ms go by until a refusal is there */ slow: 0, /** what the request asked for that nobody answered */ died: [] as string[] };
  let asked = 0, waited = 0; h.get = async (keys: PublicKey[], _good: unknown, no?: (e: unknown) => boolean) => { if (++asked === far.dead) { far.died = keys.map((p) => p.toBase58()); throw new Error("no answer"); } if (keys.some((p) => far.refuse.has(p.toBase58()))) { ms += far.slow; const e = Object.assign(new Error(far.code === -32602 ? "Invalid param: not supported" : "Internal error"), { code: far.code }); /* (as Reader.get: what `no` takes for a refusal ends the request, anything else is asked again for four seconds, and then the last error counts) */ if (far.code === -32603 && !no?.(e)) { waited++; if (far.last) throw new Error(far.last); } throw e; } return { slot, unix: 0n, of: new Map(keys.map((p) => { const a = p.toBase58(), m = whose.get(a); return [a, a === cfg.toBase58() ? (far.noCfg ? null : { data: cfgData, owner: pins.launcher }) : a === gone ? account(stranger) : m && same.includes(m) ? (made.has(a) ? account(m.creator) : null) : m && !m.bare ? account(m.takes ? m.creator : stranger) : null]; })) }; };
  const fire = h.fire.bind(h); h.fire = (x: any[][]) => { load = x.flat().map((j) => j.market); return fire(x); }; h.wants = () => h.pays; h.made = () => [];
  h.hand = async (_: unknown, _fee: number, _units: number, tries: number) => { sent.push(...load); if (down.includes(tries % nodes) || load.some((k) => by.get(k)!.no || by.get(k)!.closed)) return { ok: false, refused: true, index: -1, code: 908, why: "no", logs: [] }; for (const k of load) { const m = by.get(k)!; m.fees = 0n; if (same.includes(m)) made.add((await further(payer.publicKey, m.creator))[0].at.toBase58()); } return { ok: true, sig: "s" }; };
  /** one round: the markets that had a place in it, and how many requests it made */
  return { l, far, h, logs, now: () => ms, count: () => asked, /** how many requests of the round were waited for to the end of their time */ waited: () => waited, round: async () => {
    ms += 20_000; h.slot = slot += 80; sent = []; asked = waited = 0; for (const m of l) if (m.closed) h.use({ slot, unix: 0n, of: new Map([[m.k, null]]) }, [m.k]); else h.pools.set(m.k, { slot, pool: { name: m.k, m: { rewardAccrued: m.fees, bufferAuth: owner } } });
    await h.fees(); const n = h.pays.length; const want = h.send(h.plan(), far.places); for (let i = 0; i < 1_000 && sent.length < want; i++) await new Promise((r) => setImmediate(r)); assert.equal(sent.length, want); if (far.places > 25) assert.equal(want, n, "who has a place is sent"); assert.ok(n <= 25); const inRound = asked; for (let i = 0; i < far.spare && await h.search(); i++); return { sent: new Set(sent), /** in the round itself: what others wait for */ asked: inRound, /** between it and the next one */ between: asked - inRound };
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
for (const [closed, others] of [[1, 40], [24, 40], [25, 5], [25, 40], [60, 40]] as const) test(`${closed} markets were paid out and closed after the last look at them, and ${others} others earn: they are paid as if the closed ones were not there`, async () => {
  const w = await world(closed + others), gone = w.l.slice(0, closed), l = w.l.slice(closed); for (const m of gone) m.fees = 2n * D;
  for (const m of w.l) w.h.pools.set(m.k, { slot: 1_000, pool: { name: m.k, m: { rewardAccrued: m.fees, bufferAuth: owner } } }); for (const m of gone) m.closed = true;
  let most = 0, paid = 0; const since = new Map<Market, number>(); for (let n = 1; n <= 40; n++) { l.forEach((m, i) => { if (!m.fees && (n + i) % 4 === 0) m.fees = 9n * D; }); const { sent } = await w.round(); for (const m of l) if (sent.has(m.k) || !m.fees) { if (sent.has(m.k)) paid++; since.set(m, 0); } else { const x = (since.get(m) ?? 0) + 1; since.set(m, x); most = Math.max(most, x); } }
  assert.ok(most <= Math.ceil((closed + others) / 25), `${most} rounds without a place`); assert.ok(paid >= others * 8, `${paid} payouts`);
});
for (const n of [2, 10, 60]) test(`${n} markets of one creator whose further account is not made yet, and the first of two nodes turns every payout down: the second payout makes it`, async () => {
  const w = await world(n + 1, 2, [0], n), [other, ...same] = w.l; other.fees = 2n * D; for (const m of same) m.fees = 9n * D; let first = 0; for (let r = 1; r <= 80 && !first; r++) { await w.round(); if (same.some((m) => !m.fees)) first = r; } assert.equal(first, 2);
});
test("a look at more than the first 25 gets no answer: who was found before is paid", async () => {
  const w = await world(60); w.l.forEach((m, i) => { m.fees = BigInt(100 - i) * D; m.takes = i % 2 === 0; }); w.far.dead = 4; const { sent } = await w.round(); assert.ok(sent.size >= 12, `${sent.size} paid`);
});
test("a node leaves the launcher's config out of every other round: nobody loses his turn by it", async () => {
  const w = await world(60); let most = 0; const since = new Map<Market, number>(); for (let n = 0; n < 40; n++) { w.l.forEach((m, i) => { m.fees ||= BigInt(i + 1) * D; }); w.far.noCfg = n % 2 === 1; const { sent } = await w.round(); if (w.far.noCfg) continue; for (const m of w.l) { const x = sent.has(m.k) ? 0 : (since.get(m) ?? 0) + 1; since.set(m, x); most = Math.max(most, x); } } assert.ok(most < 3, `${most} rounds without a place`);
});
test("a round in which nothing could be sent: the one of a creator's markets that was to make the account keeps its place, and another makes it the next time", async () => {
  const w = await world(30, 1, [], 30), who = () => w.h.pays.map((j: { market: string }) => j.market) as string[]; for (const m of w.l) m.fees = 9n * D; w.far.places = 0; await w.round(); const [one, ...more] = who(); assert.deepEqual(more, []); assert.ok(!w.h.had.has(one)); assert.equal(w.h.had.size, 24);
  w.far.places = 1_000; await w.round(); const [two] = who(); assert.notEqual(two, one); assert.equal(w.l.filter((m) => !m.fees).length, 1); await w.round(); assert.equal(who().length, 25);
});
for (const down of [[], [0], [1]]) test(`any markets, ${down.length ? `two nodes, number ${down[0]} turns every payout down` : "one node"}: who can be paid has a place within (markets / 25) rounds, rounded up, and the money at the ${down.length ? "second" : "first"} place at the latest`, async () => {
  let x = 7; const dice = () => (x = (x * 48_271) % 2_147_483_647) / 2_147_483_647; let most = 0;
  for (const n of [1, 25, 26, 51, 120]) for (const busy of [0.3, 1]) {
    const w = await world(n, down.length + 1, down), since = new Map<Market, number>(), places = new Map<Market, number>(), turn = Math.ceil(n / 25);
    for (let r = 0; r < 24; r++) {
      for (const m of w.l) { if (!m.fees && dice() < busy) m.fees = D + BigInt(Math.floor(dice() * 1e8)); if (dice() < 0.05) { m.takes = !m.takes; since.delete(m); } }
      const can = w.l.filter((m) => m.fees && m.takes), { sent } = await w.round();
      for (const m of w.l) if (!can.includes(m)) { since.delete(m); if (!m.fees) places.delete(m); } else if (sent.has(m.k)) { since.delete(m); const p = m.fees ? (places.get(m) ?? 0) + 1 : 0; places.set(m, p); assert.ok(p <= down.length, `${n} markets: ${p} places and not paid`); } else { const s = (since.get(m) ?? 0) + 1; since.set(m, s); most = Math.max(most, s); assert.ok(s < turn, `${n} markets: ${s} rounds without a place`); }
    }
  }
  console.log(`the longest without a place: ${most} rounds`);
});

/** the two kinds of refusal: an answer that says so, and -32603 */
const REFUSALS = [-32602, -32603] as const;
for (const code of REFUSALS) test(`25 markets wait and the token account of one of them is refused (${code}): the round makes one look and no more, 24 are paid in the next one, and that one is said to wait`, async () => {
  const w = await world(25); for (const m of w.l) m.fees = 9n * D; const bad = w.l[7]; w.far.refuse.add(usual(bad.creator)); w.far.code = code;
  const first = await w.round(); assert.equal(first.asked, 2); const { sent, asked } = await w.round(); assert.equal(asked, 2, "the config, and the look that every round has"); assert.equal(sent.size, 24); assert.ok(!sent.has(bad.k)); assert.ok(w.logs.some((x) => x.includes(bad.k) && x.includes("wait: the node does not show one of its token accounts")), w.logs.join("\n"));
});
for (const code of REFUSALS) test(`60 markets, and the token account of one of them is refused (${code}): every other one is paid within four rounds, and no round asks for more than in a world without it`, async () => {
  const w = await world(60); for (const m of w.l) m.fees = 9n * D; const bad = w.l[30]; w.far.refuse.add(usual(bad.creator)); w.far.code = code;
  const base = await world(60); for (const m of base.l) m.fees = 9n * D; for (let n = 0; n < 4; n++) { const a = await w.round(), b = await base.round(); assert.ok(a.asked <= Math.max(2, b.asked), `${a.asked} requests, ${b.asked} without it`); }
  assert.deepEqual(w.l.filter((m) => m !== bad && m.fees).map((m) => m.k), []); assert.ok(bad.fees > 0n);
});
test("a refused account costs its market at most two requests more in a round: the second round asks at most two more than a world without it", async () => {
  const base = await world(25), w = await world(25); for (const x of [base, w]) for (const m of x.l) m.fees = 9n * D;
  w.far.refuse.add(usual(w.l[7].creator)); await base.round(); await w.round(); for (const x of [base, w]) for (const m of x.l) m.fees ||= 9n * D;
  const a = await base.round(), b = await w.round(); assert.ok(b.asked - a.asked <= 2, `${b.asked} requests, ${a.asked} in a world without the account`);
});
test("an account that the node shows again: its market is paid in the next round", async () => {
  const w = await world(25); for (const m of w.l) m.fees = 9n * D; const bad = w.l[7], a = usual(bad.creator); w.far.refuse.add(a);
  await w.round(); assert.ok(bad.fees > 0n); w.far.refuse.delete(a); const { sent } = await w.round(); assert.ok(sent.has(bad.k)); assert.equal(bad.fees, 0n); assert.equal(w.h.odd.size, 0);
});
test("a market refused alone that gets no answer when it is asked for by itself: the others of the round are still paid", async () => {
  const w = await world(25); for (const m of w.l) m.fees = 9n * D; const bad = w.l[7]; w.far.refuse.add(usual(bad.creator));
  await w.round(); assert.ok(bad.fees > 0n); for (const m of w.l) m.fees ||= 9n * D;
  // (the round's calls: the launcher's config, the look at the others, then the look at the one that was refused alone: no answer)
  w.far.dead = 3; const { sent } = await w.round(); assert.equal(sent.size, 24); assert.ok(!sent.has(bad.k)); assert.ok(bad.fees > 0n);
});
test("a look whose request gets no answer is not split: nobody is paid, and the look asks as it did before (the launcher's config, then the one request)", async () => {
  const w = await world(25); for (const m of w.l) { m.fees = 9n * D; w.h.pools.set(m.k, { slot: 1_000, pool: { name: m.k, m: { rewardAccrued: m.fees, bufferAuth: owner } } }); }
  w.far.dead = 2; await assert.rejects(w.h.fees(), /no answer/); assert.equal(w.count(), 2); assert.equal(w.h.pays.length, 0);
});
test("the further accounts of a creator whose usual one is gone are refused: the others are paid in the first round, and the second asks for it by itself", async () => {
  const base = await world(25), w = await world(25), bad = w.l[7], same = base.l[7]; for (const x of [base, w]) for (const m of x.l) m.fees = 9n * D; bad.takes = same.takes = false;
  for (const x of await further(w.h.o.payer.publicKey, bad.creator)) if (x.at.toBase58() !== usual(bad.creator)) w.far.refuse.add(x.at.toBase58());
  await base.round(); const { sent } = await w.round(); assert.equal(sent.size, 24); assert.ok(!sent.has(bad.k)); for (const x of [base, w]) for (const m of x.l) m.fees ||= 9n * D;
  const a = await base.round(), b = await w.round(); assert.equal(b.sent.size, 24); assert.ok(b.asked - a.asked <= 2, `${b.asked} requests, ${a.asked} in a world where they are shown`);
});
test("the first -32603 ends each request of a split, and those for markets that were refused alone before: one wait of four seconds, then none, and the search asks for each by itself", async () => {
  const w = await world(25); for (const m of w.l) m.fees = 9n * D; w.far.code = -32603; for (const m of w.l.slice(0, 2)) w.far.refuse.add(usual(m.creator));
  await w.round(); assert.equal(w.waited(), 1); for (const m of w.l) m.fees ||= 9n * D; const { sent, asked } = await w.round();
  assert.equal(sent.size, 23); assert.equal(asked, 2); assert.equal(w.waited(), 0); for (const m of w.l) m.fees ||= 9n * D; const next = await w.round(); assert.equal(next.sent.size, 23); assert.equal(next.asked, 2); assert.equal(next.between, 2); assert.equal(w.waited(), 0); // the config and the look at the others; then the two by themselves
});
test("-32603 for four seconds, and the last word is another one: it is split all the same", async () => {
  const w = await world(25); for (const m of w.l) m.fees = 9n * D; w.far.code = -32603; w.far.last = "429 Too Many Requests"; w.far.refuse.add(usual(w.l[7].creator)); await w.round(); assert.equal((await w.round()).sent.size, 24);
});
for (const code of REFUSALS) for (const n of [25, 200]) test(`${n} markets wait and the protocol's token account is refused (${code}): three requests in a round, nothing is split, nobody loses his turn, and all goes on when it is shown again`, async () => {
  const w = await world(n); for (const m of w.l) m.fees = 9n * D; w.far.code = code; w.far.refuse.add(usual(owner));
  for (let r = 0; r < 3; r++) { const { sent, asked, between } = await w.round(); assert.equal(sent.size, 0); assert.equal(asked + between, 3); assert.ok(w.waited() <= 1); } assert.equal(w.h.had.size, 0); assert.equal(w.h.odd.size, 0); assert.ok(w.logs.some((x) => x.includes("protocol's token account")));
  w.far.refuse.clear(); assert.equal((await w.round()).sent.size, 25);
});
for (const code of REFUSALS) test(`200 markets, every tenth is refused (${code}): no round makes more than 18 requests, and all the others are paid within twenty rounds, the refused ones once they are shown`, async () => {
  const w = await world(200), bad = w.l.filter((_, i) => i % 10 === 3); for (const m of w.l) m.fees = 9n * D; w.far.code = code; for (const m of bad) w.far.refuse.add(usual(m.creator)); let most = 0, n = 0;
  for (; n < 20 && w.l.some((m) => m.fees && !bad.includes(m)); n++) most = Math.max(most, (await w.round()).asked); assert.ok(w.l.every((m) => !m.fees || bad.includes(m)), `${w.l.filter((m) => m.fees).length} not paid after ${n} rounds`); assert.ok(most <= 18, `${most} requests`);
  w.far.refuse.clear(); for (let r = 0; r < 4; r++) await w.round(); assert.ok(w.l.every((m) => !m.fees)); assert.equal(w.h.odd.size, 0); console.log(`paid after ${n} rounds, ${most} requests at the most`);
});
for (const code of REFUSALS) test(`ten markets of one creator whose usual account is gone, and one of the further ones is refused (${code}): they wait, and the others are paid as if it were shown, with nothing split`, async () => {
  const w = await world(25, 1, [], 10), same = w.l.slice(15), [one] = await further(w.h.o.payer.publicKey, same[0].creator); for (const m of w.l) m.fees = (same.includes(m) ? 9n : 2n) * D; w.far.code = code; w.far.refuse.add(one.at.toBase58());
  for (let n = 0; n < 3; n++) { const { sent, asked } = await w.round(); assert.equal(sent.size, 15); assert.equal(asked, 3); assert.ok(same.every((m) => m.fees)); for (const m of w.l) m.fees ||= 2n * D; } assert.equal(w.h.odd.size, 0);
});
test("at 60 requests a minute a round has eight looks: 200 markets, every tenth refused, and all the others are paid all the same", async () => {
  const w = await world(200), bad = w.l.filter((_, i) => i % 10 === 3); w.h.o.perMin = 60; for (const m of w.l) m.fees = 9n * D; for (const m of bad) w.far.refuse.add(usual(m.creator)); let most = 0, n = 0;
  for (; n < 60 && w.l.some((m) => m.fees && !bad.includes(m)); n++) most = Math.max(most, (await w.round()).asked); assert.ok(w.l.every((m) => !m.fees || bad.includes(m)), `${w.l.filter((m) => m.fees).length} not paid after ${n} rounds`); assert.ok(most <= 10, `${most} requests`); console.log(`paid after ${n} rounds, ${most} requests at the most`);
});
test("a node that takes three and a half seconds for each refusal: with three steps of the search after each round the others are paid within twelve rounds", async () => {
  const w = await world(25), bad = [w.l[3], w.l[20]]; for (const m of w.l) m.fees = 9n * D; for (const m of bad) w.far.refuse.add(usual(m.creator)); w.far.slow = 3_500; w.far.spare = 3; let n = 0;
  for (; n < 12 && w.l.some((m) => m.fees && !bad.includes(m)); n++) { const from = w.now(); await w.round(); assert.ok(w.now() - from <= 20_000 + 24_000, `${w.now() - from} ms`); } assert.ok(w.l.every((m) => !m.fees || bad.includes(m)), `after ${n} rounds`);
});
test("a market that is refused alone goes behind the others, and one whose fees no longer wait is not remembered", async () => {
  const w = await world(60), bad = w.l[0]; w.l.forEach((m, i) => { m.fees = BigInt(100 - i) * D; }); w.far.refuse.add(usual(bad.creator)); await w.round(); assert.ok(w.h.had.has(bad.k)); assert.ok(w.h.unpaid.has(bad.k)); assert.ok(w.h.odd.has(bad.k));
  bad.fees = 0n; await w.round(); assert.ok(!w.h.odd.has(bad.k));
});
test("a remembered market that gets no answer is not asked first again: the other one gets its look in the next round", async () => {
  const w = await world(3), [a, b, c] = w.l; for (const m of [a, b]) { m.fees = 9n * D; w.far.refuse.add(usual(m.creator)); } c.fees = 2n * D; for (let r = 0; r < 2; r++) await w.round(); assert.equal(w.h.odd.size, 2); assert.equal(c.fees, 0n); w.far.refuse.clear(); c.fees = 2n * D;
  w.far.dead = 3; await w.round(); assert.ok(a.fees && b.fees); const [silent, other] = w.far.died.includes(usual(a.creator)) ? [a, b] : [b, a]; c.fees = 2n * D; w.far.dead = 0; await w.round(); assert.equal(other.fees, 0n); assert.ok(silent.fees); await w.round(); assert.equal(silent.fees, 0n);
});

for (const before of [false, true]) test(`60 markets wait and 25 new ones with more fees come in every round${before ? ", and the 60 were paid once before" : ""}: each of the 60 is paid within three rounds`, async () => {
  const w = await world(135), old = w.l.slice(0, 60), more = w.l.slice(60);
  if (before) { for (const m of old) m.fees = 2n * D; for (let r = 0; r < 3; r++) await w.round(); assert.ok(old.every((m) => !m.fees)); }
  for (const m of old) m.fees = 2n * D;
  for (let r = 0; r < 3; r++) { if (r) for (const m of more.slice((r - 1) * 25, r * 25)) m.fees = 9n * D; await w.round(); }
  assert.deepEqual(old.filter((m) => m.fees).map((m) => m.k), []);
});
test("three places in a round and thirty large payouts that come again each time: a small one has its turn within eleven rounds", async () => {
  const w = await world(31), [small, ...big] = w.l; small.fees = 2n * D; w.far.places = 3; let n = 0;
  for (; n < 15 && small.fees; n++) { for (const m of big) m.fees ||= 9n * D; await w.round(); }
  assert.ok(!small.fees && n <= 11, `${small.fees ? "not paid" : "paid"} after ${n} rounds`);
});
test("fewer places than there is to send: what else is due takes half of them, and the payouts that go are the first in their line", async () => {
  const w = await world(40), pays = w.l.slice(0, 30), quiet = w.l.slice(30); for (const m of pays) m.fees = 9n * D; w.far.places = 6;
  w.h.wants = () => [...w.h.pays, ...quiet.map((m) => ({ id: `claim:${m.k}`, kind: "claim", market: m.k, who: [], worth: 1n, ixs: () => [], text: m.k, sure: false }))];
  const { sent } = await w.round();
  assert.equal(quiet.filter((m) => sent.has(m.k)).length, 3, "what is not a payout");
  assert.deepEqual(pays.filter((m) => sent.has(m.k)).map((m) => m.k), pays.slice(0, 3).map((m) => m.k));
});
test("fewer places: owners' closes go before any payout, other work keeps the place that the draw gave it, and the payouts share what is left with the rest of that work", async () => {
  const w = await world(40), job = (kind: string, i: number) => ({ id: `${kind}:${i}`, kind, market: w.l[i]!.k, who: [], worth: 1n, ixs: () => [], text: kind, sure: false }), line = w.l.slice(0, 20).map((_, i) => job("pay", i)); w.h.pays = line;
  let r = 7; const next = (n: number) => (r = (r * 48_271) % 2_147_483_647) % n;
  for (let round = 0; round < 500; round++) {
    const paying = line.slice(0, next(21)), closes = Array.from({ length: next(12) }, (_, i) => job("wish", 20 + i)), others = Array.from({ length: next(6) }, (_, i) => job("claim", 32 + i)), all = [...paying, ...closes, ...others];
    for (let i = all.length - 1; i > 0; i--) { const j = next(i + 1); [all[i], all[j]] = [all[j]!, all[i]!]; }
    const places = next(12), got = (w.h.pick(all.map((j) => [[j]]), places) as ReturnType<typeof job>[][][]).map((l) => l[0]![0]!), first = all.slice(0, places), at = `round ${round}, ${places} places`;
    if (all.length <= places) { assert.equal(got.length, all.length, at); continue; }
    const of = (l: typeof all, kind: string) => l.filter((j) => j.kind === kind), drawn = of(first, "claim").length, closing = Math.min(closes.length, places - drawn), spare = places - drawn - closing, given = Math.min(others.length - drawn, Math.max(Math.floor(spare / 2), spare - paying.length));
    assert.equal(of(got, "wish").length, closing, `${at}: closes first`); assert.equal(of(got, "claim").length, drawn + given, `${at}: other work`); for (const j of of(first, "claim")) assert.ok(got.includes(j), `${at}: ${j.id} had a place by the draw`);
    assert.deepEqual(of(got, "pay"), line.slice(0, spare - given), at); assert.equal(got.length, places, at);
  }
});
test("a node that leaves the launcher's config out: each market that waits for it is said to, and takes no place", async () => {
  const w = await world(3); for (const m of w.l) m.fees = 9n * D; w.far.noCfg = true; const { sent } = await w.round(); assert.equal(sent.size, 0); assert.equal(w.h.had.size, 0);
  for (const m of w.l) assert.ok(w.logs.some((x) => x.includes(m.k) && x.includes("launcher's config")), w.logs.join("\n"));
});
test("a creator without a token account and under five dollars of fees: it is said, and paid from five dollars on", async () => {
  const w = await world(2), [a] = w.l; a.bare = true; a.fees = 4n * D; const { sent } = await w.round(); assert.ok(!sent.has(a.k));
  assert.ok(w.logs.some((x) => x.includes(a.k) && x.includes("from $5 on")), w.logs.join("\n"));
  a.fees = 5n * D; assert.ok((await w.round()).sent.has(a.k));
});
for (const [perMin, slow, how] of [[30, 0, "a round has four looks"], [6_000, 4_000, "each refusal takes four seconds"]] as const) test(`25 markets, the token account of the first one is refused, and ${how}: the other 24 are paid within five rounds`, async () => {
  const w = await world(25); w.h.o.perMin = perMin; w.far.slow = slow; for (const m of w.l) m.fees = 9n * D; const bad = w.l[0]!; w.far.refuse.add(usual(bad.creator));
  for (let n = 0; n < 5; n++) await w.round();
  assert.deepEqual(w.l.filter((m) => m !== bad && m.fees).map((m) => m.k), []); assert.ok(bad.fees > 0n);
});
for (const code of REFUSALS) test(`at 10, 30 and 60 requests a minute, wherever the refused ones stand among 60 markets, every other one is paid (${code})`, async () => {
  for (const perMin of [10, 30, 60]) for (const at of [[0], [24], [3, 40], [0, 1, 2]]) {
    const w = await world(60); w.h.o.perMin = perMin; w.far.code = code; for (const m of w.l) m.fees = 9n * D; const bad = at.map((i) => w.l[i]!); for (const m of bad) w.far.refuse.add(usual(m.creator));
    for (let n = 0; n < 30 && w.l.some((m) => m.fees && !bad.includes(m)); n++) await w.round();
    assert.equal(w.l.filter((m) => m.fees && !bad.includes(m)).length, 0, `${perMin} a minute, refused ${at}`);
  }
});
test("at 10 requests a minute a round has one look all the same, and it is the search's in every other one when nothing is left over", async () => {
  const w = await world(25); w.h.o.perMin = 10; for (const m of w.l) m.fees = 9n * D; w.far.refuse.add(usual(w.l[0]!.creator));
  w.far.spare = 0; for (let n = 0; n < 24 && w.l.some((m) => m.fees && m !== w.l[0]); n++) assert.ok((await w.round()).asked <= 2); assert.deepEqual(w.l.filter((m) => m !== w.l[0] && m.fees).map((m) => m.k), []);
});
test("a piece of a refused look that gets no answer is kept, behind the other pieces", async () => {
  const w = await world(25); w.h.o.perMin = 30; for (const m of w.l) m.fees = 9n * D; w.far.refuse.add(usual(w.l[0]!.creator)); w.far.spare = 2; await w.round();
  const kept = () => (w.h.parts as string[][]).map((g) => g.join()), had = kept(); assert.ok(had.length >= 2, `${had.length} pieces`);
  w.far.dead = w.count() + 1; assert.equal(await w.h.search(), true); assert.deepEqual(kept(), [...had.slice(1), had[0]]);
});
test("further accounts that are refused with -32603 in a split are not waited for", async () => {
  const w = await world(25); for (const m of w.l) m.fees = 9n * D; w.far.code = -32603; w.far.refuse.add(usual(w.l[0]!.creator)); const spoilt = w.l[20]!; spoilt.takes = false;
  for (const x of await further(w.h.o.payer.publicKey, spoilt.creator)) if (x.at.toBase58() !== usual(spoilt.creator)) w.far.refuse.add(x.at.toBase58());
  await w.round(); assert.equal(w.waited(), 1); const { sent } = await w.round(); assert.equal(sent.size, 23); assert.equal(w.waited(), 0);
});
test("a market that never had a place, and 25 that were paid long ago come back with more fees in every round: it has its place within two rounds", async () => {
  const w = await world(101), [quiet, ...old] = w.l; for (const m of old) m.fees = 2n * D; for (let r = 0; r < 4; r++) await w.round(); assert.ok(old.every((m) => !m.fees)); await w.round();
  quiet.fees = 2n * D;
  for (let r = 0; r < 2; r++) { for (const m of old.slice(r * 25, (r + 1) * 25)) m.fees = 9n * D; await w.round(); }
  assert.equal(quiet.fees, 0n);
});
test("two creators whose usual account is gone, and a further one of the first is refused: the second is paid all the same, from the search", async () => {
  const w = await world(25), [one, two] = [w.l[3]!, w.l[9]!]; for (const m of w.l) m.fees = 9n * D; one.takes = two.takes = false; for (const x of await further(w.h.o.payer.publicKey, one.creator)) w.far.refuse.add(x.at.toBase58());
  const a = await w.round(); assert.equal(a.sent.size, 23); assert.equal(a.asked, 3); await w.round(); assert.ok(w.h.had.has(two.k) && w.h.had.has(one.k)); const said = (m: Market) => w.logs.filter((x) => x.includes(m.k)).join(); assert.match(said(one), /further token accounts could not be read/); assert.doesNotMatch(said(two), /could not be read/); assert.match(said(two), /can not take them/);
});
test("what the search found goes by the fees and the records of the next round: a market launched anew, and one without fees, are not paid by it", async () => {
  const w = await world(25), [anew, none] = [w.l[1]!, w.l[2]!]; for (const m of w.l) m.fees = 9n * D; w.far.refuse.add(usual(w.l[7]!.creator)); await w.round(); w.h.records.set(anew.k, { ...w.h.records.get(anew.k), key: key(), creator: key() }); none.fees = 0n;
  const { sent, asked } = await w.round(); assert.equal(sent.size, 23); assert.ok(!sent.has(none.k)); assert.equal(asked, 2, "the config, and a look for the one launched anew");
});
