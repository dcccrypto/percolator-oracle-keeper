/** Writes src/lean/rewrite/fixtures/launch.json: the accounts of one launched market with a controller and two traders, made by the real programs, for the unit tests that run without them.
 *  node --import tsx/esm src/lean/rewrite/e2e/capture.ts   (with the environment of e2e/world.ts) */
import * as fs from "node:fs";
import type { PublicKey } from "@solana/web3.js";
import { World, U, hashes } from "./world.js";

const w = new World(), feed = w.feed("BTC", 100n * U), l = w.launch(feed), k = w.keeper(); await w.run(k, 20_000); const rc = w.controller(l, 50_000n * U), a = w.trader(1_000n * U), b = w.trader(50_000n * U); w.trade(l.market, a, b, 50n * U);
const keys: Record<string, PublicKey> = { launcherCfg: w.launcherCfg.publicKey, record: l.record, market: l.market, relay: l.relay, feed: feed.key, riskCfg: rc.cfg, long: a.pfl, short: b.pfl };
fs.writeFileSync(new URL("../fixtures/launch.json", import.meta.url), `${JSON.stringify({ madeBy: "e2e/capture.ts on the real programs", elfs: hashes(), slot: w.slot, unix: String(w.unix), ids: Object.fromEntries(Object.entries(w.ids).map(([n, x]) => [n, x.toBase58()])), dex: w.dex.publicKey.toBase58(), owner: w.owner.publicKey.toBase58(), creator: l.creator.publicKey.toBase58(), accounts: Object.fromEntries(Object.entries(keys).map(([n, x]) => { const v = w.get(x)!; return [n, { key: x.toBase58(), owner: v.owner.toBase58(), lamports: v.lamports, data: v.data.toString("base64") }]; })) }, null, 1)}\n`);
