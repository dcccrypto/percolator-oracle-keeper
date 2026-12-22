// health-http.mjs: HTTP health for the Lean keeper / pusher container. No dependencies.
//   GET /health -> 200 healthy or degraded, 503 down; JSON body. Anything else -> 404.
//   env: HEALTH_ROLE (keeper | pusher), SVC_DIR (/data), HEALTH_PORT (8080), HEALTH_BIND (0.0.0.0), PUSH_HEALTH_FILE (default SVC_DIR/run/pusher-health.json)
//   keeper: scripts/lean-health.sh SVC_DIR exit code 0 ok, 1 degraded, 2+ down; cached 5 s.
//   pusher: PUSH_HEALTH_FILE lastOkAt age < 90 s and consecutiveFails < 3 (same rule as health-all.sh).
//   keeper-leased: the lease agent's state file (LEASE_STATE_FILE, default SVC_DIR/run/lease-agent.json) must be fresh (< 30 s); standby / draining
//   = healthy (a standby is doing its job) unless the agent reports bootError, arbiterError or drainStuck; leader = the keeper rule above, with the lease phase in the body.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const role = process.env.HEALTH_ROLE ?? "keeper";
const svc = process.env.SVC_DIR ?? "/data";
const port = Number(process.env.HEALTH_PORT ?? 8080);
const bind = process.env.HEALTH_BIND ?? "0.0.0.0";
const pushFile = process.env.PUSH_HEALTH_FILE || path.join(svc, "run", "pusher-health.json");
const lean = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "lean-health.sh");
const CACHE_MS = 5000;
const PUSHER_MAX_AGE_S = 90, PUSHER_MAX_FAILS = 3;

export function pusherHealth(file, now = Date.now()) {
  let j;
  try { j = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { code: 2, body: { status: "DOWN", role: "pusher", problems: ["no readable pusher health file"] } }; }
  const t = Date.parse(j.lastOkAt || "");
  const age = Number.isFinite(t) ? Math.round((now - t) / 1000) : null;
  const fails = j.consecutiveFails ?? 0;
  const ok = age !== null && age < PUSHER_MAX_AGE_S && fails < PUSHER_MAX_FAILS;
  return { code: ok ? 0 : 2, body: { status: ok ? "OK" : "DOWN", role: "pusher", lastOkAgeSec: age, consecutiveFails: fails, pushes: j.pushes ?? null, lastError: j.lastError || null, feedAgeSec: j.ageSec ?? null } };
}

function keeperHealth() {
  return new Promise((resolve) => {
    execFile("/bin/bash", [lean, svc], { timeout: 4000, maxBuffer: 1 << 20 }, (err, stdout) => {
      let code = err ? (typeof err.code === "number" ? err.code : 2) : 0;
      let body;
      try { body = JSON.parse(stdout.trim().split("\n").pop()); } catch { body = { problems: ["lean-health.sh gave no JSON"] }; if (code < 2) code = 2; }
      resolve({ code, body: { ...body, role: "keeper" } });
    });
  });
}

const leaseFile = process.env.LEASE_STATE_FILE || path.join(svc, "run", "lease-agent.json");
const LEASE_MAX_AGE_S = 30;
export function leaseState(file, now = Date.now()) {
  let j;
  try { j = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { ok: false, phase: null, problem: "no readable lease agent state file" }; }
  const t = Date.parse(j.at || ""); const age = Number.isFinite(t) ? Math.round((now - t) / 1000) : null;
  if (age === null || age > LEASE_MAX_AGE_S) return { ok: false, phase: j.phase ?? null, problem: `lease agent state is ${age ?? "?"} s old` };
  if (j.bootError || j.phase === "booting") return { ok: false, phase: j.phase ?? null, problem: `lease agent not started: ${j.bootError ?? "booting"}` };
  if (j.arbiterError) return { ok: false, phase: j.phase ?? null, problem: `lease arbiter unreachable: ${j.arbiterError}` };
  if (j.drainStuck) return { ok: false, phase: j.phase ?? null, problem: `drain floor ${j.drainFloor ?? "?"} unreachable (${j.waitBlocks ?? "?"} blocks ahead): operator action, runbook 5a` };
  return { ok: true, phase: j.phase, epoch: j.epoch ?? null, ageSec: age, leader: j.leader ?? null };
}
async function leasedKeeperHealth() {
  const l = leaseState(leaseFile);
  if (!l.ok) return { code: 2, body: { status: "DOWN", role: "keeper-leased", lease: l, problems: [l.problem] } };
  if (l.phase !== "leader") return { code: 0, body: { status: "OK", role: "keeper-leased", lease: l } };
  const k = await keeperHealth();
  return { code: k.code, body: { ...k.body, role: "keeper-leased", lease: l } };
}

let cache = null;
async function check() {
  const now = Date.now();
  if (cache && now - cache.at < CACHE_MS) return cache.res;
  const res = role === "pusher" ? pusherHealth(pushFile, now) : role === "keeper-leased" ? await leasedKeeperHealth() : await keeperHealth();
  cache = { at: Date.now(), res };
  return res;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  http.createServer(async (req, res) => {
    const u = (req.url ?? "").split("?")[0];
    if (req.method !== "GET" || u !== "/health") { res.writeHead(404, { "content-type": "application/json" }); res.end('{"error":"not found"}'); return; }
    const { code, body } = await check();
    res.writeHead(code <= 1 ? 200 : 503, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ...body, ok: code <= 1, exitCode: code, checkedAt: new Date().toISOString() }));
  }).listen(port, bind, () => console.log(`health-http: role=${role} listening on ${bind}:${port}`));
}
