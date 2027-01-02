/**
 * WISH_MUTANT_KILLS (10): the poster with one of its guards taken out, each time, against the row that is there for it (poster.test.ts). A row that stays green says nothing about that guard.
 * Each break is a copy of wishes/ beside it, which a process of its own runs (WISH_DIR), and which is gone afterwards.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { test } from "../../rewrite/e2e/world.js";

interface Break { guard: string; row: string; /** file, what stands there, what stands there instead */ edits: [string, string, string][] }
const W = "wishes.ts", BREAKS: Break[] = [
  { guard: "a relay is believed only when its address may move the mark of the market", row: "WISH_PUSH_NO_LAUNCHER", edits: [[W, "is = (y: PublicKey) => deriveRelayPda(feedRelay, y)[0].equals(oracle)", "is = (y: PublicKey) => Boolean(y && oracle)"]] },
  { guard: "a wish is over by the slot of the node that is last, not of the one that is ahead", row: "WISH_WORST", edits: [[W, "least = on.length ? Math.min(...on) : 0", "least = on.length ? Math.max(...on) : 0"]] },
  { guard: "a wish is over only when every node says so", row: "WISH_LYING_NODES (3) one of two nodes is wrong: it shows no seat", edits: [[W, "this.o.nodes.every((_, n) => says(n)", "this.o.nodes.some((_, n) => says(n)"]] },
  { guard: "the next look goes to the next node", row: "WISH_LYING_NODES (3) one of two nodes is wrong: it shows no account", edits: [[W, "w.from = node; w.turn = (node + 1) % this.N;", "w.from = node; w.turn = node;"]] },
  { guard: "while no ear is open the wishes are listed", row: "WISH_WS_DROP_AND_RECONNECT", edits: [[W, "if (!this.open.some(Boolean) && t - this.deaf", "if (!this.open.length && t - this.deaf"]] },
  { guard: "nothing is sent for whoever owes more than he has", row: "WISH_STRANGER_FAIRNESS_1", edits: [["verdict.ts", '.state === "broke"', '.state === ("" as string)']] },
  { guard: "looks leave calls for what is sent", row: "WISH_STRANGER_FAIRNESS_1", edits: [[W, "Math.max(QUEUE, Math.floor(this.posts.room))", "Math.floor(this.posts.room)"], [W, "(this.posts.room >= FEW || t - this.looked >= SCARCE_MS)", "t >= this.looked"], [W, "most = this.posts.room >= FEW ? LOOKS :", "most = this.pass >= 0 ? LOOKS :"], [W, "&& !this.queued.size && !this.enough(t)", ""]] },
  { guard: "whoever had the fewest closes lately goes first", row: "WISH_REPEATERS_1", edits: [[W, "private had(k: string, t: number): number { const l", "private had(k: string, t: number): number { if (t) return 0; const l"]] },
  { guard: "20 calls without an answer, not more", row: "WISH_DROPPED_BLOCK_AND_POSTS", edits: [["posts.mjs", "OWED = 20", "OWED = 2000"], [W, "this.posts.owed.size < 20", "this.posts.owed.size < 2000"]] },
  { guard: "a wish whose worst price is missed is left alone: the program would end it", row: "WISH_WORST", edits: [["verdict.ts", "(long ? px < seat.askWorst : px > seat.askWorst)", "(long ? px < 0n : px > 1n << 64n)"]] },
  { guard: "what the pool hands over is counted over the whole transaction", row: "WISH_POOL_HOLDS", edits: [["verdict.ts", "outside: off > band,", "outside: false,"]] },
  { guard: "the answer of the slower node counts too", row: "WISH_LYING_NODES (3) one of two nodes is wrong: it shows no seat and the good one", edits: [[W, "(n, x) => this.take(n, x, l, true)", "undefined"]] },
  { guard: "a list that failed is asked for again", row: "WISH_BEFORE_THE_START", edits: [[W, "else x.at = this.now + Math.min(", "else x.at = Infinity + Math.min("]] },
  { guard: "whoever could not be filled at the last looks falls back", row: "WISH_HOPELESS", edits: [[W, "? 0 : w.vain + 1;", "? 0 : 0;"]] },
  { guard: "an owner who seems to hold nothing makes us learn the market from the next node", row: "WISH_LYING_NODES (3) one of two nodes is wrong: it shows the market and the portfolio", edits: [[W, "(this.blank.get(cfg) ?? 0) < this.N", "(this.blank.get(cfg) ?? 0) < 0"]] },
  { guard: "a node that shows another portfolio again is not asked a third time", row: "WISH_LYING_NODES (3) one of two nodes is wrong: it shows another portfolio", edits: [[W, "if (w.swap !== node) w.turn = node;", "w.turn = node;"]] },
  { guard: "no slot that a node names ends a wish before 30 s", row: "WISH_LYING_NODES (3) one of two nodes is wrong: its clock is 700 slots ahead and nobody", edits: [[W, "t - w.since >= LEAST_MS", "t >= w.since"]] },
  { guard: "an answer that is older than one at which op 16 would have ended the wish is not taken", row: "WISH_OLD_ANSWER", edits: [[W, 'if (v.why === "go" && w.stop && slot < w.stop.slot', 'if (v.why === "go" && w.stop && slot < 0']] },
  { guard: "whether a close was filled only logs say", row: "WISH_TOLD_RIGHT", edits: [[W, "if (!s.sure || !s.fate || s.said) return;", "if (!s.sure || s.said) return; s.fate ??= s.wishes.map(() => true);"]] },
  { guard: "a close that one node alone calls landed is looked at on the next", row: "WISH_LYING_NODES (3) one of two nodes is wrong: it takes transactions and loses them and says", edits: [[W, "if (s.by.size >= Math.min(2, this.N)) s.sure = true;", "s.sure = true;"], [W, "const news = !s.by.has(node);", "const news = true;"]] },
  { guard: "the least slot that a node names for a close counts for the next one of its market", row: "WISH_POOL_TOLD", edits: [[W, "this.touched.set(cfg, { sig, slot: s.slot, ms: this.now });", "this.touched.set(cfg, { sig, slot, ms: Infinity });"], [W, "s.slot = Math.min(s.slot, slot); s.over = true;", "s.over = true; s.slot = slot;"]] },
  { guard: "a market that no node can show has no right of way and is tried less and less often", row: "WISH_NO_RELAY", edits: [[W, "|| (x?.tries ?? 0) >= this.N ? told : sure", "? told : sure"], [W, "Math.min(16_000, 1_000 * 2 ** (x.tries / this.N - 1))", "1_000"], [W, "this.now - this.listing.ms > SAME_MS", "this.now > -1"]] },
  { guard: "an answer from before he asked does not say that nobody asks", row: "WISH_TOLD_RIGHT", edits: [[W, 'if (v.why === "gone" && slot < Number(w.is.askSlot))', 'if (v.why === "gone" && slot < 0)']] },
  { guard: "nobody is looked at further ahead than can be sent soon", row: "WISH_REPEATERS_2", edits: [[W, "&& !this.enough(t)", ""]] },
  { guard: "one lot of looks waits for calls, and closes that go behind wait for it", row: "WISH_REPEATERS_1", edits: [[W, "&& !this.queued.size", ""], [W, "if (this.had(first.key, t) > best) break;", ""]] },
  { guard: "what the pool has less of than he wants is filled in part", row: "WISH_POOL_PART", edits: [["verdict.ts", "(off > band && ours === 0n)", "(off > band && ours < want)"]] },
  { guard: "a close that landed ends a wish only when the logs show that nothing is left of it", row: "WISH_POOL_PART", edits: [[W, "if (rest || w.slot >= slot)", "if (w.slot >= slot)"]] },
  { guard: "a halted relay holds no close back whose price is no better than the mark", row: "WISH_HALTED", edits: [["verdict.ts", "if (f.price === 0n ||", "if (halt || f.price === 0n ||"]] },
  { guard: "in a halt a wish waits while the price is better for its owner than the mark", row: "WISH_HALTED", edits: [["verdict.ts", "!wishGoes(halt, long, m.markPrice, f.price)", "!wishGoes(false, long, m.markPrice, f.price)"]] },
];
const at = fileURLToPath(new URL("..", import.meta.url));
for (const [i, b] of BREAKS.entries()) test(`WISH_MUTANT_KILLS (10) without "${b.guard}" ${b.row.split(" ")[0]} turns red`, { skip: missingPush, timeout: 600_000 }, async (c) => {
  const dir = `wishes-broken-${i}-${process.pid}`, to = `${at}${dir}`; try {
    cpSync(`${at}wishes`, to, { recursive: true }); for (const [file, a, z] of b.edits) { const s = readFileSync(`${to}/${file}`, "utf8"); assert.equal(s.split(a).length, 2, `the guard stands once in ${file}: ${a}`); writeFileSync(`${to}/${file}`, s.replace(a, () => z)); }
    const env: NodeJS.ProcessEnv = { ...process.env, WISH_DIR: dir, CASE: b.row, SHARD: "0/1", SEED: "0" }; delete env.NODE_TEST_CONTEXT;
    const { out, code } = await new Promise<{ out: string; code: number | null }>((done) => { const p = spawn(process.execPath, ["--import", "tsx/esm", "--test", "--test-reporter=spec", `${at}e2e/poster.test.ts`], { env, cwd: fileURLToPath(new URL("../../../..", import.meta.url)) }); let out = ""; p.stdout.on("data", (x) => { out += x; }); p.stderr.on("data", (x) => { out += x; }); p.on("close", (code) => done({ out, code })); });
    // (red because the row says so, not because the copy does not start)
    const why = /AssertionError[^\n]*:\s*([^\n]*)/.exec(out)?.[0].slice(0, 300); c.diagnostic(why ?? out.slice(-600)); assert.notEqual(code, 0, "the row stays green"); assert.ok(out.includes(`✖ ${b.row}`) && why, out.slice(-1_500));
  } finally { rmSync(to, { recursive: true, force: true }); }
});
