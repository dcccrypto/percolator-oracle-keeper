import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { GENESIS_HASH } from "../../rpc-failover.ts";
import { check, checkSet, start } from "./settings.ts";
import { files, NOW, type Edits } from "./testkit.ts";

const go = (o: Edits = {}, more = ["--live"]) => start([...files(o).args, ...more], NOW);
/** each edit alone makes three good files bad */
const refused = (list: [RegExp, Edits][]) => { for (const [re, o] of list) assert.throws(() => go(o), (e: Error) => re.test(e.message) && !/SECRET|PYTHKEY|JUPKEY|RPCKEY/.test(e.message), String(re)); };

test("it starts with three written files that fit together; dry unless --live", () => {
  const s = go(); assert.deepEqual([s.live, s.home.name, s.home.keys.pyth, s.home.rpc[1]!.headers], [true, "robot-1", "Bearer PYTHKEY", { "x-api-key": "RPCKEY" }]); assert.equal(go({}, []).live, false);
  const f = files(); for (const a of [[], ["--live"], f.args.slice(0, 4), f.args.slice(2), [...f.args, "--yes"], [...f.args, "--home", "x"]]) assert.throws(() => start(a, NOW), /is missing|unknown argument/);
});
test("settings: the chain, the accounts and the three robots", () => refused([
  [/genesisHash is not of mainnet-beta/, { settings: (x) => { x.genesisHash = GENESIS_HASH.devnet; } }], [/cluster must be/, { settings: (x) => { x.cluster = "testnet"; } }], [/cluster is missing/, { settings: (x) => { delete x.cluster; } }], [/genesisHash is not of devnet/, { settings: (x) => { x.cluster = "devnet"; } }], [/genesisHash is not of local/, { settings: (x) => { x.cluster = "local"; } }],
  [/unknown field "extra"/, { settings: (x) => { x.extra = 1; } }], [/no address/, { settings: (x) => { x.set = "UNSET"; } }], [/one address stands for two/, { settings: (x) => { x.feed = x.set; } }],
  [/two have the same home/, { settings: (x) => { x.robots[1].home = "AWS"; } }], [/two have the same key/, { settings: (x) => { x.robots[1].key = x.robots[0].key; } }], [/robots must be a list of 3/, { settings: (x) => { x.robots.pop(); } }],
]));
test("devnet, for the copy of the plan there: only when settings and approval both name it, and as strict as mainnet", () => {
  const settings = (x: any) => { x.cluster = "devnet"; x.genesisHash = GENESIS_HASH.devnet; }; assert.equal(go({ settings }).settings.cluster, "devnet"); assert.equal(go({ settings }).settings.genesis, GENESIS_HASH.devnet);
  refused([[/approval is for "mainnet-beta", the settings are for devnet/, { settings, approval: (x) => { x.cluster = "mainnet-beta"; } }], [/approval is for "devnet", the settings are for mainnet-beta/, { approval: (x) => { x.cluster = "devnet"; } }], [/genesisHash is not of local/, { settings: (x) => { x.cluster = "local"; x.genesisHash = GENESIS_HASH.devnet; } }],
    [/must be a list of 2/, { settings, home: (x) => { x.rpc.pop(); } }], [/https/, { settings, home: (x) => { x.rpc[0].url = "http://rpc.one.example/"; } }], [/local test only/, { settings, home: (x) => { x.hosts = { kraken: "http://127.0.0.1:1" }; } }], [/Pyth answers nobody/, { settings, home: (x) => { delete x.keyFiles.pyth; } }]]);
});
test("settings: the rule for the price can not be made weaker than three independent sources", () => refused([
  [/policy.need must be/, { settings: (x) => { x.policy.need = 2; } }], [/makers all stand on one root/, { settings: (x) => { x.policy.makers = ["jupiter", "pyth"]; x.policy.pools = []; } }], [/would stop the price/, { settings: (x) => { x.policy.witnesses = ["kraken"]; } }],
  [/unknown source "binance"/, { settings: (x) => { x.policy.witnesses.push("binance"); } }], [/unknown source "constructor"/, { settings: (x) => { x.policy.witnesses.push("constructor"); } }], [/named twice/, { settings: (x) => { x.policy.witnesses.push("pyth"); } }], [/maxSpreadBps must be/, { settings: (x) => { x.policy.maxSpreadBps = 300; } }], [/unknown dex/, { settings: (x) => { x.policy.pools[0].dex = "mydex"; } }],
]));
test("an exchange makes the price only with a licence that the approval names", () => {
  const settings = (x: any) => { x.policy.makers.push("coinbase"); x.policy.witnesses = ["kraken", "bitstamp"]; };
  refused([[/coinbase forbids to publish/, { settings }]]); assert.ok(go({ settings, approval: (x) => { x.licensed = ["coinbase"]; } }));
});
test("the approval is for these settings, these robots, this mode, and for a time", () => refused([
  [/for other settings/, { approval: (x) => { x.settingsSha256 = "0".repeat(64); } }], [/names other robots/, { approval: (x) => { x.robots[0] = Keypair.generate().publicKey.toBase58(); } }], [/for a dry run/, { approval: (x) => { x.mode = "dry"; } }], [/approval is for "local"/, { approval: (x) => { x.cluster = "local"; } }],
  [/approval ended/, { approval: (x) => { x.date = "2026-01-01"; x.until = "2026-02-01"; } }], [/more than 92 days/, { approval: (x) => { x.until = "2029-01-01"; } }], [/dated in the future/, { approval: (x) => { x.date = "2029-01-01"; x.until = "2029-01-02"; } }],
  [/approval.words is not filled in/, { approval: (x) => { x.words = "<his words>"; } }], [/approval.by is not filled in/, { approval: (x) => { x.by = ""; } }], [/it must say/, { approval: (x) => { x.approves = "everything"; } }],
]));
test("the home: its own key, two nodes of two operators, https, no key in an address", () => refused([
  [/lives in "aws"/, { home: (x) => { x.home = "railway"; } }], [/none of the settings/, { home: (x) => { x.robot = "robot-9"; } }], [/two nodes of one operator/, { home: (x) => { x.rpc[0].url = "https://a.one.example/"; x.rpc[1].url = "https://b.one.example/"; } }], [/home.rpc must be a list of 2/, { home: (x) => { x.rpc.pop(); } }],
  [/https/, { home: (x) => { x.rpc[0].url = "http://rpc.one.example/"; } }], [/has a key in it/, { home: (x) => { x.rpc[0].url = "https://rpc.one.example/?api-key=SECRET"; } }], [/Pyth answers nobody/, { home: (x) => { delete x.keyFiles.pyth; } }], [/poolsNode is needed/, { home: (x) => { delete x.poolsNode; } }], [/local test only/, { home: (x) => { x.hosts = { kraken: "http://127.0.0.1:1" }; } }],
]));
test("a settings file that was changed after the approval, a file that others can change, a key that others can read, a key that is another robot's: refused", () => {
  const f = files(); fs.appendFileSync(f.args[1]!, "\n"); assert.throws(() => start(f.args, NOW), /for other settings/);
  const g = files(); fs.chmodSync(g.args[3]!, 0o666); assert.throws(() => start(g.args, NOW), /can be changed by others/);
  const h = files(); h.put("aws/old.json", JSON.stringify([...h.keys[1]!.secretKey])); assert.throws(() => start(h.args, NOW), /another robot's key lies beside/);
  const i = files(); fs.chmodSync(path.join(i.homeDir, "key.json"), 0o644); assert.throws(() => start(i.args, NOW), /must be 0600/);
  const j = files(); fs.writeFileSync(path.join(j.homeDir, "key.json"), JSON.stringify([...j.keys[1]!.secretKey])); assert.throws(() => start(j.args, NOW), /not the key of robot robot-1/);
});
test("what stands on the chain has to fit: the three keys and no other, a majority, the limits, and no robot with power over the program", () => {
  const f = files(), s = start(f.args, NOW).settings, keys = f.keys.map((k) => ({ key: k.publicKey, live: true })), params = { k: 2n, confCapBps: 100n, bandBps: 100n, maxAgeSecs: 30n, maxAgeSlots: 75n }, set = { nLive: 3, params, keys };
  checkSet(s, set, []); assert.throws(() => checkSet(s, { ...set, keys: [...keys.slice(0, 2), { key: Keypair.generate().publicKey, live: true }] }, []), /other keys/); assert.throws(() => checkSet(s, { ...set, nLive: 5 }, []), /minority/);
  assert.throws(() => checkSet(s, { ...set, params: { ...params, confCapBps: 50n } }, []), /confCapBps/); assert.throws(() => checkSet(s, { ...set, params: { ...params, maxAgeSecs: 20n } }, []), /holes/); assert.throws(() => checkSet(s, set, [f.keys[2]!.publicKey.toBase58()]), /admin, guardian or pauser/);
});
test("the example files are refused as they are, and good once they are filled in", () => {
  const eg = (n: string) => JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "example", n), "utf8")), f = files(); assert.throws(() => start([...files({ settings: (x) => { Object.assign(x, eg("settings.json")); } }).args], NOW), /no address/);
  const s = start(files({ settings: (x) => { const { program, set, feed, robots } = x; Object.assign(x, eg("settings.json"), { program, set, feed, robots }); }, home: (x) => { const { rpc, poolsNode } = x; Object.assign(x, eg("home.json"), { rpc, poolsNode }); } }).args, NOW); assert.equal(s.settings.policy.need, 3); assert.equal(s.home.healthFile!.endsWith("/aws/health.json"), true);
  for (const e of Object.keys(eg("approval.json"))) if (/^</.test(String(eg("approval.json")[e]))) assert.throws(() => go({ approval: (x) => { x[e] = eg("approval.json")[e]; } }), /approval/, e); assert.equal(check(f.args[1]!).sha256, f.sha);
});
const run = (file: string, args: string[], env: Record<string, string> = {}) => new Promise<{ code: number | null; out: string }>((done) => {
  const p = spawn(process.execPath, ["--import", "tsx/esm", file, ...args], { env: { PATH: process.env.PATH ?? "", ...env } }); let out = ""; for (const s of [p.stdout, p.stderr]) s.on("data", (d) => { out += d; }); const t = setTimeout(() => p.kill("SIGKILL"), 60_000); p.on("close", (code) => { clearTimeout(t); done({ code, out }); });
});
test("the entry refuses without the files and without a fitting approval, before it asks anybody anything; the devnet robot goes on refusing mainnet", async () => {
  const f = files({ approval: (x) => { x.mode = "dry"; } }), devnet = { PFP_EXPECT_GENESIS: GENESIS_HASH.mainnet, PFP_RPC_URL: "https://x.example", PFP_KEYPAIR: "/k", PFP_PROGRAM_ID: "p", PFP_SET: "s", PFP_PROVIDERS: "/p", PFP_CORE_PROGRAM: "c", PFP_RELAY_PROGRAM: "r" };
  const [a, b, c] = await Promise.all([run("src/lean-sol-pusher.ts", ["--live"]), run("src/lean-sol-pusher.ts", [...f.args, "--live"]), run("src/lean-pushfeed-pusher.ts", [], devnet)]);
  assert.equal(a.code, 1); assert.match(a.out, /refusing to start: --settings FILE is missing/); assert.equal(b.code, 1); assert.match(b.out, /approval is for a dry run/); assert.ok(!/SETTINGS|START/.test(b.out)); assert.equal(c.code, 1); assert.match(c.out, /mainnet/);
});
test("after a key was taken out of the set in haste the two other robots still start, and say who is missing; limits of the set that make holes are refused", () => {
  const f = files(), s = start(f.args, NOW).settings, keys = f.keys.map((k, i) => ({ key: k.publicKey, live: i < 2 })), params = { k: 2n, confCapBps: 100n, bandBps: 100n, maxAgeSecs: 30n, maxAgeSlots: 75n }, all = keys.map((k) => ({ ...k, live: true }));
  assert.deepEqual(checkSet(s, { nLive: 2, params, keys }, []), ["robot-3"]); assert.deepEqual(checkSet(s, { nLive: 3, params, keys: all }, []), []);
  assert.throws(() => checkSet(s, { nLive: 3, params: { ...params, bandBps: 50n }, keys: all }, []), /bandBps/); assert.throws(() => checkSet(s, { nLive: 3, params: { ...params, maxAgeSlots: 100n }, keys: all }, []), /maxAgeSlots/);
});
test("the numbers that the texts give: an approval of 92 days, 1 % between the voices, 80 slots of age in the set", () => {
  const DAY = 86_400_000, day = (t: number) => new Date(t).toISOString().slice(0, 10), days = (n: number) => go({ approval: (x) => { x.date = day(NOW - DAY); x.until = day(NOW - DAY + n * DAY); } });
  assert.ok(days(92)); assert.throws(() => days(93), /more than 92 days/);
  assert.ok(go({ settings: (x) => { x.policy.maxSpreadBps = 100; } })); assert.throws(() => go({ settings: (x) => { x.policy.maxSpreadBps = 101; } }), /maxSpreadBps must be/);
  const f = files(), s = start(f.args, NOW).settings, set = (maxAgeSlots: bigint) => ({ nLive: 3, params: { k: 2n, confCapBps: 100n, bandBps: 100n, maxAgeSecs: 30n, maxAgeSlots }, keys: f.keys.map((k) => ({ key: k.publicKey, live: true })) });
  assert.deepEqual(checkSet(s, set(80n), []), []); assert.throws(() => checkSet(s, set(81n), []), /more than 80/);
});
test("a home can not point a source elsewhere: the hosts of a local test are on this machine", () => {
  const settings = (x: any) => { x.cluster = "local"; x.genesisHash = "LocaLchain1111111111111111111111111111111111"; };
  assert.throws(() => go({ settings, approval: (x) => { x.cluster = "local"; }, home: (x) => { x.hosts = { kraken: "http://elsewhere.example:1" }; } }), /home\.hosts must be on this machine/);
  assert.ok(go({ settings, home: (x) => { x.hosts = { kraken: "http://127.0.0.1:1" }; } }));
});
