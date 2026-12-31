/** prep.mjs COPY.json.gz DIR : a read-only copy of public devnet accounts as files for solana-test-validator, cut to ONE of our test markets, with fresh keys wherever somebody has to sign
 *  (price keys and their admin, the test mint's key, the robots' keys). Run from a folder whose node_modules has @solana/web3.js. No key is printed. */
import fs from "node:fs"; import path from "node:path"; import zlib from "node:zlib"; import { createRequire } from "node:module";
const { PublicKey, Keypair } = createRequire(`${process.cwd()}/x.js`)("@solana/web3.js");
const [src, dir] = process.argv.slice(2), here = path.dirname(new URL(import.meta.url).pathname), S = JSON.parse(zlib.gunzipSync(fs.readFileSync(src)).toString()), A = S.accounts;
const man = JSON.parse(fs.readFileSync(`${here}/manifest.json`, "utf8")), row = JSON.parse(fs.readFileSync(`${here}/market.json`, "utf8")), P = man.programs, pk = (s) => new PublicKey(s);
for (const d of ["accounts", "keys"]) fs.mkdirSync(path.join(dir, d), { recursive: true, mode: 0o700 });
const data = (k) => Buffer.from(A[k].d, "base64"), has = (k, x) => data(k).indexOf(pk(x).toBuffer()) >= 0, market = row.pool.market, cfg = row.pool.cfg;
// only our market: other records, pool settings, seats and relays go, so that robots, savers and feed have one market to look after
let dropped = 0; for (const [k, a] of Object.entries(A)) {
  const n = data(k).length, drop = (a.o === P.launcher.id && n === 272 && !has(k, market)) || (a.o === P.risk_controller.id && n === 472 && k !== cfg) || (a.o === P.risk_controller.id && n === 80 && !has(k, cfg)) || (a.o === P.feed_relay.id && n === 352 && k !== row.relayCfg);
  if (drop) { delete A[k]; dropped++; }
}
const key = (n) => { const k = Keypair.generate(); fs.writeFileSync(path.join(dir, "keys", `${n}.json`), JSON.stringify([...k.secretKey]), { mode: 0o600 }); return k.publicKey; };
const K = Object.fromEntries(["payer", "admin", "pfAdmin", "pusher-0", "pusher-1", "pusher-2", "saver", "helper", "wishes", "upgrade"].map((n) => [n, key(n)]));
const edit = (k, f) => { const b = data(k); f(b); A[k].d = b.toString("base64"); };
const swap = (k, from, to, what) => { let n = 0; edit(k, (b) => { for (let i = b.indexOf(from.toBuffer()); i >= 0; i = b.indexOf(from.toBuffer(), i + 32)) { to.toBuffer().copy(b, i); n++; } }); console.log(`${what}: ${n} place(s)`); if (!n) throw new Error(`${what} not found`); };
// the price set: find the three live keys that the robots sign with, by their public addresses
const live = JSON.parse(fs.readFileSync(`${here}/pushers.json`, "utf8"));
live.forEach((a, i) => swap(man.singletons.pushSet, pk(a), K[`pusher-${i}`], `price key ${i}`));
edit(man.mint, (b) => { if (b.readUInt32LE(0) !== 1) throw new Error("the mint has no authority"); K.admin.toBuffer().copy(b, 4); });
const SYS = "11111111111111111111111111111111"; for (const n of ["admin", "pusher-0", "pusher-1", "pusher-2", "saver", "helper", "wishes"]) A[K[n].toBase58()] = { l: 100_000_000_000, o: SYS, x: false, d: "" };
// devnet's rent: a rent change applies only when its feature is newly switched on, and genesis cannot be told the price.
// These two are left waiting (the validator is told to leave them off), so the warp's epoch boundary switches them on.
for (const id of ["rent6iVy6PDoViPBeJ6k5EJQrkj62h7DPyLbWGHwjrC", "rntCigrTppP5JdZz7K8TyN9sMzLdAcXp8SejYpVpX6D"]) A[id] = { l: 1_000_000_000, o: "Feature111111111111111111111111111111111111", x: false, d: Buffer.alloc(9).toString("base64") };
for (const [k, a] of Object.entries(A)) { const b = Buffer.from(a.d, "base64"); fs.writeFileSync(path.join(dir, "accounts", `${k}.json`), JSON.stringify({ pubkey: k, account: { lamports: a.l, data: [a.d, "base64"], owner: a.o, executable: a.x, rentEpoch: 0, space: b.length } }).replace(/"rentEpoch":0/, '"rentEpoch":18446744073709551615')); }
fs.writeFileSync(path.join(dir, "env"), `SLOT=${S.slot1}\nPAYER=${K.payer}\nKEYS="${[0, 1, 2].map((i) => K[`pusher-${i}`]).join(" ")}"\n`);
console.log(`${Object.keys(A).length} accounts of ${S.at} (slot ${S.slot1}), ${dropped} of other markets left out`);
