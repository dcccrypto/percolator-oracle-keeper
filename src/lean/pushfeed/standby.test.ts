/** PFP_STANDBY: a seat that is started before the admin's change puts its key into the set (a second home of the price pushers, proven before it counts). */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, VersionedTransaction, type AccountInfo } from "@solana/web3.js";
import { parseConfig } from "./config.ts";
import type { PusherConn } from "./endpoints.ts";
import { loadPolicy } from "./policy.ts";
import { PushFeedPusher, type Hub } from "./pusher.ts";
import type { HubResult } from "./sources/index.ts";
import { feedAccount, setAccount, PROG, SET } from "./testkit.ts";

const T0 = 1_800_000_000_000;
function rig(o: { standby?: boolean; live?: boolean } = {}) {
  const kp = Keypair.generate(), mac = [Keypair.generate().publicKey, Keypair.generate().publicKey, Keypair.generate().publicKey];
  const lp = loadPolicy({
    market: "M", feed: Keypair.generate().publicKey.toBase58(), class: "major", unitExp: -6, maxSpreadBps: 100, minSources: 2, moveBps: 10, heartbeatSec: 8,
    sources: [{ kind: "fixed", price: 100, maxAgeSec: 10 }, { kind: "fixed", price: 100.2, maxAgeSec: 10 }],
  });
  const accounts = new Map<string, AccountInfo<Buffer>>([[lp.policy.feed, feedAccount({ policyHash: lp.hash })]]);
  const keys = (ks: PublicKey[]) => accounts.set(SET.toBase58(), setAccount({ keys: ks.map((key) => ({ key })) }));
  keys(mac);
  const sent: Buffer[] = [], logs: string[] = [], now = { ms: T0 }; let slot = 1000, blockhashes = 0;
  const conn: PusherConn = {
    async getMultipleAccountsInfoAndContext(ks) { return { context: { slot: ++slot }, value: ks.map((k) => accounts.get(k.toBase58()) ?? null) }; },
    async getBalance() { return 1_000_000_000; },
    async getLatestBlockhash() { blockhashes++; return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 99 }; },
    async sendRawTransaction(raw) { sent.push(Buffer.from(raw)); return `sig${sent.length}`.padEnd(88, "x"); },
    async getSignatureStatuses(s) { return { value: s.map(() => null) }; },
  };
  const hub: Hub = { async fetch(ps): Promise<HubResult> {
    const time = Math.floor(now.ms / 1000) - 1;
    return { obs: new Map(ps.map((p) => [p.market, [100, 100.2].map((price, i) => ({ kind: "fixed" as const, id: `f${i}`, maxAgeSec: 10, price, time }))])), kinds: new Map() };
  } };
  const pusher = new PushFeedPusher({ conn, programId: PROG, set: SET, payer: kp, policies: [lp], hub, live: o.live ?? true, log: (l) => logs.push(l), now: () => now.ms, ...(o.standby ? { standby: true } : {}) });
  return { pusher, kp, mac, keys, sent, logs, now, blockhashes: () => blockhashes };
}

test("standby: a key that the set does not name starts, computes the price, and signs nothing", async () => {
  const r = rig({ standby: true });
  await r.pusher.init();
  assert.match(r.logs[0]!, /^PFP START .*keyIdx=standby/);
  const res = await r.pusher.tick();
  assert.equal(res.sent, 0); assert.equal(r.sent.length, 0); assert.equal(r.blockhashes(), 0);
  assert.deepEqual(res.skipped, {});
  assert.equal(r.pusher.health.keyIdx, null);
  assert.equal(r.pusher.health.markets["M"]!.lastValue!.price, "100100000", "the proof that this home reads the price");
  assert.ok(r.logs.some((l) => l.startsWith("PFP STANDBY ")) && r.logs.some((l) => l.startsWith("PFP DRYRUN ")));
  assert.ok(!r.logs.some((l) => l.includes("key_not_live")), "waiting to be let in is not an alarm");
});

test("standby: from the first tick that finds the key in the set it posts, with that index, and stops signing when the key is removed", async () => {
  const r = rig({ standby: true });
  await r.pusher.init(); await r.pusher.tick();
  r.keys([r.mac[0]!, r.mac[1]!, r.kp.publicKey]); r.now.ms += 10_000;
  const res = await r.pusher.tick();
  assert.equal(res.sent, 1);
  assert.equal(Buffer.from(VersionedTransaction.deserialize(r.sent[0]!).message.compiledInstructions[0]!.data)[1], 2, "the index the admin's change gave it");
  assert.equal(r.pusher.health.keyIdx, 2);
  assert.ok(r.logs.some((l) => l.startsWith("PFP SEATED ") && l.includes("keyIdx=2")));
  r.keys(r.mac); r.now.ms += 10_000;
  assert.equal((await r.pusher.tick()).sent, 0); assert.equal(r.sent.length, 1);
  assert.equal(r.pusher.health.keyIdx, null);
  r.keys([r.mac[0]!, r.mac[1]!, r.kp.publicKey]); r.now.ms += 10_000;
  assert.equal((await r.pusher.tick()).sent, 1, "back in the set: the post that was in flight is not waited for");
});

test("without standby a key outside the set is refused at start, as before", async () => {
  await assert.rejects(rig().pusher.init(), /not a live key in the set/);
});

test("PFP_STANDBY=1 is the only thing that turns it on", () => {
  const env = { PFP_RPC_URL: "http://127.0.0.1:1", PFP_KEYPAIR: "k", PFP_PROGRAM_ID: "p", PFP_SET: "s", PFP_POLICY_DIR: "d" };
  assert.equal(parseConfig(env, []).standby, undefined);
  assert.equal(parseConfig({ ...env, PFP_STANDBY: "0" }, []).standby, undefined);
  assert.equal(parseConfig({ ...env, PFP_STANDBY: "1" }, ["--live"]).standby, true);
});
