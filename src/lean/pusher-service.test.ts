import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, type Connection } from "@solana/web3.js";
import { derivePythPriceFeedAccount } from "./vendor/percolator-cli/lean/pyth.js";
import { PusherService } from "./pusher-service.ts";

const BTC = "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";
const feeds = [{ name: "BTC", feedId: BTC, pda: derivePythPriceFeedAccount(0, BTC).toBase58() }];
const hermes = (async (ids: string[]) => ({ binary: Buffer.alloc(0), fetchedMs: 0, update: { vaa: Buffer.alloc(100, 1), guardianSetIndex: 0, numSignatures: 1,
  updates: ids.map((id) => ({ feedId: Buffer.from(id, "hex"), message: Buffer.alloc(85), proof: [], price: 1n, conf: 1n, expo: 0, publishTime: 1_000n, prevPublishTime: 0n, priceE6: 1n, confE6: 1n })) } })) as never;

/** a connection whose reads work and whose signing / sending path records every touch */
function conn(opts: { readsFail?: boolean }, touched: string[]): Connection {
  const t = (n: string) => () => { touched.push(n); throw new Error(`touched ${n}`); };
  return {
    getMultipleAccountsInfo: async (k: unknown[]) => { if (opts.readsFail) throw new Error("rpc down"); return k.map(() => null); },
    getAccountInfo: async () => null, getMinimumBalanceForRentExemption: async () => 1_000_000,
    getLatestBlockhash: opts.readsFail ? t("getLatestBlockhash") : async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 }),
    sendRawTransaction: t("sendRawTransaction"), getSignatureStatuses: t("getSignatureStatuses"),
  } as unknown as Connection;
}

test("service loop: two failed cycles switch the RPC; the rebuilt pusher KEEPS dry (nothing signed or sent), health shows the failure then the recovery (council r2 LOW 4)", async () => {
  const touched: string[] = [], lines: string[] = [];
  const bad = conn({ readsFail: true }, touched), good = conn({}, touched);
  const svc = new PusherService({ payer: Keypair.generate(), feeds, dry: true, urls: ["u0", "u1"], log: (l) => lines.push(l), mask: (x) => x,
    genesisOk: async () => true, makeConn: (u) => (u === "u0" ? bad : good), extra: { hermesFetch: hermes, now: () => 2_000_000 } });
  await svc.cycle();
  assert.equal(svc.stats.consecutiveFails, 1);
  assert.deepEqual(svc.stats.ageSec, {}, "a failed cycle: ages unknown");
  assert.match(svc.stats.feedErrors["BTC"]!, /cycle failed/);
  assert.equal(svc.ci, 0);
  await svc.cycle();
  assert.equal(svc.ci, 1, "switched after two failures in a row");
  assert.ok(lines.some((l) => /switching to rpc endpoint #1/.test(l)));
  await svc.cycle();
  assert.equal(svc.stats.consecutiveFails, 0);
  assert.equal(svc.stats.dry, true);
  assert.deepEqual(svc.stats.lastPosted, ["BTC"]);
  assert.ok(lines.some((l) => /DRY planned/.test(l)), "the rebuilt pusher is still dry");
  assert.deepEqual(touched.filter((n) => n !== "getLatestBlockhash"), [], "no send / confirm call was made; only reads");
});

test("service loop: a switch to an endpoint that fails the genesis check is refused and the old connection stays", async () => {
  const lines: string[] = [], touched: string[] = [];
  const bad = conn({ readsFail: true }, touched);
  const svc = new PusherService({ payer: Keypair.generate(), feeds, dry: true, urls: ["u0", "u1"], log: (l) => lines.push(l), mask: (x) => x,
    genesisOk: async () => false, makeConn: () => bad, extra: { hermesFetch: hermes, now: () => 2_000_000 } });
  await svc.cycle(); await svc.cycle();
  assert.equal(svc.ci, 0);
  assert.ok(lines.some((l) => /not switching to rpc endpoint #1/.test(l)));
});
