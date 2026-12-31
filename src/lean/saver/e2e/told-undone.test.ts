/** Which markets without a first price the outsider tells of: only those whose creator made the relay, however many others there are, and for so long. */
import assert from "node:assert/strict";
import { SystemProgram } from "@solana/web3.js";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { U, test } from "../../rewrite/e2e/world.js";
import { Lanes } from "../lanes.js";
import { Bench, Outsider } from "../outsider.js";
import { Sim } from "./sim.js";

const T = { skip: missingPush, timeout: 280_000 };
const outsider = (s: Sim): Bench => { const o = new Lanes<Outsider>({ nodes: [s.node()], clock: s.clock, log: () => undefined, make: (nodes) => new Outsider({ nodes, pins: s.pins, log: () => undefined }) }), b = new Bench(() => o.is, () => s.t); void o.run(new AbortController().signal); return b; };
const stage = async (seed: number) => { const s = new Sim(seed), { w } = s; s.slotMs = [400, 400]; const feed = w.pushFeed("NEW", U), p = await s.market("T0", 50_000); s.sit(p, 500, true, 9_000); s.saver([s.node()]); const b = outsider(s); await s.run(200); const told = () => b.verdict().reasons.filter((x) => /no first price/.test(x)); return { s, w, feed, told }; };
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
  const l = w.launchUser(feed); await s.run(600); c.diagnostic(told().join("; ")); assert.equal(told().length, 1); assert.ok(told()[0].startsWith(l.market.toBase58().slice(0, 6)));
});
