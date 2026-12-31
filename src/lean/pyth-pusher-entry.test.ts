/**
 * The real pusher entry (src/lean-pyth-pusher.ts) as a process, against a node that accepts TCP and never answers: the genesis check at boot gives up at the
 * RPC time limit (10 s) and the process refuses to run. Without the limit it waits about 300 s (Node's fetch).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Keypair } from "@solana/web3.js";
import { GENESIS_HASH } from "../rpc-failover.ts";
import { derivePythPriceFeedAccount } from "./vendor/percolator-cli/lean/pyth.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("pusher boot against a silent RPC node: refused at the time limit instead of waiting on it", async () => {
  const sockets = new Set<net.Socket>();
  const srv = net.createServer((s) => { sockets.add(s); s.resume(); s.on("error", () => {}); s.on("close", () => sockets.delete(s)); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  srv.unref();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pusher-entry-"));
  const manifest = path.join(dir, "stack.json"), key = path.join(dir, "throwaway.json");
  fs.writeFileSync(manifest, JSON.stringify({ genesisHash: GENESIS_HASH.devnet, pythFeeds: {} }));
  fs.writeFileSync(key, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
  const env = { PATH: process.env.PATH ?? "", LEAN_STACK_MANIFEST: manifest, LEAN_KEYPAIR: key, LEAN_RPC_URL: `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}` };
  try {
    const r = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const p = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-pyth-pusher.ts"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
      let out = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
      const t = setTimeout(() => p.kill("SIGKILL"), 30_000);
      p.on("exit", (code) => { clearTimeout(t); resolve({ code, out }); });
    });
    assert.equal(r.code, 1, `still waiting on the silent node after 30 s? ${r.out}`);
    assert.match(r.out, /does not report the stack's devnet genesis/);
  } finally {
    for (const s of sockets) s.destroy();
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pusher boot against an answering node: it gets past the genesis check, runs a cycle and stops on SIGTERM", async () => {
  const srv = http.createServer((req, res) => {
    let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(b).id, result: GENESIS_HASH.devnet })); });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  srv.unref();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pusher-entry-"));
  const manifest = path.join(dir, "stack.json"), key = path.join(dir, "throwaway.json");
  const BTC = "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";
  fs.writeFileSync(manifest, JSON.stringify({ genesisHash: GENESIS_HASH.devnet, pythFeeds: { BTC: { feedId: BTC, pda: derivePythPriceFeedAccount(0, BTC).toBase58() } } }));
  fs.writeFileSync(key, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
  // HERMES_URL is a closed local port: the cycle fails there, offline, before anything is asked of the chain
  const env = { PATH: process.env.PATH ?? "", LEAN_STACK_MANIFEST: manifest, LEAN_KEYPAIR: key, LEAN_RPC_URL: `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`, PUSH_FEEDS: "BTC", PUSH_EVERY_MS: "1000", HERMES_URL: "https://127.0.0.1:1" };
  try {
    const r = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const p = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-pyth-pusher.ts"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
      // one SIGTERM only: each one logs a line, and one that lands during exit kills the child
      let out = "", sent = false; const on = (d: unknown) => { out += String(d); if (!sent && out.includes("push failed (1 in a row)")) sent = p.kill("SIGTERM"); };
      p.stdout.on("data", on); p.stderr.on("data", on);
      const t = setTimeout(() => p.kill("SIGKILL"), 30_000);
      p.on("exit", (code) => { clearTimeout(t); resolve({ code, out }); });
    });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /pyth pusher: devnet, payer/);
    assert.match(r.out, /push failed \(1 in a row\): hermes/);
  } finally { srv.close(); srv.closeAllConnections(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("pusher boot with user:password@ in HERMES_URL: refused at start, the password is not printed", async () => {
  const srv = http.createServer((req, res) => {
    let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(b).id, result: GENESIS_HASH.devnet })); });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  srv.unref();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pusher-entry-"));
  const manifest = path.join(dir, "stack.json"), key = path.join(dir, "throwaway.json");
  const BTC = "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";
  fs.writeFileSync(manifest, JSON.stringify({ genesisHash: GENESIS_HASH.devnet, pythFeeds: { BTC: { feedId: BTC, pda: derivePythPriceFeedAccount(0, BTC).toBase58() } } }));
  fs.writeFileSync(key, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
  const env = { PATH: process.env.PATH ?? "", LEAN_STACK_MANIFEST: manifest, LEAN_KEYPAIR: key, LEAN_RPC_URL: `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`, PUSH_FEEDS: "BTC", PUSH_EVERY_MS: "1000", HERMES_URL: "https://user:pa55word@127.0.0.1:1" };
  try {
    const r = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const p = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-pyth-pusher.ts"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
      let out = "", sent = false; const on = (d: unknown) => { out += String(d); if (!sent && out.includes("push failed")) sent = p.kill("SIGTERM"); };
      p.stdout.on("data", on); p.stderr.on("data", on);
      const t = setTimeout(() => p.kill("SIGKILL"), 30_000);
      p.on("exit", (code) => { clearTimeout(t); resolve({ code, out }); });
    });
    assert.doesNotMatch(r.out, /pa55word/);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /must not carry user:password@/);
  } finally { srv.close(); srv.closeAllConnections(); fs.rmSync(dir, { recursive: true, force: true }); }
});
