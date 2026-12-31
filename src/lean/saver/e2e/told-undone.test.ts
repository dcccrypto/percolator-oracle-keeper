/** Which markets without a first price the outsider tells of: only those whose creator made the relay, however many others there are, and for so long. */
import assert from "node:assert/strict";
import { Keypair, SystemProgram, type PublicKey } from "@solana/web3.js";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { U, test } from "../../rewrite/e2e/world.js";
import { MktOff } from "../../rewrite/vendor/core2/constants.js";
import { Lanes } from "../lanes.js";
import { Bench, Outsider } from "../outsider.js";
import { Sim, type Habit } from "./sim.js";

const T = { skip: missingPush, timeout: 280_000 };
const outsider = (s: Sim, h: Habit = {}, keys: PublicKey[] = []): Bench => { const o = new Lanes<Outsider>({ nodes: [Object.assign(s.node(h), { getBalance: async () => 500_000_000 })], /* (the simulator has no balances: every key has half a SOL) */ clock: s.clock, log: () => undefined, make: (nodes) => new Outsider({ nodes, pins: s.pins, log: () => undefined, keys, warnLamports: 1e9, critLamports: 1 }) }), b = new Bench(() => o.is, () => s.t); void o.run(new AbortController().signal); return b; };
const stage = async (seed: number, h: Habit = {}, keys: PublicKey[] = []) => { const s = new Sim(seed), { w } = s; s.slotMs = [400, 400]; const feed = w.pushFeed("NEW", U), p = await s.market("T0", 50_000); s.sit(p, 500, true, 9_000); s.saver([s.node()]); const b = outsider(s, h, keys); await s.run(200); const told = () => b.verdict().reasons.filter((x) => /no first price/.test(x)); return { s, w, feed, told, b }; };
/** his relay is not there: as if he had not sent his second transaction */
const undo = (w: Sim["w"], l: ReturnType<Sim["w"]["launchUser"]>) => { const relay = w.get(l.relay)!; w.set(l.relay, Buffer.alloc(0), SystemProgram.programId, 0); return () => w.set(l.relay, relay.data, relay.owner, relay.lamports); };

test("TOLD_UNDONE nothing of a launch whose creator is not done; of a finished one until 9,000 slots after the launch", T, async (c) => {
  const { s, w, feed, told } = await stage(24), l = w.launchUser(feed), at = w.slot, finish = undo(w, l); let said = 0; s.each.push(() => { if (told().length) said ||= w.slot - at; });
  await s.run(700); assert.equal(said, 0);
  finish(); await s.run(200); c.diagnostic(`told ${said} slots after the launch`); assert.ok(said > 700 && said < 800, `${said}`);
  await s.run(8_900 - (w.slot - at)); assert.equal(told().length, 1, "still told before 9,000"); await s.run(200); assert.equal(told().length, 0);
});

test("TOLD_MANY 100 launches that nobody finished do not keep the outsider from the one that was", T, async (c) => {
  const { s, w, feed, told } = await stage(25); for (let i = 0; i < 100; i++) undo(w, w.launchUser(feed)); await s.run(400); assert.equal(told().length, 0);
  const l = w.launchUser(feed); await s.run(600); c.diagnostic(told().join("; ")); assert.equal(told().length, 1); assert.match(told()[0], /^1 market/); assert.ok(told()[0].includes(l.market.toBase58().slice(0, 6)));
});

test("TOLD_LINE 13 finished markets without a price are one line, and it does not push out that a key runs low", T, async (c) => {
  const key = Keypair.fromSeed(new Uint8Array(32).fill(7)).publicKey, { s, w, feed, told, b } = await stage(26, {}, [key]);
  for (let i = 0; i < 13; i++) w.launchUser(feed); await s.run(600); c.diagnostic(b.verdict().reasons.join("; ")); assert.equal(told().length, 1); assert.match(told()[0], /^13 market/); assert.ok(b.verdict().reasons.some((x) => /SOL left/.test(x)));
});

/** a market's loss buffer as the chain holds it: the field of the market account, written in place (outsider.ts reads it from there) */
const setBuffer = (w: Sim["w"], k: PublicKey, amount: bigint) => { const a = w.get(k)!, d = Buffer.from(a.data); d.writeBigUInt64LE(amount, MktOff.buffer); w.set(k, d, a.owner, a.lamports); };

test("TOLD_FELL 13 loss buffers fall within an hour and a key is below its warning: the answer says both", T, async (c) => {
  const key = Keypair.fromSeed(new Uint8Array(32).fill(7)).publicKey, { s, w, feed, b } = await stage(29, {}, [key]);
  const ms: PublicKey[] = []; for (let i = 0; i < 13; i++) ms.push(w.launchUser(feed).market);
  for (const k of ms) setBuffer(w, k, 1_000n * U); // (before the outsider reads them: the first sample is $1000 each)
  s.each.push(() => { b.verdict(); }); await s.run(300); // a sample at least a minute apart: the top of each is $1000
  for (const [i, k] of ms.entries()) setBuffer(w, k, (1_000n - BigInt(21 + i)) * U); await s.run(200);
  const r = b.verdict().reasons; c.diagnostic(r.join("; "));
  assert.equal(r.filter((x) => /^the loss buffer of \S+ fell from \$1000\.00 to \$9\d\d\.00 within an hour$/.test(x)).length, 3, r.join("; ")); assert.ok(r.includes("10 more loss buffer(s) fell within an hour, none by more dollars than these"), r.join("; "));
  assert.ok(r.some((x) => /^the key \S+ has 0\.500 SOL left$/.test(x)), r.join("; "));
});

test("TOLD_ASK a node that fails the question for the relays is asked again after 20 s, not in every round", T, async (c) => {
  let relay = ""; const times: number[] = []; let now = () => 0; const fails: Habit = { also: (m, a) => { if (m !== "getMultipleAccounts" || !a[0].some((k: PublicKey) => k.toBase58() === relay)) return undefined; times.push(now()); throw new Error("503 Service Unavailable"); } };
  const { s, w, feed } = await stage(27, fails); now = () => s.t; relay = w.launchUser(feed).relay.toBase58(); await s.run(800);
  const began = times.filter((t, i) => !i || t - times[i - 1] > 3_000); const gaps = began.slice(1).map((t, i) => Math.round((t - began[i]) / 1_000)); c.diagnostic(`asked ${times.length} times; seconds between the attempts: ${gaps.join(", ")}`); assert.ok(gaps.length >= 3 && gaps.every((g) => g >= 20), `${gaps}`);
});

test("TOLD_ORDER of five finished markets without a price the line names the newest three, and it comes after the other warnings", T, async (c) => {
  const key = Keypair.fromSeed(new Uint8Array(32).fill(7)).publicKey, { s, w, feed, b } = await stage(28, {}, [key]);
  const all: string[] = []; for (let i = 0; i < 5; i++) { all.push(w.launchUser(feed).market.toBase58().slice(0, 6)); await s.run(20); }
  await s.run(600); const r = b.verdict().reasons; c.diagnostic(`${all.join(" ")} | ${r.join("; ")}`);
  assert.ok(r.length > 1); assert.match(r.at(-1)!, new RegExp(`^5 market.*, ${all[4]}, ${all[3]}, ${all[2]}:`));
});
