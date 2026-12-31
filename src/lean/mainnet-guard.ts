/**
 * lean/mainnet-guard.ts — the start-up guards that make a mis-pointed Lean keeper fail closed. The same code runs on devnet and mainnet;
 * everything here is pure (no RPC); the callers pass what they read.
 *
 *   manifest vs cluster   the manifest's own cluster (`cluster` of a keeper manifest, `network` of a stack manifest) and its `genesisHash` must agree with LEAN_CLUSTER
 *                         and with the cluster's genesis hash; on mainnet the manifest MUST carry the genesis hash and no UNSET / <placeholder> / mock value
 *   mainnet run           CONFIRM_MAINNET=yes for any mainnet run, `--live` (the argv flag only: LEAN_LIVE is ignored on mainnet) to sign: without it the keeper only simulates
 *   price source          pyth only; no mock fixtures (LEAN_TARGETS_FILE, LEAN_RELAY_TARGETS_FILE, LEAN_FEED_KEYPAIR, LEAN_LOCAL_ADMIN_RPC); a Hermes credential
 *                         (PYTH_KEY or HERMES_KEY_FILE) or a non-default HERMES_URL, because the public Hermes answers 401 without a key
 *   key files             owned by the current user, mode 0600 or tighter, and (macOS) no extended ACL (mainnet: refuse; elsewhere: warn); a malformed key file never has its content echoed
 *   rpc urls              mainnet: https only (plain http only for 127.0.0.1 / localhost)
 *   HERMES_URL            keeper, every cluster: https only (plain http only for 127.0.0.1 / localhost)
 */
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { Keypair } from "@solana/web3.js";
import { GENESIS_HASH, redactText } from "../rpc-failover.ts";
import type { LeanCluster } from "./config.ts";

export const isUnsetValue = (v: unknown): boolean => v === "UNSET" || (typeof v === "string" && /^<[^>]*>$/.test(v));

/** every path of `o` that is still UNSET / a `<placeholder>` */
export function unsetPaths(o: unknown, path = ""): string[] {
  if (o && typeof o === "object") return Object.entries(o).flatMap(([k, v]) => unsetPaths(v, path ? `${path}.${k}` : k));
  return isUnsetValue(o) ? [path] : [];
}
/** an account address, or its upper-cased form (discovery writes both: 32-44 alphanumerics): anyone can grind one that contains any short substring, so it is never evidence of a mock mode */
const ADDRESS_TOKEN = /[A-Za-z0-9]{32,44}/g;
const namesMock = (t: string): boolean => /mock/i.test(t.replace(ADDRESS_TOKEN, ""));
/** every path whose key or string value names a mock price mode (account addresses inside a key or value are ignored: a market launcher chooses its own addresses) */
export function mockPaths(o: unknown, path = ""): string[] {
  if (o && typeof o === "object") return Object.entries(o).flatMap(([k, v]) => (namesMock(k) ? [path ? `${path}.${k}` : k] : mockPaths(v, path ? `${path}.${k}` : k)));
  return typeof o === "string" && namesMock(o) ? [path] : [];
}

/** `mainnet-beta` is the stack manifests' / Solana's name, `mainnet` the keeper's: both mean mainnet */
export function normalizeLeanCluster(raw: unknown): LeanCluster | null {
  const v = String(raw ?? "").trim().toLowerCase();
  if (v === "local" || v === "devnet") return v;
  if (v === "mainnet" || v === "mainnet-beta") return "mainnet";
  return null;
}

export interface ManifestCheck { genesis: string | null }

/**
 * `manifest` is what the keeper reads (LEAN_MANIFEST: keeper manifest with `cluster`, or a stack manifest with `network`), `stack` the stack manifest when the service
 * has one (LEAN_STACK_MANIFEST). Throws on any disagreement. Returns the genesis hash the manifest names (null when it names none: devnet / local only).
 */
export function assertManifestForCluster(cluster: LeanCluster, manifest: any, label = "manifest"): ManifestCheck {
  if (!manifest || typeof manifest !== "object") throw new Error(`${label} is not an object`);
  const both = [manifest.network, manifest.cluster].filter((x) => x !== undefined && x !== null);
  for (const x of both) if (!normalizeLeanCluster(x)) throw new Error(`${label}: unknown cluster ${JSON.stringify(x)}`);
  if (new Set(both.map(normalizeLeanCluster)).size > 1) throw new Error(`${label} names two clusters (network ${JSON.stringify(manifest.network)}, cluster ${JSON.stringify(manifest.cluster)}): refusing`);
  const named = both[0];
  if (named !== undefined) {
    const n = normalizeLeanCluster(named)!;
    if (n !== cluster) throw new Error(`${label} is for ${n} but LEAN_CLUSTER is ${cluster}: refusing`);
  } else if (cluster === "mainnet") throw new Error(`${label} names no cluster (network / cluster): refusing on mainnet`);
  const g = manifest.genesisHash;
  if (g !== undefined && g !== null) {
    if (typeof g !== "string") throw new Error(`${label}: genesisHash is not a string`);
    if (cluster !== "local" && g !== GENESIS_HASH[cluster]) throw new Error(`${label}: genesisHash ${g.slice(0, 8)}... is not ${cluster}'s: refusing`);
    if (cluster === "local" && (g === GENESIS_HASH.devnet || g === GENESIS_HASH.mainnet)) throw new Error(`${label}: LEAN_CLUSTER=local but the manifest names a public cluster's genesis hash`);
  } else if (cluster === "mainnet") throw new Error(`${label} carries no genesisHash: refusing on mainnet (the cluster is asserted against it before anything is signed)`);
  if (cluster === "mainnet") {
    const unset = unsetPaths(manifest);
    if (unset.length) throw new Error(`${label} has ${unset.length} UNSET / placeholder value(s) (first: ${unset[0]}): a mainnet run needs a complete manifest`);
    const mock = mockPaths(manifest);
    if (mock.length) throw new Error(`${label} carries a mock mode (${mock[0]}): refused on mainnet`);
  }
  return { genesis: typeof g === "string" ? g : null };
}

/**
 * Cluster of a stack manifest for the read-only discovery script: LEAN_CLUSTER (when set) must agree with the manifest; a mainnet manifest is only served with LEAN_CLUSTER
 * set explicitly; the manifest must pass assertManifestForCluster (genesis hash of the cluster, no UNSET on mainnet). Throws; returns the cluster.
 */
export function resolveStackCluster(stack: any, env: Readonly<Record<string, string | undefined>>): LeanCluster {
  const fromEnv = env.LEAN_CLUSTER?.trim() ? normalizeLeanCluster(env.LEAN_CLUSTER) : null;
  if (env.LEAN_CLUSTER?.trim() && !fromEnv) throw new Error(`LEAN_CLUSTER must be local | devnet | mainnet | mainnet-beta, got "${env.LEAN_CLUSTER}"`);
  const fromManifest = normalizeLeanCluster(stack?.network ?? "devnet");
  if (!fromManifest) throw new Error(`the stack manifest names an unknown network ${JSON.stringify(stack?.network)}`);
  const cluster = fromEnv ?? fromManifest;
  if (cluster === "mainnet" && !fromEnv) throw new Error("a mainnet stack manifest needs LEAN_CLUSTER=mainnet-beta (explicit)");
  assertManifestForCluster(cluster, stack, "stack manifest");
  return cluster;
}

/**
 * Does this run sign? `--live` on the command line. On mainnet that is the ONLY switch: an inherited LEAN_LIVE=1 (old .env, shell export, plist) is ignored there, so the
 * service's dry default cannot be defeated by the environment. Elsewhere LEAN_LIVE=1 is accepted too (devnet / local).
 */
export function resolveLive(cluster: LeanCluster, argv: readonly string[], env: Readonly<Record<string, string | undefined>>): { live: boolean; ignoredLiveEnv: boolean } {
  const flag = argv.includes("--live");
  if (cluster === "mainnet") return { live: flag, ignoredLiveEnv: !flag && env.LEAN_LIVE === "1" };
  return { live: flag || env.LEAN_LIVE === "1", ignoredLiveEnv: false };
}

/** an RPC url on mainnet: https, or plain http only to loopback (the host is parsed: `http://localhost.example.com` is not loopback). Never echoes the url. */
export function assertMainnetRpcUrl(url: string, what: string, where = " on mainnet"): void {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error(`${what} is not a URL (value withheld: it may carry a key)`); }
  const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) throw new Error(`${what} must be https${where} (http only for 127.0.0.1 / localhost)`);
}

/** HERMES_URL: https (loopback may be http) and no `user:password@`: fetch refuses such an address and quotes it whole in its error, which goes to the log. Never echoes the url. */
export function assertHermesUrl(url: string, where?: string): void {
  assertMainnetRpcUrl(url, "HERMES_URL", where);
  const u = new URL(url);
  if (u.username || u.password) throw new Error("HERMES_URL must not carry user:password@ (value withheld)");
}

/** `ls -led` output of a path: an extended ACL shows as a `+` after the mode string and/or as numbered entry lines (`0: group:everyone allow read`) */
export function lsShowsAcl(out: string): boolean {
  const lines = out.split("\n");
  return /^\S+\+(\s|$)/.test(lines[0] ?? "") || lines.slice(1).some((l) => /^\s*\d+:\s/.test(l));
}
/** `p` is an absolute realpath here (readSecretFile resolves it first); `--` keeps even an odd name from being read as an option */
function darwinHasAcl(p: string): boolean { return lsShowsAcl(execFileSync("/bin/ls", ["-led", "--", p], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })); }

/** url masking for logs: `api-key=` values and long path tokens always; `strict` (mainnet) keeps only origin + `/***` for every url */
export function maskUrls(t: string, strict = false): string {
  return t.replace(/api-key=[^&\s"']+/gi, "api-key=***").replace(/https?:\/\/[^\s"']*/gi, (u) => {
    try { const x = new URL(u); return strict ? `${x.origin}/***` : `${x.origin}${x.pathname.length > 24 ? "/***" : x.pathname}${x.search ? "?***" : ""}`; } catch { return "url"; }
  });
}

export interface RunMode { live: boolean }
/** mainnet: CONFIRM_MAINNET=yes for any run (a dry run reads and simulates real accounts); signing additionally needs `live` */
export function assertMainnetRun(cluster: LeanCluster, env: Readonly<Record<string, string | undefined>>, live: boolean): void {
  if (cluster !== "mainnet") return;
  if (!env.LEAN_CLUSTER?.trim()) throw new Error("mainnet must be chosen explicitly: set LEAN_CLUSTER=mainnet-beta (a manifest alone never selects it)");
  if (normalizeLeanCluster(env.LEAN_CLUSTER) !== "mainnet") throw new Error(`mainnet run contradicts LEAN_CLUSTER=${JSON.stringify(env.LEAN_CLUSTER)}: refusing`);
  if (env.CONFIRM_MAINNET !== "yes") throw new Error(`mainnet needs CONFIRM_MAINNET=yes (${live ? "live" : "dry run"}); the keeper runs DRY unless --live`);
}

/** mock fixtures and a missing Hermes credential on mainnet */
export function assertMainnetPriceSetup(cluster: LeanCluster, env: Readonly<Record<string, string | undefined>>): void {
  if (cluster !== "mainnet") return;
  const ps = env.LEAN_PRICE_SOURCE?.trim().toLowerCase();
  if (ps && ps !== "pyth") throw new Error(`LEAN_PRICE_SOURCE=${JSON.stringify(env.LEAN_PRICE_SOURCE)} is refused on mainnet (pyth only)`);
  for (const k of ["LEAN_TARGETS_FILE", "LEAN_RELAY_TARGETS_FILE", "LEAN_FEED_KEYPAIR", "LEAN_LOCAL_ADMIN_RPC"]) if (env[k]?.trim()) throw new Error(`${k} is a mock-price fixture and is refused on mainnet`);
  const hasKey = !!(env.PYTH_KEY?.trim() || env.HERMES_KEY_FILE?.trim());
  const url = env.HERMES_URL?.trim();
  if (url) assertHermesUrl(url); // the key goes along in a header
  const customUrl = !!url && new URL(url).hostname.replace(/\.$/, "") !== "hermes.pyth.network";
  if (!hasKey && !customUrl) throw new Error("mainnet needs a Hermes credential: HERMES_KEY_FILE (a 0600 file with the key) or PYTH_KEY, or HERMES_URL of your own / a provider's Hermes (the public hermes.pyth.network answers 401 without a key)");
}

export type FsLike = Pick<typeof fs, "statSync" | "readFileSync"> & { realpathSync?: (p: string) => string };

/** mainnet log line: urls keep origin + /***, and any bare path / query / password of a known endpoint (an RPC error that echoes the request path) is cut out too */
export function scrubMainnetLine(line: string, knownUrls: readonly string[]): string {
  let out = redactText(line, knownUrls, true);
  for (const raw of knownUrls) {
    let u: URL; try { u = new URL(raw); } catch { continue; }
    for (const frag of [u.pathname, u.search, u.password, u.username]) if (frag.length > 1 && frag !== "/") out = out.split(frag).join("***");
    for (const seg of u.pathname.split("/")) if (seg.length >= 4) out = out.split(seg).join("***");
  }
  return out;
}

/**
 * read a secret file: on mainnet it must be owned by the current user, not readable by group / others (0600 or tighter) and (macOS) carry no extended ACL; elsewhere a problem only warns.
 * Returns the text. Never echoes content. `acl` overrides the ACL probe (default: `ls -led` on darwin, none elsewhere; none when a fake `fsx` is given).
 */
export function readSecretFile(path: string, o: { cluster: LeanCluster; what: string; warn?: (l: string) => void; fsx?: FsLike; acl?: (p: string) => boolean }): string {
  const x = o.fsx ?? fs;
  // resolve symlinks (and any relative / option-like name) FIRST: owner, mode, ACL probe and the read all act on the same absolute target
  const shown = path;
  let rp = path;
  if (x.realpathSync || !o.fsx) { try { rp = (x.realpathSync ?? fs.realpathSync)(path); } catch { throw new Error(`${o.what}: cannot read ${shown}`); } }
  path = rp;
  let st: fs.Stats;
  try { st = x.statSync(path); } catch { throw new Error(`${o.what}: cannot read ${path}`); }
  if (!st.isFile()) throw new Error(`${o.what}: ${path} is not a regular file`);
  const problem = (msg: string) => { if (o.cluster === "mainnet") throw new Error(msg); o.warn?.(`WARNING ${msg}`); };
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid !== null && st.uid !== uid) problem(`${o.what}: ${path} is owned by uid ${st.uid}, not the current user (uid ${uid}); the key file must be yours`);
  if (st.mode & 0o077) problem(`${o.what}: ${path} has mode ${(st.mode & 0o777).toString(8)}; it must be 0600 (chmod 600)`);
  const probe = o.acl ?? (o.fsx || process.platform !== "darwin" ? null : darwinHasAcl);
  if (probe) {
    let acl: boolean | null = null;
    try { acl = probe(path); } catch { /* cannot tell */ }
    if (acl === null) problem(`${o.what}: cannot check ${path} for an extended ACL (ls -led failed)`);
    else if (acl) problem(`${o.what}: ${path} has an extended ACL (ls -le shows it); remove it (chmod -N) so only the owner can read the key`);
  }
  try { return x.readFileSync(path, "utf8"); } catch { throw new Error(`${o.what}: cannot read ${path}`); }
}

/** a Solana keypair file (JSON array of 64 bytes). A bad file reports its path and the problem, never a byte of it (a JSON.parse error message quotes the input). */
export function loadKeypairFile(path: string, o: { cluster: LeanCluster; what: string; warn?: (l: string) => void; fsx?: FsLike; acl?: (p: string) => boolean }): Keypair {
  const text = readSecretFile(path, o);
  let arr: unknown;
  try { arr = JSON.parse(text); } catch { throw new Error(`${o.what}: ${path} is not a JSON keypair file`); }
  if (!Array.isArray(arr) || arr.length !== 64 || arr.some((b) => !Number.isInteger(b) || b < 0 || b > 255)) throw new Error(`${o.what}: ${path} is not a 64-byte keypair array`);
  try { return Keypair.fromSecretKey(Uint8Array.from(arr as number[])); } catch { throw new Error(`${o.what}: ${path} is not a valid keypair`); }
}

/** the Hermes key: PYTH_KEY wins; else the first line of HERMES_KEY_FILE (0600 on mainnet). Returns the env the keeper should use (PYTH_KEY set). */
export function withHermesKey(env: Readonly<Record<string, string | undefined>>, cluster: LeanCluster, warn?: (l: string) => void, fsx?: FsLike): Record<string, string | undefined> {
  // the keeper sends the key to HERMES_URL in a header, so this holds on every cluster, not only on mainnet
  const url = env.HERMES_URL?.trim();
  if (url) assertHermesUrl(url, "");
  if (env.PYTH_KEY?.trim() || !env.HERMES_KEY_FILE?.trim()) return { ...env };
  const key = readSecretFile(env.HERMES_KEY_FILE.trim(), { cluster, what: "HERMES_KEY_FILE", ...(warn ? { warn } : {}), ...(fsx ? { fsx } : {}) }).split("\n")[0].trim();
  if (!key) throw new Error("HERMES_KEY_FILE is empty");
  return { ...env, PYTH_KEY: key };
}
