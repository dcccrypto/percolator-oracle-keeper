/** EndpointRing: which other endpoint takes over, and how long it is waited for. */
import test from "node:test";
import assert from "node:assert/strict";
import { SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { DEVNET_GENESIS, EndpointRing, type PusherConn } from "./endpoints.ts";
import { clockAccount } from "./testkit.ts";

const T = 1_800_000_000, never = () => new Promise<never>(() => {}), soon = (ms = 150) => new Promise((r) => setTimeout(r, ms));
/** three endpoints: what each shows as the chain's time (s after T), or "hangs" / "fails"; `genesis`: which of them never say theirs */
function ring(clocks: (number | "hangs" | "fails")[], genesis: number[] = []) {
  const reads = clocks.map(() => 0), asked = clocks.map(() => 0), urls = clocks.map((_, i) => `u${i}`);
  const make = (u: string): PusherConn => { const i = Number(u.slice(1)); return {
    async getMultipleAccountsInfoAndContext(keys) { assert.ok(keys[0]!.equals(SYSVAR_CLOCK_PUBKEY)); reads[i]!++; const c = clocks[i]!; if (c === "hangs") return never(); if (c === "fails") throw new Error("503"); return { context: { slot: T + c }, value: [clockAccount(T + c)] }; }, // the slot goes with the time, as on a chain
    async getBalance(): Promise<number> { if (clocks[i] === "fails") throw new Error("503"); return 1; }, async getLatestBlockhash() { throw new Error("x"); }, async sendRawTransaction() { throw new Error("x"); }, async getSignatureStatuses() { throw new Error("x"); },
  }; };
  const r = new EndpointRing(urls, DEVNET_GENESIS, async (u: string) => { const i = Number(u.slice(1)); asked[i]!++; return genesis.includes(i) ? never() : DEVNET_GENESIS; }, make, () => {}, async () => {}, 0, 20);
  return { r, reads, asked };
}
/** as the robot asks: with the chain's time in the answer of the one in use, here T, and without waiting */
const behind = async (r: EndpointRing) => { void r.behind(T).catch(() => {}); await soon(); };

test("an endpoint that does not answer does not keep the one after it from being asked, and is not asked again while its question is open", async () => {
  const x = ring([0, "hangs", 60]); await behind(x.r); assert.equal(x.r.index, 2);
  const y = ring([0, "hangs", 0]); for (let k = 0; k < 5; k++) await behind(y.r); assert.deepEqual([y.r.index, y.reads], [0, [0, 1, 5]]);
});
test("the same for the genesis hash: nobody waits for it long, and one question is open at a time", async () => {
  const x = ring([0, 60, 60], [1]); for (let k = 0; k < 3; k++) await behind(x.r); assert.equal(x.r.index, 2); assert.equal(x.asked[1], 1);
});
test("after failed calls the one after the next is asked when the next gives no genesis hash: one question a failed call, as before", async () => {
  for (const genesis of [[1], [] as number[]]) {
    const x = ring(["fails", 0, 0], genesis); for (let k = 0; k < 4; k++) await x.r.getBalance(SYSVAR_CLOCK_PUBKEY).catch(() => {});
    assert.equal(x.r.index, genesis.length ? 2 : 1); assert.ok(x.asked[1]! + x.asked[2]! <= 3, `${x.asked}`);
  }
});
test("another endpoint takes over by the chain's time in its answer: not for 9 s, for 10 s", async () => {
  const x = ring([0, 9]); await behind(x.r); assert.equal(x.r.index, 0); const y = ring([0, 10]); await behind(y.r); assert.equal(y.r.index, 1);
});
