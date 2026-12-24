/**
 * mock-hermes.ts — a Hermes look-alike for the LOCAL chain (fast-price-1224 harness). It signs real accumulator updates with a guardian set of its own,
 * so the Wormhole and Pyth receiver programs (dumped from devnet) verify them for real on solana-test-validator.
 *   GET /v2/updates/price/latest?ids[]=0x..&encoding=base64&parsed=false     (same shape as Hermes; needs no key)
 *   GET /jump?feed=BTC&bps=500                                               move one feed by bps at the next tick
 *   GET /truth                                                               the tick log path
 * env/args: PORT, GUARDIANS (19), SIGS (signatures in the VAA, 13), DEPTH (merkle proof length, 12: what devnet's payloads need to give 4 transactions in the old pusher),
 *   DELAY_MS (answer delay, imitates the round trip to Hermes), TICK_MS (400), VOL_BPS (volatility of one tick), TRUTH (jsonl of every tick), GS_OUT (writes the guardian-set account json and exits)
 * HTTPS when CERT and KEY are set (the old pusher refuses an http HERMES_URL).
 */
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import { PublicKey } from "@solana/web3.js";
const NOBLE = process.env.NOBLE_DIR ?? "/Users/khubair/leanmig/svc/lean-pusher/node_modules/.pnpm";
const { secp256k1 } = (await import(`${NOBLE}/@noble+curves@1.9.7/node_modules/@noble/curves/secp256k1.js`)) as any;
const { keccak_256 } = (await import(`${NOBLE}/@noble+hashes@1.8.0/node_modules/@noble/hashes/sha3.js`)) as any;

const env = process.env;
const PORT = Number(env.PORT ?? 8899), NG = Number(env.GUARDIANS ?? 19), NSIG = Number(env.SIGS ?? 13), DEPTH = Number(env.DEPTH ?? 12);
const DELAY = Number(env.DELAY_MS ?? 0), TICK = Number(env.TICK_MS ?? 400), VOL = Number(env.VOL_BPS ?? 0.8), TRUTH = env.TRUTH ?? "/tmp/mock-hermes-truth.jsonl";
const GSET_INDEX = Number(env.GSET_INDEX ?? 0);
const FEEDS: Record<string, { id: string; px: number; expo: number }> = {
  BTC: { id: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43", px: 87_000, expo: -8 },
  SOL: { id: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", px: 125, expo: -8 },
  ETH: { id: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace", px: 2_950, expo: -8 },
};
// ---- guardians (deterministic, test only)
const gkeys = Array.from({ length: NG }, (_, i) => { const sk = keccak_256(Buffer.from(`fastprice-test-guardian-${i}`)); const pk = secp256k1.getPublicKey(sk, false); return { sk, addr: Buffer.from(keccak_256(pk.subarray(1)).subarray(12)) }; });
if (env.GS_OUT) {
  const data = Buffer.alloc(4 + 4 + 20 * NG + 16); data.writeUInt32LE(GSET_INDEX, 0); data.writeUInt32LE(NG, 4);
  gkeys.forEach((g, i) => g.addr.copy(data, 8 + 20 * i)); data.writeBigUInt64LE(1_700_000_000n, 8 + 20 * NG); // expiration 0 = never
  const gsPda = PublicKey.findProgramAddressSync([Buffer.from("GuardianSet"), (() => { const b = Buffer.alloc(4); b.writeUInt32BE(GSET_INDEX); return b; })()], new PublicKey("HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ"))[0];
  fs.writeFileSync(env.GS_OUT, JSON.stringify({ pubkey: gsPda.toBase58(), account: { lamports: 10_000_000, data: [data.toString("base64"), "base64"], owner: "HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ", executable: false, rentEpoch: 0, space: data.length } }));
  console.log(`guardian set ${GSET_INDEX} (${NG} keys) at ${gsPda.toBase58()} -> ${env.GS_OUT}`); process.exit(0);
}
// ---- price process
const k160 = (b: Buffer) => Buffer.from(keccak_256(b).subarray(0, 20));
let seed = Number(env.SEED ?? 1); const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
const pending: Record<string, number> = {};
let cur: Record<string, { price: bigint; publish: bigint; prev: bigint; tickMs: number }> = {};
const truth = fs.createWriteStream(TRUTH, { flags: "w" });
function tick() {
  const t = Date.now();
  for (const [n, f] of Object.entries(FEEDS)) {
    const move = gauss() * VOL + (pending[n] ?? 0); delete pending[n];
    f.px *= 1 + move / 10_000;
    const publish = BigInt(Math.floor(t / 1000)), prev = cur[n]?.publish ?? publishPrev(t);
    cur[n] = { price: BigInt(Math.round(f.px * 10 ** -f.expo)), publish, prev: prev < publish ? prev : publish - 1n, tickMs: t };
    truth.write(JSON.stringify({ t, feed: n, price: cur[n]!.price.toString(), publish: Number(publish) }) + "\n");
  }
}
const publishPrev = (t: number) => BigInt(Math.floor(t / 1000) - 1);
tick(); setInterval(tick, TICK);
// ---- accumulator update
function msgOf(id: string, c: { price: bigint; publish: bigint; prev: bigint }, expo: number) {
  const m = Buffer.alloc(85); m[0] = 0; Buffer.from(id, "hex").copy(m, 1); m.writeBigInt64BE(c.price, 33); m.writeBigUInt64BE(1_000_000n, 41); m.writeInt32BE(expo, 49);
  m.writeBigInt64BE(c.publish, 53); m.writeBigInt64BE(c.prev, 61); m.writeBigInt64BE(c.price, 69); m.writeBigUInt64BE(1_000_000n, 77); return m;
}
const hashLeaf = (m: Buffer) => k160(Buffer.concat([Buffer.from([0]), m]));
const hashNode = (a: Buffer, b: Buffer) => k160(Buffer.concat([Buffer.from([1]), Buffer.compare(a, b) <= 0 ? a : b, Buffer.compare(a, b) <= 0 ? b : a])); // pyth merkle: sorted pair
let slotCounter = 1_000;
function build(ids: string[]): Buffer {
  const names = Object.keys(FEEDS).filter((n) => ids.includes(FEEDS[n]!.id));
  const real = names.map((n) => msgOf(FEEDS[n]!.id, cur[n]!, FEEDS[n]!.expo));
  // dummy leaves so the proofs are as long as the network's (2^DEPTH leaves)
  const N = 2 ** DEPTH; const leaves: Buffer[] = real.map(hashLeaf); for (let i = leaves.length; i < N; i++) leaves.push(k160(Buffer.from(`dummy-${i}-${cur[names[0]!]!.publish}`)));
  const levels: Buffer[][] = [leaves];
  while (levels[levels.length - 1]!.length > 1) { const l = levels[levels.length - 1]!; const nx: Buffer[] = []; for (let i = 0; i < l.length; i += 2) nx.push(hashNode(l[i]!, l[i + 1]!)); levels.push(nx); }
  const root = levels[levels.length - 1]![0]!;
  const proofOf = (i: number) => { const p: Buffer[] = []; for (let lv = 0; lv < levels.length - 1; lv++) { p.push(levels[lv]![i ^ 1]!); i >>= 1; } return p; };
  const payload = Buffer.concat([Buffer.from("AUWV"), Buffer.from([0]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(++slotCounter)); return b; })(), Buffer.from([0, 0, 0, 0]), root]);
  const body = Buffer.alloc(51); body.writeUInt32BE(Math.floor(Date.now() / 1000), 0); body.writeUInt32BE(0, 4); body.writeUInt16BE(26, 8);
  Buffer.from("PythnetPythnetPythnetPythnetPyth").copy(body, 10); body.writeBigUInt64BE(BigInt(slotCounter), 42); body[50] = 1;
  const bodyAll = Buffer.concat([body, payload]);
  const digest = keccak_256(keccak_256(bodyAll));
  const sigs = gkeys.slice(0, NSIG).map((g, i) => { const s = secp256k1.sign(digest, g.sk); const b = Buffer.alloc(66); b[0] = i; Buffer.from(s.r.toString(16).padStart(64, "0"), "hex").copy(b, 1); Buffer.from(s.s.toString(16).padStart(64, "0"), "hex").copy(b, 33); b[65] = s.recovery; return b; });
  const vaaHead = Buffer.alloc(6); vaaHead[0] = 1; vaaHead.writeUInt32BE(GSET_INDEX, 1); vaaHead[5] = NSIG;
  const vaa = Buffer.concat([vaaHead, ...sigs, bodyAll]);
  const parts: Buffer[] = [Buffer.from("PNAU"), Buffer.from([1, 0, 0, 0]), (() => { const b = Buffer.alloc(2); b.writeUInt16BE(vaa.length); return b; })(), vaa, Buffer.from([real.length])];
  real.forEach((m, i) => { const sz = Buffer.alloc(2); sz.writeUInt16BE(m.length); const pr = proofOf(i); parts.push(sz, m, Buffer.from([pr.length]), ...pr); });
  return Buffer.concat(parts);
}
const handler: http.RequestListener = (req, res) => {
  const u = new URL(req.url ?? "/", "http://x");
  if (u.pathname === "/jump") { const f = u.searchParams.get("feed")!, bps = Number(u.searchParams.get("bps")); pending[f] = (pending[f] ?? 0) + bps; res.end(`ok ${f} ${bps}`); return; }
  if (u.pathname === "/truth") { res.end(TRUTH); return; }
  if (u.pathname !== "/v2/updates/price/latest") { res.statusCode = 404; res.end("no"); return; }
  const ids = u.searchParams.getAll("ids[]").map((s) => s.replace(/^0x/, "").toLowerCase());
  setTimeout(() => { try { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ binary: { encoding: "base64", data: [build(ids).toString("base64")] } })); } catch (e) { res.statusCode = 500; res.end(String(e)); } }, DELAY);
};
const srv = env.CERT && env.KEY ? https.createServer({ cert: fs.readFileSync(env.CERT), key: fs.readFileSync(env.KEY) }, handler) : http.createServer(handler);
srv.listen(PORT, "127.0.0.1", () => console.log(`mock hermes on ${env.CERT ? "https" : "http"}://127.0.0.1:${PORT} guardians ${NG} sigs ${NSIG} depth ${DEPTH} delay ${DELAY} ms truth ${TRUTH}`));
