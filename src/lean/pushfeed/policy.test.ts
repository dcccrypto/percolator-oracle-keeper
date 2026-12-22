import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { allowlistCheck, jcs, loadPolicy, loadPolicyDir, policyHashOf, policyTagOf, sourceId, validatePolicy } from "./policy.ts";

const DIR = path.join(import.meta.dirname, "..", "..", "..", "config", "pushfeed", "devnet");
const good = () => JSON.parse(fs.readFileSync(path.join(DIR, "SOL-USD.json"), "utf8"));

test("JCS golden vector: keys sorted, no whitespace; sha256 + LE u32 tag are stable (vectors from python json.dumps(sort_keys, separators))", () => {
  const v = { b: 1, a: [true, null, "x"], c: { z: 0.5, y: -3 } };
  assert.equal(jcs(v), '{"a":[true,null,"x"],"b":1,"c":{"y":-3,"z":0.5}}');
  const h = policyHashOf(v);
  assert.equal(h.toString("hex"), "75d900c4821249fa2697018abec1f4d696f4facab73573212f511c962645ffb2");
  assert.equal(policyTagOf(h), 3288390005);
  assert.equal(h.readUInt32LE(0), 3288390005);
});
test("JCS: key order of the input does not matter; undefined fields vanish; non-finite numbers throw", () => {
  assert.equal(jcs({ b: 1, a: 2 }), jcs({ a: 2, b: 1 }));
  assert.equal(jcs({ a: 1, b: undefined }), '{"a":1}');
  assert.throws(() => jcs({ a: NaN }));
  assert.equal(jcs("é\n"), '"é\\n"');
});
test("example policies: hashes are pinned (a change to a policy file changes its hash and needs a new on-chain SetPolicy)", () => {
  const ls = loadPolicyDir(DIR);
  assert.deepEqual(ls.map((l) => l.policy.market), ["BONK-USD", "JUP-USD", "SOL-USD"]);
  const by = Object.fromEntries(ls.map((l) => [l.policy.market, l]));
  assert.equal(by["SOL-USD"]!.hashHex, "19ec539acae20fc27e1455a17978c60b1ea89a28268c773981637b6804116129");
  assert.equal(by["SOL-USD"]!.tag, 2589191193);
  assert.equal(by["JUP-USD"]!.hashHex, "ba8420197919f18a90626fc1c7f6c407afce8f04a21b459b9a02eaef4bde17f2");
  assert.equal(by["BONK-USD"]!.hashHex, "3dc7fc32064bdd5ccb579371605904052e165f06d51c7fcc6caba395b885f33b");
});
test("allowlist: an on-chain policyHash that differs from the local policy is refused; the same hash passes", () => {
  const l = loadPolicy(good());
  assert.equal(allowlistCheck(l, l.hash), null);
  const other = Buffer.from(l.hash); other[31] ^= 1;
  assert.match(allowlistCheck(l, other)!, /!= allowlisted/);
});
test("validatePolicy refuses bad shapes: unknown field, birdeye / CEX kinds, one source, minSources > sources, TWAP outside 15-30 s, bad key", () => {
  const f = (m: (p: any) => void) => { const p = good(); m(p); return () => validatePolicy(p); };
  assert.doesNotThrow(() => validatePolicy(good()));
  assert.throws(f((p) => { p.extra = 1; }), /unknown field extra/);
  assert.throws(f((p) => { p.sources[0] = { kind: "birdeye", mint: "x", maxAgeSec: 5 }; }), /not supported/);
  assert.throws(f((p) => { p.sources[0] = { kind: "binance", symbol: "SOLUSDT", maxAgeSec: 5 }; }), /not supported/);
  assert.throws(f((p) => { p.sources = [p.sources[0]]; }), /2 to 6 sources/);
  assert.throws(f((p) => { p.minSources = 4; }), /minSources/);
  assert.throws(f((p) => { p.minSources = 1; }), /minSources/);
  assert.throws(f((p) => { p.feed = "nope"; }), /public key/);
  assert.throws(f((p) => { p.class = "mid"; }), /class/);
  assert.throws(f((p) => { p.sources[2] = { ...p.sources[1] }; }), /duplicates/);
  const lt = () => JSON.parse(fs.readFileSync(path.join(DIR, "JUP-USD.json"), "utf8"));
  assert.doesNotThrow(() => validatePolicy(lt()));
  const long = lt(); long.sources[0].twapSec = 31; assert.throws(() => validatePolicy(long), /twapSec/);
  const short = lt(); short.sources[0].twapSec = 14; assert.throws(() => validatePolicy(short), /twapSec/);
  const badq = lt(); badq.sources[0].quote.baseMint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"; assert.throws(() => validatePolicy(badq), /quote.baseMint/);
});
test("loadPolicyDir: only the dir's *.json are served; duplicate markets or feeds are refused", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "pfp-pol-"));
  assert.throws(() => loadPolicyDir(d), /no policy files/);
  fs.writeFileSync(path.join(d, "a.json"), JSON.stringify(good()));
  fs.writeFileSync(path.join(d, "note.txt"), "ignored");
  assert.equal(loadPolicyDir(d).length, 1);
  fs.writeFileSync(path.join(d, "b.json"), JSON.stringify(good()));
  assert.throws(() => loadPolicyDir(d), /duplicate market/);
  fs.writeFileSync(path.join(d, "b.json"), "{ not json");
  assert.throws(() => loadPolicyDir(d), /not valid JSON/);
});
test("sourceId: identical reads share an id regardless of maxAgeSec", () => {
  const a = sourceId({ kind: "jupiter-v3", mint: "m", maxAgeSec: 5 }), b = sourceId({ kind: "jupiter-v3", mint: "m", maxAgeSec: 50 });
  assert.equal(a, b);
});
