// Pins known limits 4 and 11 (council pushfeed-addon-r4): the policy directory is read once, at start-up.
// A file edited or removed under a running pusher changes nothing until restart; a changed on-chain hash stops the market at the next tick.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs"; import * as os from "node:os"; import * as path from "node:path";
import { Keypair, type PublicKey } from "@solana/web3.js";
import { loadPolicyDir } from "./policy.ts"; import { PushFeedPusher } from "./pusher.ts";
import { PROG, SET, feedAccount, setAccount } from "./testkit.ts";

test("policy dir is read at start-up only: edit or removal under a running pusher does not stop it; a restart with no file refuses; a changed on-chain hash stops the market", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "pfp-pol-")); const feed = Keypair.generate().publicKey.toBase58();
  const pol = { market: "M0", feed, class: "major", unitExp: -6, maxSpreadBps: 100, minSources: 2, moveBps: 0, heartbeatSec: 1, sources: [{ kind: "fixed", price: 100, maxAgeSec: 10 }, { kind: "fixed", price: 100.2, maxAgeSec: 10 }] };
  fs.writeFileSync(path.join(d, "m0.json"), JSON.stringify(pol));
  const policies = loadPolicyDir(d), kp = Keypair.generate(); let ms = 1_800_000_000_000, sent = 0, slot = 1000;
  const acc = new Map([[SET.toBase58(), setAccount({ keys: [{ key: kp.publicKey }] })], [feed, feedAccount({ policyHash: policies[0]!.hash })]]);
  const conn = { async getMultipleAccountsInfoAndContext(ks: PublicKey[]) { return { context: { slot: slot += 5 }, value: ks.map((k) => acc.get(k.toBase58()) ?? null) }; }, async getBalance() { return 2e9; },
    async getLatestBlockhash() { return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 9 }; }, async sendRawTransaction() { sent++; return "s".repeat(80) + sent; }, async getSignatureStatuses(s: string[]) { return { value: s.map(() => null) }; } };
  const hub = { async fetch(ps: any[]) { return { obs: new Map(ps.map((p) => [p.market, [100, 100.2].map((price, i) => ({ kind: "fixed", id: `f${i}`, maxAgeSec: 10, price, time: Math.floor(ms / 1000) - 1 }))])), kinds: new Map() }; } };
  const p = new PushFeedPusher({ conn: conn as any, programId: PROG, set: SET, payer: kp, policies, live: true, log: () => {}, now: () => ms, sleep: async (m: number) => { ms += m; }, hub: hub as any });
  await p.init();
  assert.ok((await p.tick()).sent > 0, "posts at start");
  ms += 60_000; fs.writeFileSync(path.join(d, "m0.json"), JSON.stringify({ ...pol, maxSpreadBps: 50 }));
  assert.ok((await p.tick()).sent > 0, "an edited file does not stop a running pusher");
  ms += 60_000; fs.rmSync(path.join(d, "m0.json"));
  assert.ok((await p.tick()).sent > 0, "a removed file does not stop a running pusher");
  assert.throws(() => loadPolicyDir(d), /no policy files/, "a restart with no file refuses");
  ms += 60_000; acc.set(feed, feedAccount({ policyHash: Buffer.alloc(32, 5) }));
  const r = await p.tick();
  assert.equal(r.sent, 0); assert.equal(r.skipped.M0, "allowlist", "a changed on-chain hash stops the market at the next tick");
  fs.rmSync(d, { recursive: true, force: true });
});
