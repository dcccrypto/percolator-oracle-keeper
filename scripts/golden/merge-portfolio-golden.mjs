#!/usr/bin/env node
// Builds src/lean/__fixtures__/portfolio-liq-golden.json from two runs of golden_portfolio_liq.rs (one per percolator.so), see the header of that file.
//   node scripts/golden/merge-portfolio-golden.mjs <release out.json> <release percolator.so> <track out.json> <track percolator.so> [target file]
// Both programs must have reached the same accounts (settlement is the same code): anything else is an error, not a merge.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
const [relF, relElf, trkF, trkElf, out = "src/lean/__fixtures__/portfolio-liq-golden.json"] = process.argv.slice(2);
if (!trkElf) { console.error("usage: <release out.json> <release elf> <track out.json> <track elf> [target]"); process.exit(2); }
const J = (f) => JSON.parse(readFileSync(f, "utf8")), sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex"), b64 = (h) => Buffer.from(h, "hex").toString("base64");
const rel = J(relF).cases, trk = J(trkF).cases;
if (rel.length !== trk.length) throw new Error(`${rel.length} release cases, ${trk.length} track cases`);
const acc = (x) => ({ ...(x.name ? { name: x.name } : {}), key: x.key, b64: b64(x.data) }), pre = (c) => JSON.stringify([c.name, c.slot, c.markets, c.portfolios, c.liq]);
const res = (a) => ({ err: a.err, ...(a.err === 0 ? { postPfl: b64(a.postPfl), postMkt: b64(a.postMkt) } : {}) }), key = (a) => JSON.stringify([a.pfl, a.market, a.mode, a.qty, a.flat, a.steps, a.blocked]);
const cases = rel.map((c, i) => {
  const t = trk[i]; if (pre(c) !== pre(t)) throw new Error(`case ${c.name}: the two programs did not reach the same accounts`);
  return { name: c.name, story: c.story, slot: c.slot, markets: c.markets.map(acc), portfolios: c.portfolios.map(acc), liq: acc(c.liq),
    attempts: c.attempts.map((a, k) => { const b = t.attempts[k]; if (key(a) !== key(b)) throw new Error(`case ${c.name}: attempt ${k} differs in its steps`); return { pfl: a.pfl, market: a.market, mode: a.mode, qty: a.qty, flat: a.flat, steps: a.steps, blocked: a.blocked, release: res(a), track: res(b) }; }) };
});
writeFileSync(out, JSON.stringify({ source: "scripts/golden/golden_portfolio_liq.rs", elfs: { release: sha(relElf), track: sha(trkElf) }, cases }) + "\n");
const n = cases.flatMap((c) => c.attempts); console.log(`${cases.length} cases, ${n.length} attempts: release accepts ${n.filter((a) => !a.release.err).length}, track accepts ${n.filter((a) => !a.track.err).length}, different ${n.filter((a) => a.release.err !== a.track.err).length}`);
