/**
 * lean/kit/kit.ts — one-command devnet keeper kit so any stranger with a devnet wallet can keep Percolator launch markets alive.
 *
 * Stays beside src/lean/saver/* (reuses Saver, Helper, Outsider, Lanes, Purse unmodified):
 *   - Rule (a) secrets: never prints or stores what the user typed; keys come only from an existing valid 0600 keypair file
 *     or the kit's own default file; wrong values give a fixed sentence without echoing them; node addresses print as host only;
 *     node answers are never printed, only their kind (HTTP/RPC code, timeout, network error); no filename from CLI except an existing one.
 *   - Rule (b) cluster: devnet genesis hash is checked at startup (before touching any key), before every send, within a minute,
 *     and after every change of node; non-devnet stops the keeper immediately with no key used.
 *   - Rule (c) purse: stops sending below the stated 1-hour floor (ceiling / 24) and treats an unread balance as unfunded;
 *     enforces the stated daily ceiling as a hard rolling-24h sum over all fees, ATA rent, starts, and restarts persisted in a file.
 *   - Rule (d) one key, one keeper: acquires an exclusive per-key lock; a second copy says so and stops; atomic key creation avoids EEXIST races.
 *   - Rule (e) onboarding: step 1 (--init or empty-wallet default run) ends by itself; every README command works from any empty folder.
 */
import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  VersionedTransaction,
} from "@solana/web3.js";
import { writeHealthSnapshot } from "../../cross-cluster/health-file.ts";
import { dryRunDecision } from "../../dry-run-switch.ts";
import { GENESIS_HASH, parseFallbackUrls, redactText } from "../../rpc-failover.ts";
import { maskSecrets } from "../vendor/percolator-cli/lean/index.js";
import { lsShowsAcl } from "../mainnet-guard.ts";
import { keeperSockets } from "../rpc.ts";
import { loadRewriteConfig, type RewriteConfig } from "../rewrite/config.js";
import { Helper } from "../saver/helper.js";
import { Lanes } from "../saver/lanes.js";
import { pinsOf, type Part } from "../saver/main.ts";
import { realClock, type Clock } from "../saver/nodes.js";
import { Bench, Outsider } from "../saver/outsider.js";
import { Purse, REAL } from "../saver/purse.js";
import { Saver, factsOf } from "../saver/saver.js";

export const DEVNET_GENESIS = GENESIS_HASH.devnet;
export const MAINNET_GENESIS = GENESIS_HASH.mainnet;
export const DEFAULT_DEVNET_RPC = "https://api.devnet.solana.com";
export const DEFAULT_RPM = 60;
export const DEFAULT_FEE_DAY_SOL = 1;
export const DEFAULT_WARN_SOL = 0.5;
export const DEFAULT_CRIT_SOL = 0.1;
export const DEFAULT_PURSE_LOW_SOL = 0.05;
/** Measured lowest transaction fee in docs/lean-saver.md (~5,000 lamports base + ~300 priority). */
export const LOWEST_TX_SOL = 0.0000053;
/** Solana rent-exempt minimum for a 165-byte SPL Token associated token account. */
export const ATA_RENT_LAMPORTS = 2_039_280;
const ASSOCIATED_TOKEN_PROGRAM_ID_STR = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const COMPUTE_BUDGET_PROGRAM_ID_STR = ComputeBudgetProgram.programId.toBase58();
const SYSTEM_PROGRAM_ID_STR = SystemProgram.programId.toBase58();
const BASE_SIG_FEE_LAMPORTS = 5_000;
const MIN_FLOOR_LAMPORTS = 10_000;
const DAY_MS = 86_400_000;
const GENESIS_CHECK_INTERVAL_MS = 60_000;
const HANG_MS = 15_000;
const MAX_MANIFEST_BYTES = 1_000_000;
const SHIPPED_MANIFEST_URL = new URL("./devnet-launch.json", import.meta.url);

export type Env = Readonly<Record<string, string | undefined>>;

export class KitRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KitRefusalError";
  }
}

export class KitOperationalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KitOperationalError";
  }
}

export interface KitOptions {
  role: Part;
  live: boolean;
  dryForcedBy: string | null;
  ignoredLiveEnv: boolean;
  rpcUrls: string[];
  keyPath: string;
  keyFromUser: boolean;
  manifestSource: string | null;
  manifestFromUser: boolean;
  rpm: number;
  feeDaySol: number;
  warnSol: number;
  critSol: number;
  healthFile: string | null;
  healthFromUser: boolean;
  durationSec: number | null;
  watchKeys: PublicKey[];
  explainOnly: boolean;
  initOnly: boolean;
  rpcPrompt: boolean;
  helpOnly: boolean;
  homeDir: string;
}

export interface CostEstimate {
  role: Part;
  typicalSolPerDay: number;
  baseCeilingSolPerDay: number;
  priorityCapSolPerDay: number;
  totalCeilingSolPerDay: number;
  floorSol: number;
  floorLamports: number;
  txPerDayCeiling: number;
  earnsSolPerDay: 0;
}

export interface PurseAssessment {
  level: "ok" | "low" | "critical" | "empty" | "unread";
  messages: string[];
}

export interface TxCostBreakdown {
  total: number;
  base: number;
  priority: number;
  extraPriority: number;
  rent: number;
}

export const KEY_PATH_REFUSAL =
  "Pass a file path to an existing Solana keypair .json file, never a secret key, seed phrase, or token.";
export const KEY_PERMS_REFUSAL =
  "Key file must be owned by you with mode 0600 (chmod 600) and no extended ACL.";
const HEALTH_PATH_REFUSAL =
  "Pass an existing file path to --health, or omit the path to use the default health file.";
const RPC_FILE_REFUSAL =
  "RPC file not found, unreadable, or contains an invalid devnet RPC URL.";
const MANIFEST_FILE_REFUSAL =
  "--manifest: manifest file not found, unreadable, or invalid devnet manifest.";
const SECRET_JSON_ARRAY_RE = /\[\s*\d+(?:\s*,\s*\d+){31,}\s*\]/g;
const SECRET_HEX_128_RE = /\b(?:0x)?[0-9a-fA-F]{128}\b/g;
const SECRET_B58_64_RE = /\b[1-9A-HJ-NP-Za-km-z]{80,100}\b/g;
const SECRET_B64_64_RE = /(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/]{86}==(?![A-Za-z0-9+/=_-])/g;

const ALLOWLISTED_NET_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "CERT_HAS_EXPIRED",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

export function expandHomePath(raw: string, homeDir = os.homedir()): string {
  if (raw === "~") return homeDir;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(homeDir, raw.slice(2));
  }
  return raw;
}

export function defaultStateDir(homeDir = os.homedir()): string {
  return path.join(homeDir, ".percolator-keeper");
}

export function defaultKeyPath(homeDir = os.homedir()): string {
  return path.join(defaultStateDir(homeDir), "devnet-keypair.json");
}

export function defaultRpcFilePath(homeDir = os.homedir()): string {
  return path.join(defaultStateDir(homeDir), "rpc-urls.txt");
}

export function defaultHealthFilePath(homeDir = os.homedir()): string {
  return path.join(defaultStateDir(homeDir), "health.json");
}

/** Format a URL as host only (never scheme, userinfo, path, query, or fragment). Never throws. */
export function hostOnly(raw: string): string {
  try {
    const u = new URL(raw);
    return u.host || "<node>";
  } catch {
    return "<node>";
  }
}

/** Alias kept for backwards compatibility; returns host only per Rule (a). */
export function maskUrlStrict(raw: string): string {
  return hostOnly(raw);
}

/** Collect any URLs passed on argv or via kit/RPC env vars so defense-in-depth scrubbing can strip them. */
export function collectSensitiveUrls(argv: readonly string[], env: Env = process.env): string[] {
  const found: string[] = [];
  const pushFromText = (raw: string | undefined) => {
    if (!raw) return;
    for (const part of raw.split(",")) {
      const t = part.trim();
      if (/^(?:https?|wss?):\/\//i.test(t)) found.push(t);
    }
  };
  for (const arg of argv) {
    const eq = arg.indexOf("=");
    if (eq > 0 && arg.startsWith("--")) {
      pushFromText(arg.slice(eq + 1));
    } else {
      pushFromText(arg);
    }
  }
  for (const k of [
    "KEEPER_RPC_URL",
    "LEAN_RPC_URL",
    "LEAN_RPC_FALLBACKS",
    "KEEPER_MANIFEST",
    "LEAN_MANIFEST",
    "LEAN_STACK_MANIFEST",
  ] as const) {
    pushFromText(env[k]);
  }
  return found;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Defense-in-depth scrubber: strips URL secrets (case-insensitively), replaces URLs with host only, masks raw key patterns. */
export function scrubKitLine(line: string, knownUrls: readonly string[] = []): string {
  let out = redactText(line, knownUrls, true);
  for (const raw of knownUrls) {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      continue;
    }
    const stripToken = (tok: string) => {
      if (!tok || tok.length < 3) return;
      out = out.replace(new RegExp(escapeRegExp(tok), "gi"), "***");
      try {
        const decoded = decodeURIComponent(tok);
        if (decoded && decoded !== tok && decoded.length >= 3) {
          out = out.replace(new RegExp(escapeRegExp(decoded), "gi"), "***");
        }
      } catch {
        // Ignore malformed percent-encoding.
      }
    };
    for (const frag of [u.pathname, u.search, u.password, u.username, u.hash.slice(1)]) {
      if (frag.length > 1 && frag !== "/") stripToken(frag);
    }
    for (const seg of u.pathname.split("/")) {
      if (seg.length >= 3) stripToken(seg);
    }
    for (const [k, val] of u.searchParams.entries()) {
      if (val.length >= 3) stripToken(val);
      if (val === "" && k.length >= 3) stripToken(k);
    }
  }
  out = maskSecrets(out);
  out = out.replace(/\b(?:https?|wss?):\/\/[^\s"'<>),]+/gi, (m) => hostOnly(m));
  out = out
    .replace(SECRET_JSON_ARRAY_RE, "[***]")
    .replace(SECRET_HEX_128_RE, "***")
    .replace(SECRET_B58_64_RE, "***")
    .replace(SECRET_B64_64_RE, "***");
  return out;
}

/** Classify any error thrown by a node or RPC transport strictly to its kind (never printing node answer text). */
export function classifyNodeError(err: unknown): string {
  if (err instanceof KitRefusalError || err instanceof KitOperationalError) {
    return err.message;
  }
  const obj = err as { name?: unknown; code?: unknown; message?: unknown; cause?: { code?: unknown; name?: unknown } } | null;
  const name = typeof obj?.name === "string" ? obj.name : "";
  const causeName = typeof obj?.cause?.name === "string" ? obj.cause.name : "";
  if (name === "TimeoutError" || name === "AbortError" || causeName === "TimeoutError" || causeName === "AbortError") {
    return "node timeout";
  }
  const msg = typeof obj?.message === "string" ? obj.message : "";
  if (msg === "node timeout" || msg === "node network error" || msg === "node invalid response" || /^node network error \([A-Z0-9_]+\)$/.test(msg)) {
    return msg;
  }
  if (/^HTTP \d{3}(?: redirect)?$/.test(msg)) {
    return msg;
  }
  // Safe sanitized RPC error from makeSafeFetch
  if (/^RPC error -?\d+(?: \((?:InstructionError \[\d+, (?:\{"Custom":\d+\}|"ProgramError")\]|already been processed|blockhash not found|insufficient funds|AccountNotFound)\))?$/.test(msg)) {
    return msg;
  }
  // web3.js wraps HTTP status like "403 Forbidden: HTTP 403" or "failed to ...: 403 : HTTP 403"
  const httpMatch = /\bHTTP (\d{3})\b/.exec(msg) ?? /\b(4\d\d|5\d\d|3\d\d)\s*:/.exec(msg);
  if (httpMatch) {
    return `HTTP ${httpMatch[1]}`;
  }
  // Safe sanitized RPC error wrapped by web3.js ("failed to ...: RPC error -32002 (...)")
  const rpcSafeMatch = /(RPC error -?\d+(?: \((?:InstructionError \[\d+, (?:\{"Custom":\d+\}|"ProgramError")\]|already been processed|blockhash not found|insufficient funds|AccountNotFound)\))?)/.exec(msg);
  if (rpcSafeMatch) {
    return rpcSafeMatch[1];
  }
  // Raw numeric JSON-RPC error code property on error object
  if (typeof obj?.code === "number" && Number.isInteger(obj.code)) {
    return `RPC error ${obj.code}`;
  }
  const netCode = typeof obj?.cause?.code === "string" ? obj.cause.code : typeof obj?.code === "string" ? obj.code : null;
  if (netCode && ALLOWLISTED_NET_CODES.has(netCode)) {
    return `node network error (${netCode})`;
  }
  if (/timeout|timed out|aborted/i.test(msg)) {
    return "node timeout";
  }
  if (/fetch failed|network|socket|ECONN|ENOTFOUND/i.test(msg)) {
    return "node network error";
  }
  return "node invalid response";
}

/** Classify any error escaping to the CLI top-level so user input, paths, and node answers can never leak. */
export function classifyCliError(err: unknown): string {
  if (err instanceof KitRefusalError || err instanceof KitOperationalError) {
    return err.message;
  }
  const obj = err as { code?: unknown } | null;
  const code = typeof obj?.code === "string" && /^[A-Z0-9_]{2,32}$/.test(obj.code) ? obj.code : null;
  return code ? `unexpected error (${code})` : "unexpected error";
}

function checkDarwinAcl(realPath: string): boolean {
  if (process.platform !== "darwin") return false;
  try {
    const out = execFileSync("/bin/ls", ["-led", "--", realPath], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return lsShowsAcl(out);
  } catch {
    return true;
  }
}

/** Strictly verify an existing key file's ownership, 0600 permissions, ACL, and 64-byte Solana keypair JSON without ever echoing path or contents. */
function loadExistingKeypairStrict(rawPath: string, homeDir = os.homedir()): { keypair: Keypair; path: string } {
  if (!rawPath || /[\r\n\t\0]/.test(rawPath)) {
    throw new KitRefusalError(KEY_PATH_REFUSAL);
  }
  const expanded = expandHomePath(rawPath.trim(), homeDir);
  if (!expanded) throw new KitRefusalError(KEY_PATH_REFUSAL);

  let resolved: string;
  let st: fs.Stats;
  try {
    resolved = fs.realpathSync(path.resolve(expanded));
    st = fs.statSync(resolved);
  } catch {
    throw new KitRefusalError(KEY_PATH_REFUSAL);
  }
  if (!st.isFile()) {
    throw new KitRefusalError(KEY_PATH_REFUSAL);
  }

  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid !== null && st.uid !== uid) {
    throw new KitRefusalError(KEY_PERMS_REFUSAL);
  }
  if (st.mode & 0o077) {
    throw new KitRefusalError(KEY_PERMS_REFUSAL);
  }
  if (checkDarwinAcl(resolved)) {
    throw new KitRefusalError(KEY_PERMS_REFUSAL);
  }

  let text: string;
  try {
    text = fs.readFileSync(resolved, "utf8");
  } catch {
    throw new KitRefusalError(KEY_PATH_REFUSAL);
  }
  let arr: unknown;
  try {
    arr = JSON.parse(text);
  } catch {
    throw new KitRefusalError(KEY_PATH_REFUSAL);
  }
  if (!Array.isArray(arr) || arr.length !== 64 || arr.some((b) => !Number.isInteger(b) || b < 0 || b > 255)) {
    throw new KitRefusalError(KEY_PATH_REFUSAL);
  }
  try {
    const keypair = Keypair.fromSecretKey(Uint8Array.from(arr as number[]));
    return { keypair, path: resolved };
  } catch {
    throw new KitRefusalError(KEY_PATH_REFUSAL);
  }
}

/** Reject anything that is not a valid Solana keypair .json file path, with one fixed sentence that never repeats what was typed. */
export function assertKeyPathNotInlineSecret(
  raw: string,
  _label?: string,
  homeDir = os.homedir(),
  opts: { mustExist?: boolean } = {},
): string {
  if (/[\r\n\t\0"'`]/.test(raw)) {
    throw new KitRefusalError(KEY_PATH_REFUSAL);
  }
  const trimmed = raw.trim();
  if (!trimmed) throw new KitRefusalError(KEY_PATH_REFUSAL);
  if (
    trimmed.startsWith("-") ||
    /[\[\]{},=+]/.test(trimmed) ||
    trimmed.includes("://") ||
    !/\.json$/i.test(trimmed)
  ) {
    throw new KitRefusalError(KEY_PATH_REFUSAL);
  }
  const expanded = expandHomePath(trimmed, homeDir);
  if (opts.mustExist) {
    return loadExistingKeypairStrict(expanded, homeDir).path;
  }
  const base = path.basename(expanded);
  const stem = base.replace(/\.json$/i, "");
  if (
    !stem ||
    /\s/.test(stem) ||
    /^(?:0x)?[0-9a-fA-F]{32,}$/.test(stem) ||
    /^[1-9A-HJ-NP-Za-km-z]{32,}$/.test(stem) ||
    /^[A-Za-z0-9_-]{32,}$/.test(stem)
  ) {
    throw new KitRefusalError(KEY_PATH_REFUSAL);
  }
  return expanded;
}

/** Verify a user-supplied file path already exists as a regular file, never echoing the path. */
function assertExistingRegularFile(raw: string, homeDir: string, refusalMessage: string): string {
  if (!raw || /[\r\n\t\0]/.test(raw)) {
    throw new KitRefusalError(refusalMessage);
  }
  const trimmed = raw.trim();
  if (!trimmed) throw new KitRefusalError(refusalMessage);
  const expanded = expandHomePath(trimmed, homeDir);
  try {
    const resolved = fs.realpathSync(path.resolve(expanded));
    const st = fs.statSync(resolved);
    if (!st.isFile()) throw new KitRefusalError(refusalMessage);
    return resolved;
  } catch (err) {
    if (err instanceof KitRefusalError) throw err;
    throw new KitRefusalError(refusalMessage);
  }
}

/** This kit runs on devnet only. Mainnet is refused unconditionally, even if CONFIRM_MAINNET=yes. */
export function assertDevnetCluster(raw: string | undefined, source: string): void {
  if (raw === undefined || raw.trim() === "") return;
  const v = raw.trim().toLowerCase();
  if (v === "devnet") return;
  if (v === "mainnet" || v === "mainnet-beta") {
    throw new KitRefusalError(
      `REFUSED (${source}): mainnet is not allowed. This keeper kit runs on Solana devnet only.`,
    );
  }
  throw new KitRefusalError(
    `REFUSED (${source}): unsupported cluster. This keeper kit runs on Solana devnet only.`,
  );
}

const isLoopbackHost = (host: string): boolean =>
  host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";

/** Validate an RPC URL and refuse non-loopback plain http:// or any URL targeting mainnet before making a network call. Never echoes the URL. */
export function assertDevnetRpcUrl(raw: string, label: string): string {
  const trimmed = raw.trim();
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new KitRefusalError(`${label}: not a valid URL (value withheld)`);
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopbackHost(u.hostname))) {
    throw new KitRefusalError(
      `REFUSED (${label}): RPC URL must use https:// (plain http:// is allowed for localhost/127.0.0.1 only).`,
    );
  }
  const target = `${u.hostname}${u.pathname}${u.search}`.toLowerCase();
  if (/(^|[.\-_/?&=])mainnet(-beta)?([.\-_/?&=]|$)/.test(target)) {
    throw new KitRefusalError(
      `REFUSED (${label}): endpoint looks like Solana mainnet. This keeper kit runs on devnet only.`,
    );
  }
  return trimmed;
}

/** Parse devnet RPC URLs from an existing file (one per line, # comments allowed). Never echoes path or contents. */
export function readRpcUrlsFromFile(filePath: string, homeDir = os.homedir()): string[] {
  const resolved = assertExistingRegularFile(filePath, homeDir, RPC_FILE_REFUSAL);
  let text: string;
  try {
    text = fs.readFileSync(resolved, "utf8");
  } catch {
    throw new KitRefusalError(RPC_FILE_REFUSAL);
  }
  const urls: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    for (const part of trimmed.split(",")) {
      const p = part.trim();
      if (!p) continue;
      urls.push(assertDevnetRpcUrl(p, "RPC file"));
    }
  }
  if (!urls.length) {
    throw new KitRefusalError(RPC_FILE_REFUSAL);
  }
  return dedupeUrls(urls);
}

function parseNum(raw: string, name: string, lo: number, hi: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < lo || n > hi) {
    throw new KitRefusalError(`${name} must be a number from ${lo} to ${hi}`);
  }
  return n;
}

function dedupeUrls(urls: readonly string[]): string[] {
  const key = (raw: string) => {
    const u = new URL(raw);
    return `${u.host}${u.pathname.replace(/\/+$/, "")}${u.search}`;
  };
  return urls.filter((u, i, all) => all.findIndex((x) => key(x) === key(u)) === i);
}

const KNOWN_CLI_FLAGS = new Set([
  "-h",
  "--help",
  "--explain",
  "--init",
  "--rpc-prompt",
  "--rpc-file",
  "--live",
  "--dry-run",
  "--dry",
  "--saver",
  "--helper",
  "--outsider",
  "--role",
  "--rpc",
  "--key",
  "--manifest",
  "--rpm",
  "--fee-day",
  "--warn-sol",
  "--crit-sol",
  "--health",
  "--duration",
  "--watch",
  "--cluster",
]);

function unknownOptionError(): KitRefusalError {
  return new KitRefusalError("Unknown option. Run with --help to see available options.");
}

export function parseKitArgs(
  argv: readonly string[],
  env: Env = process.env,
  homeDir = os.homedir(),
): KitOptions {
  assertDevnetCluster(env.LEAN_CLUSTER, "LEAN_CLUSTER");
  assertDevnetCluster(env.KEEPER_CLUSTER, "KEEPER_CLUSTER");

  let roleRaw = env.KEEPER_ROLE?.trim() || env.LEAN_KEEPER?.trim() || "saver";
  let liveFlag = false;
  let dryFlag = false;
  const cliRpcs: string[] = [];
  let rpcFileRaw: string | null = env.KEEPER_RPC_FILE?.trim() || null;
  let keyRaw =
    (env.KEEPER_KEYPAIR === "" ? undefined : env.KEEPER_KEYPAIR) ??
    (env.LEAN_KEYPAIR === "" ? undefined : env.LEAN_KEYPAIR);
  let sawKeyFlag = false;
  let manifestSource: string | null =
    env.KEEPER_MANIFEST?.trim() || env.LEAN_STACK_MANIFEST?.trim() || env.LEAN_MANIFEST?.trim() || null;
  let manifestFromUser = manifestSource !== null;
  let rpm = env.LEAN_RPC_PER_MIN?.trim()
    ? parseNum(env.LEAN_RPC_PER_MIN.trim(), "LEAN_RPC_PER_MIN", 10, 6_000)
    : DEFAULT_RPM;
  let feeDaySol = env.LEAN_FEE_DAY_SOL?.trim()
    ? parseNum(env.LEAN_FEE_DAY_SOL.trim(), "LEAN_FEE_DAY_SOL", 0, 10)
    : DEFAULT_FEE_DAY_SOL;
  let warnSol = env.LEAN_PAYER_WARN_SOL?.trim()
    ? parseNum(env.LEAN_PAYER_WARN_SOL.trim(), "LEAN_PAYER_WARN_SOL", 0, 1_000)
    : DEFAULT_WARN_SOL;
  let critSol = env.LEAN_PAYER_CRIT_SOL?.trim()
    ? parseNum(env.LEAN_PAYER_CRIT_SOL.trim(), "LEAN_PAYER_CRIT_SOL", 0, 1_000)
    : DEFAULT_CRIT_SOL;
  let healthFileRaw: string | null = env.LEAN_HEALTH_FILE?.trim() || null;
  let healthDefault = false;
  let durationSec: number | null = null;
  let explainOnly = false;
  let initOnly = false;
  let rpcPrompt = false;
  let helpOnly = false;
  const watchKeyStrings: string[] = (env.LEAN_WATCH_KEYS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      helpOnly = true;
      continue;
    }
    if (arg === "--explain") {
      explainOnly = true;
      continue;
    }
    if (arg === "--init") {
      initOnly = true;
      continue;
    }
    if (arg === "--rpc-prompt") {
      rpcPrompt = true;
      continue;
    }
    if (arg === "--live") {
      liveFlag = true;
      continue;
    }
    if (arg === "--dry-run" || arg === "--dry") {
      dryFlag = true;
      continue;
    }
    if (arg === "--saver") {
      roleRaw = "saver";
      continue;
    }
    if (arg === "--helper") {
      roleRaw = "helper";
      continue;
    }
    if (arg === "--outsider") {
      roleRaw = "outsider";
      continue;
    }

    if (!arg.startsWith("--")) {
      if (sawKeyFlag) throw new KitRefusalError(KEY_PATH_REFUSAL);
      throw new KitRefusalError("Unexpected argument. Run with --help to see available options.");
    }

    const eq = arg.indexOf("=");
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    const inlineVal = eq >= 0 ? arg.slice(eq + 1) : undefined;

    const takeVal = (): string => {
      if (inlineVal !== undefined) return inlineVal;
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("-")) throw new KitRefusalError(`${flag} requires a value`);
      i++;
      return v;
    };

    if (flag === "--key") {
      sawKeyFlag = true;
      let val: string;
      if (inlineVal !== undefined) {
        val = inlineVal;
      } else {
        const next = argv[i + 1];
        if (next === undefined || KNOWN_CLI_FLAGS.has(next)) {
          throw new KitRefusalError(KEY_PATH_REFUSAL);
        }
        i++;
        val = next;
      }
      // Rule (a): user-supplied key MUST already exist, be 0600, and parse as a valid 64-byte Solana keypair.
      keyRaw = loadExistingKeypairStrict(val, homeDir).path;
    } else if (flag === "--role") {
      roleRaw = takeVal();
    } else if (flag === "--rpc") {
      cliRpcs.push(...takeVal().split(",").map((s) => s.trim()).filter(Boolean));
    } else if (flag === "--rpc-file") {
      rpcFileRaw = takeVal().trim();
    } else if (flag === "--manifest") {
      manifestSource = takeVal().trim();
      manifestFromUser = true;
    } else if (flag === "--rpm") {
      rpm = parseNum(takeVal(), "--rpm", 10, 6_000);
    } else if (flag === "--fee-day") {
      feeDaySol = parseNum(takeVal(), "--fee-day", 0, 10);
    } else if (flag === "--warn-sol") {
      warnSol = parseNum(takeVal(), "--warn-sol", 0, 1_000);
    } else if (flag === "--crit-sol") {
      critSol = parseNum(takeVal(), "--crit-sol", 0, 1_000);
    } else if (flag === "--health") {
      if (inlineVal !== undefined) {
        if (inlineVal.trim() === "" || inlineVal.trim() === "default") {
          healthDefault = true;
          healthFileRaw = null;
        } else {
          healthDefault = false;
          healthFileRaw = inlineVal.trim();
        }
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("-")) {
          healthDefault = true;
          healthFileRaw = null;
        } else {
          i++;
          healthDefault = false;
          healthFileRaw = next.trim();
        }
      }
    } else if (flag === "--duration") {
      durationSec = parseNum(takeVal(), "--duration", 1, 86_400);
    } else if (flag === "--watch") {
      watchKeyStrings.push(...takeVal().split(",").map((s) => s.trim()).filter(Boolean));
    } else if (flag === "--cluster") {
      assertDevnetCluster(takeVal(), "--cluster");
    } else {
      throw unknownOptionError();
    }
  }

  const role = roleRaw.trim().toLowerCase();
  if (role !== "saver" && role !== "helper" && role !== "outsider") {
    throw new KitRefusalError("--role must be saver, helper, or outsider");
  }

  if (critSol > warnSol) {
    throw new KitRefusalError("--crit-sol cannot be greater than --warn-sol");
  }

  // Validate keypair immediately if provided via env var (Rule (a): must already exist, 0600, valid keypair).
  const keyFromUser = keyRaw !== undefined;
  const keyPath = keyFromUser ? loadExistingKeypairStrict(keyRaw!, homeDir).path : defaultKeyPath(homeDir);

  // Resolve RPC URLs: --rpc > --rpc-file/KEEPER_RPC_FILE > KEEPER_RPC_URL/LEAN_RPC_URL > default ~/.percolator-keeper/rpc-urls.txt > public devnet
  let rpcUrls: string[];
  if (cliRpcs.length) {
    rpcUrls = dedupeUrls(
      cliRpcs.map((u, idx) => assertDevnetRpcUrl(u, idx === 0 ? "primary RPC" : `fallback RPC #${idx}`)),
    );
  } else if (rpcFileRaw !== null) {
    rpcUrls = readRpcUrlsFromFile(rpcFileRaw, homeDir);
  } else if (env.KEEPER_RPC_URL?.trim() || env.LEAN_RPC_URL?.trim()) {
    const envPrimary = (env.KEEPER_RPC_URL?.trim() || env.LEAN_RPC_URL?.trim())!;
    let envFallbacks: string[];
    try {
      envFallbacks = parseFallbackUrls(env.LEAN_RPC_FALLBACKS, []);
    } catch {
      throw new KitRefusalError("LEAN_RPC_FALLBACKS contains an invalid devnet RPC URL.");
    }
    rpcUrls = dedupeUrls(
      [envPrimary, ...envFallbacks].map((u, idx) =>
        assertDevnetRpcUrl(u, idx === 0 ? "primary RPC" : `fallback RPC #${idx}`),
      ),
    );
  } else if (fs.existsSync(defaultRpcFilePath(homeDir))) {
    rpcUrls = readRpcUrlsFromFile(defaultRpcFilePath(homeDir), homeDir);
  } else {
    rpcUrls = [DEFAULT_DEVNET_RPC];
  }

  // Rule (a): no filename from CLI except an existing one.
  if (manifestSource !== null) {
    if (/^https?:\/\//i.test(manifestSource)) {
      let u: URL;
      try {
        u = new URL(manifestSource);
      } catch {
        throw new KitRefusalError("--manifest: invalid URL");
      }
      if (u.protocol !== "https:" && !isLoopbackHost(u.hostname)) {
        throw new KitRefusalError("REFUSED (--manifest): remote manifest URL must use https://");
      }
    } else {
      manifestSource = assertExistingRegularFile(manifestSource, homeDir, MANIFEST_FILE_REFUSAL);
    }
  }

  let healthFile: string | null = null;
  let healthFromUser = false;
  if (healthFileRaw !== null) {
    healthFile = assertExistingRegularFile(healthFileRaw, homeDir, HEALTH_PATH_REFUSAL);
    healthFromUser = true;
  } else if (healthDefault) {
    healthFile = defaultHealthFilePath(homeDir);
    healthFromUser = false;
  }

  const watchKeys = watchKeyStrings.map((k) => {
    try {
      return new PublicKey(k);
    } catch {
      throw new KitRefusalError("--watch: invalid Solana public key");
    }
  });

  // Dry-run is always the default. Even LEAN_LIVE=1 in env does not enable sending; --live is required, and DRY_RUN / --dry-run always wins.
  const drySwitch = dryRunDecision(env, argv);
  const dryForcedBy = dryFlag ? "--dry-run" : drySwitch.dryRun ? "DRY_RUN/KEEPER_DRY_RUN" : null;
  const live = liveFlag && !dryForcedBy && role !== "outsider";
  const ignoredLiveEnv = !liveFlag && env.LEAN_LIVE === "1";

  return {
    role,
    live,
    dryForcedBy,
    ignoredLiveEnv,
    rpcUrls,
    keyPath,
    keyFromUser,
    manifestSource,
    manifestFromUser,
    rpm,
    feeDaySol,
    warnSol,
    critSol,
    healthFile,
    healthFromUser,
    durationSec,
    watchKeys,
    explainOnly,
    initOnly,
    rpcPrompt,
    helpOnly,
    homeDir,
  };
}

/** Validate that a manifest is strictly for Solana devnet launch (rewrite-v1) and refuses mainnet or invalid settings without echoing any field values. */
export function assertDevnetManifest(manifest: any, sourceLabel: string): { cfg: RewriteConfig; genesis: string } {
  const safeLabel = /^(?:https?|wss?):\/\//i.test(sourceLabel)
    ? hostOnly(sourceLabel)
    : sourceLabel === "shipped devnet-launch.json"
      ? sourceLabel
      : "manifest";
  if (!manifest || typeof manifest !== "object") {
    throw new KitRefusalError(`REFUSED (${safeLabel}): manifest must be a JSON object`);
  }
  const cluster = String(manifest.network ?? manifest.cluster ?? "").trim().toLowerCase();
  if (cluster === "mainnet" || cluster === "mainnet-beta") {
    throw new KitRefusalError(`REFUSED (${safeLabel}): manifest is for mainnet. This keeper kit runs on devnet only.`);
  }
  if (cluster !== "devnet") {
    throw new KitRefusalError(`REFUSED (${safeLabel}): manifest cluster must be devnet.`);
  }
  const genesis = manifest.genesisHash;
  if (typeof genesis !== "string" || !genesis.trim()) {
    throw new KitRefusalError(`REFUSED (${safeLabel}): manifest must include devnet genesisHash`);
  }
  if (genesis === MAINNET_GENESIS) {
    throw new KitRefusalError(`REFUSED (${safeLabel}): manifest carries Solana mainnet genesisHash`);
  }
  if (genesis !== DEVNET_GENESIS) {
    throw new KitRefusalError(`REFUSED (${safeLabel}): manifest genesisHash does not match Solana devnet`);
  }
  try {
    const cfg = loadRewriteConfig(manifest, {});
    pinsOf(cfg);
    return { cfg, genesis };
  } catch {
    throw new KitRefusalError(
      `REFUSED (${safeLabel}): manifest is missing required devnet launch fields or has an invalid address`,
    );
  }
}

/** Load shipped public devnet launch manifest, an existing local JSON file, or fetch a public HTTPS manifest (host-only label, kind-only errors). */
export async function loadKitManifest(
  source: string | null,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ manifest: any; label: string }> {
  if (!source) {
    const raw = fs.readFileSync(SHIPPED_MANIFEST_URL, "utf8");
    const manifest = JSON.parse(raw);
    assertDevnetManifest(manifest, "shipped devnet-launch.json");
    return { manifest, label: "shipped devnet-launch.json" };
  }

  if (/^https?:\/\//i.test(source)) {
    let u: URL;
    try {
      u = new URL(source);
    } catch {
      throw new KitRefusalError("--manifest: invalid URL");
    }
    if (u.protocol !== "https:" && !isLoopbackHost(u.hostname)) {
      throw new KitRefusalError("REFUSED (--manifest): remote manifest URL must use https://");
    }
    const safeHost = hostOnly(source);
    let res: Response;
    try {
      res = await fetchImpl(source, { signal: AbortSignal.timeout(10_000), redirect: "manual" });
    } catch (err) {
      throw new KitRefusalError(`--manifest: failed to fetch ${safeHost} (${classifyNodeError(err)})`);
    }
    if (res.status >= 300 && res.status < 400) {
      void res.body?.cancel().catch(() => undefined);
      throw new KitRefusalError(`--manifest: refused redirect from ${safeHost} (HTTP ${res.status})`);
    }
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      throw new KitRefusalError(`--manifest: failed to fetch ${safeHost} (HTTP ${res.status})`);
    }
    const text = await res.text();
    if (text.length > MAX_MANIFEST_BYTES) {
      throw new KitRefusalError(`--manifest: response from ${safeHost} exceeds ${MAX_MANIFEST_BYTES} bytes`);
    }
    let manifest: any;
    try {
      manifest = JSON.parse(text);
    } catch {
      throw new KitRefusalError(`--manifest: ${safeHost} did not return valid JSON`);
    }
    assertDevnetManifest(manifest, safeHost);
    return { manifest, label: `remote manifest (${safeHost})` };
  }

  const resolved = assertExistingRegularFile(source, os.homedir(), MANIFEST_FILE_REFUSAL);
  let text: string;
  try {
    text = fs.readFileSync(resolved, "utf8");
  } catch {
    throw new KitRefusalError(MANIFEST_FILE_REFUSAL);
  }
  let manifest: any;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw new KitRefusalError("--manifest: manifest file is not valid JSON");
  }
  assertDevnetManifest(manifest, "manifest");
  return { manifest, label: "custom manifest file" };
}

/**
 * Load an existing 0600 devnet keypair file, or atomically create a new 0600 one when `allowCreate` is true (default key file).
 * Never prints or echoes secret bytes or user-typed paths; handles concurrent creation races without EEXIST crashes.
 */
export function ensureDevnetKeypair(
  keyPath: string,
  opts: { warn?: (line: string) => void; homeDir?: string; allowCreate?: boolean } = {},
): { keypair: Keypair; path: string; created: boolean } {
  const allowCreate = opts.allowCreate ?? true;
  if (!allowCreate) {
    const loaded = loadExistingKeypairStrict(keyPath, opts.homeDir);
    return { keypair: loaded.keypair, path: loaded.path, created: false };
  }

  const safePath = assertKeyPathNotInlineSecret(keyPath, "keeper keypair", opts.homeDir);
  const resolved = path.resolve(safePath);

  if (fs.existsSync(resolved)) {
    const loaded = loadExistingKeypairStrict(resolved, opts.homeDir);
    return { keypair: loaded.keypair, path: loaded.path, created: false };
  }

  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keypair = Keypair.generate();
  const payload = JSON.stringify(Array.from(keypair.secretKey)) + "\n";
  const tmp = path.join(dir, `.devnet-keypair.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
  try {
    fs.writeFileSync(tmp, payload, { mode: 0o600, flag: "wx" });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // Best-effort on non-POSIX filesystems.
    }
    try {
      fs.linkSync(tmp, resolved);
      fs.unlinkSync(tmp);
      return { keypair, path: resolved, created: true };
    } catch (err: any) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
      if (err && err.code === "EEXIST") {
        // Another racing process won creation atomically; load the winner's complete file cleanly.
        const loaded = loadExistingKeypairStrict(resolved, opts.homeDir);
        return { keypair: loaded.keypair, path: loaded.path, created: false };
      }
      throw new KitOperationalError("could not create default keypair file");
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    if (err instanceof KitRefusalError || err instanceof KitOperationalError) throw err;
    throw new KitOperationalError("could not create default keypair file");
  }
}

/** Verify a live RPC connection is Solana devnet and explicitly refuse mainnet before any work begins. Never echoes returned non-devnet text. */
export async function assertDevnetGenesis(
  conn: Pick<Connection, "getGenesisHash">,
  label: string,
): Promise<string> {
  const genesis = await conn.getGenesisHash();
  if (genesis === MAINNET_GENESIS) {
    throw new KitRefusalError(
      `REFUSED (${label}): RPC returned Solana mainnet-beta genesis. This keeper kit runs on devnet only.`,
    );
  }
  if (genesis !== DEVNET_GENESIS) {
    throw new KitRefusalError(
      `REFUSED (${label}): RPC is not Solana devnet.`,
    );
  }
  return genesis;
}

/** Structural dry-run guard: makes sending a transaction impossible in dry-run mode. */
export function dryGuardConnection(conn: Connection): Connection {
  const blocked = new Set<PropertyKey>(["sendRawTransaction", "sendTransaction", "sendEncodedTransaction"]);
  return new Proxy(conn, {
    get(target: any, prop: PropertyKey) {
      if (blocked.has(prop)) {
        return async () => {
          throw new KitRefusalError("DRY RUN GUARD: refused to send transaction (dry run sends nothing)");
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Inspect serialized Solana transaction wire bytes to compute exact fees + ATA/system rent lamports before sending. */
export function estimateTxCostLamports(raw: Uint8Array | Buffer): TxCostBreakdown {
  const buf = Buffer.from(raw);
  let numSigs = 1;
  let instructions: Array<{ programId: string; data: Buffer }> = [];

  try {
    const legacy = Transaction.from(buf);
    numSigs = Math.max(1, legacy.signatures.length);
    instructions = legacy.instructions.map((ix) => ({
      programId: ix.programId.toBase58(),
      data: Buffer.from(ix.data),
    }));
  } catch {
    try {
      const vtx = VersionedTransaction.deserialize(buf);
      numSigs = Math.max(1, vtx.signatures.length);
      const keys = vtx.message.staticAccountKeys;
      instructions = vtx.message.compiledInstructions.map((ix) => ({
        programId: keys[ix.programIdIndex]?.toBase58() ?? "",
        data: Buffer.from(ix.data),
      }));
    } catch {
      throw new KitRefusalError("REFUSED (insufficient funds): could not inspect transaction cost before send");
    }
  }

  let cuLimit: number | null = null;
  let cuPriceMicroLamports = 0;
  let nonBudgetCount = 0;
  let rent = 0;

  for (const ix of instructions) {
    if (ix.programId === COMPUTE_BUDGET_PROGRAM_ID_STR) {
      if (ix.data.length >= 5 && ix.data[0] === 2) {
        cuLimit = ix.data.readUInt32LE(1);
      } else if (ix.data.length >= 9 && ix.data[0] === 3) {
        const price = Number(ix.data.readBigUInt64LE(1));
        if (Number.isFinite(price) && price >= 0) cuPriceMicroLamports = price;
      }
      continue;
    }
    nonBudgetCount++;
    if (ix.programId === ASSOCIATED_TOKEN_PROGRAM_ID_STR) {
      rent += ATA_RENT_LAMPORTS;
    } else if (ix.programId === SYSTEM_PROGRAM_ID_STR && ix.data.length >= 12) {
      const disc = ix.data.readUInt32LE(0);
      if (disc === 0 || disc === 2) {
        const lamports = Number(ix.data.readBigUInt64LE(4));
        if (Number.isFinite(lamports) && lamports > 0) rent += lamports;
      }
    }
  }

  const effectiveCu = cuLimit ?? Math.min(1_400_000, Math.max(200_000, nonBudgetCount * 200_000));
  const base = numSigs * BASE_SIG_FEE_LAMPORTS;
  const priority = Math.ceil((effectiveCu * cuPriceMicroLamports) / 1_000_000);
  const extraPriority = cuPriceMicroLamports > 5_000 ? Math.ceil((effectiveCu * (cuPriceMicroLamports - 5_000)) / 1_000_000) : 0;
  return {
    total: base + priority + rent,
    base,
    priority,
    extraPriority,
    rent,
  };
}

interface SpendEntry {
  ts: number;
  total: number;
  priority: number;
  rent: number;
}

/**
 * Rolling 24-hour hard spend ledger persisted to a 0600 file.
 * Sums every lamport paid (base fees, priority fees, ATA/system rent) across all starts and restarts.
 */
export class SpendLedger {
  private entries: SpendEntry[] = [];

  constructor(
    readonly filePath: string,
    readonly dailyCeilingLamports: number,
    readonly priorityCeilingLamports: number,
    private readonly nowFn: () => number = () => Date.now(),
  ) {
    this.load();
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.entries = [];
        return;
      }
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (parsed && Array.isArray(parsed.entries)) {
        this.entries = parsed.entries.filter(
          (e: any) =>
            e &&
            typeof e.ts === "number" &&
            Number.isFinite(e.ts) &&
            typeof e.total === "number" &&
            Number.isFinite(e.total) &&
            e.total >= 0,
        ).map((e: any) => ({
          ts: e.ts,
          total: Math.round(e.total),
          priority: typeof e.priority === "number" && Number.isFinite(e.priority) && e.priority >= 0 ? Math.round(e.priority) : 0,
          rent: typeof e.rent === "number" && Number.isFinite(e.rent) && e.rent >= 0 ? Math.round(e.rent) : 0,
        }));
      }
    } catch {
      this.entries = [];
    }
    this.prune(this.nowFn());
  }

  private prune(now: number): void {
    const cutoff = now - DAY_MS;
    this.entries = this.entries.filter((e) => e.ts >= cutoff);
  }

  private save(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries: this.entries }) + "\n", { mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // ignore on non-POSIX
    }
    fs.renameSync(tmp, this.filePath);
  }

  spent24h(now = this.nowFn()): { total: number; priority: number; rent: number } {
    this.prune(now);
    let total = 0;
    let priority = 0;
    let rent = 0;
    for (const e of this.entries) {
      total += e.total;
      priority += e.priority;
      rent += e.rent;
    }
    return { total, priority, rent };
  }

  remainingTotal24h(now = this.nowFn()): number {
    return Math.max(0, this.dailyCeilingLamports - this.spent24h(now).total);
  }

  remainingPriority24h(now = this.nowFn()): number {
    return Math.max(0, this.priorityCeilingLamports - this.spent24h(now).priority);
  }

  /** Atomically check and record spend before a send. Returns false (without recording) if it would exceed the hard 24h ceiling. */
  trySpend(cost: { total: number; priority?: number; extraPriority?: number; rent?: number }, now = this.nowFn()): boolean {
    const total = Math.max(0, Math.ceil(cost.total));
    const priority = Math.max(0, Math.ceil(cost.extraPriority ?? cost.priority ?? 0));
    const rent = Math.max(0, Math.ceil(cost.rent ?? 0));
    const used = this.spent24h(now);
    if (used.total + total > this.dailyCeilingLamports) {
      return false;
    }
    if (priority > 0 && used.priority + priority > this.priorityCeilingLamports) {
      return false;
    }
    const bucketTs = Math.floor(now / 1_000) * 1_000;
    const last = this.entries[this.entries.length - 1];
    if (last && last.ts === bucketTs) {
      last.total += total;
      last.priority += priority;
      last.rent += rent;
    } else {
      this.entries.push({ ts: bucketTs, total, priority, rent });
    }
    this.save();
    return true;
  }

  /** Reserve priority-fee budget above the lowest fee without double-counting base fee; enforces hard priority ceiling across restarts. */
  tryReservePriority(extraLamports: number, now = this.nowFn()): boolean {
    const extra = Math.max(0, Math.ceil(extraLamports));
    if (extra === 0) return true;
    const used = this.spent24h(now);
    if (used.priority + extra > this.priorityCeilingLamports) return false;
    if (used.total + extra > this.dailyCeilingLamports) return false;
    return true;
  }
}

/**
 * Purse-compatible priority budget wrapper backed by SpendLedger so restarts never add +0.25 SOL pre-fill
 * and rolling-24h priority spend never exceeds feeDaySol.
 */
export class PersistentPurse extends Purse {
  private readonly inner: Purse;
  private readonly dayCap: number;
  private readonly ledger: SpendLedger;
  private readonly nowFn: () => number;

  constructor(dayLamports: number, clock: Pick<Clock, "now">, ledger: SpendLedger, nowFn: () => number = () => Date.now()) {
    super(dayLamports, clock);
    this.inner = new Purse(dayLamports, clock);
    this.dayCap = dayLamports;
    this.ledger = ledger;
    this.nowFn = nowFn;
  }

  override get half(): number {
    return this.dayCap / 4;
  }

  override get left(): number {
    return Math.min(this.inner.left, this.ledger.remainingPriority24h(this.nowFn()), this.ledger.remainingTotal24h(this.nowFn()));
  }

  override take(cost: number, stake: bigint): boolean {
    const now = this.nowFn();
    if (!this.ledger.tryReservePriority(cost, now)) return false;
    // Respect Purse's stake-protected half while capping against persistent remaining 24h budget.
    const rem = this.left;
    const keptFloor = Math.min(this.half, this.half * Math.max(0, 1 - Number(stake) / Number(REAL)));
    if (cost > rem - Math.min(rem, keptFloor) && stake < REAL && cost > rem) return false;
    if (cost > rem) return false;
    return this.inner.take(cost, stake);
  }
}

// Per-process active lock registry so concurrent in-process callers on the same key are also refused.
const activeKeyLocks = new Set<string>();

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    if (err && err.code === "EPERM") return true;
    return false;
  }
}

/** Acquire an exclusive per-key lockfile (one key, one keeper). Reclaims stale locks from dead PIDs; refuses live holders cleanly. */
export function acquireKeyLock(resolvedKeyPath: string, pubkey: string, role: Part): { release: () => void; lockPath: string } {
  const refusal = (pid?: number) =>
    new KitRefusalError(
      `REFUSED: another keeper${pid ? ` (pid ${pid})` : ""} is already running with wallet ${pubkey}. One key, one keeper — stop the first copy before starting another.`,
    );

  if (activeKeyLocks.has(pubkey)) {
    throw refusal(process.pid);
  }

  const dir = path.dirname(resolvedKeyPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dir, `.percolator-keeper-${pubkey}.lock`);
  const token = crypto.randomBytes(12).toString("hex");
  const payload = JSON.stringify({ pid: process.pid, token, role, startedAt: new Date().toISOString() }) + "\n";

  let acquired = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, payload);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err: any) {
      if (!err || err.code !== "EEXIST") {
        throw new KitOperationalError("could not acquire wallet lock");
      }
      // Inspect existing lockfile; retry briefly if a racing process just created it and hasn't flushed yet.
      let holderPid: number | null = null;
      let mtimeMs = Date.now();
      try {
        const st = fs.statSync(lockPath);
        mtimeMs = st.mtimeMs;
        const raw = fs.readFileSync(lockPath, "utf8");
        if (raw.trim()) {
          const parsed = JSON.parse(raw);
          if (typeof parsed?.pid === "number") holderPid = parsed.pid;
        }
      } catch {
        // File may have been released or is mid-write.
      }

      if (holderPid !== null) {
        if (holderPid === process.pid) {
          if (activeKeyLocks.has(pubkey)) throw refusal(holderPid);
        } else if (isPidAlive(holderPid)) {
          throw refusal(holderPid);
        }
        // Stale lock from dead PID -> reclaim.
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Another process reclaimed it.
        }
        continue;
      }

      // Empty/unparseable lockfile: if brand new (< 2s), assume racing peer holds it -> refuse cleanly.
      if (Date.now() - mtimeMs < 2_000) {
        throw refusal();
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore
      }
    }
  }

  if (!acquired) {
    throw refusal();
  }

  activeKeyLocks.add(pubkey);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeKeyLocks.delete(pubkey);
    process.off("exit", release);
    try {
      const raw = fs.readFileSync(lockPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed?.token === token) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // Already gone or replaced.
    }
  };
  process.once("exit", release);
  return { release, lockPath };
}

/** Plain-numbers daily cost estimate matching measured values in docs/lean-saver.md, plus stated 1-hour floor (ceiling / 24). */
export function estimateDailyCost(input: {
  role: Part;
  nodeCount: number;
  rpm: number;
  feeDaySol: number;
}): CostEstimate {
  if (input.role === "outsider") {
    return {
      role: "outsider",
      typicalSolPerDay: 0,
      baseCeilingSolPerDay: 0,
      priorityCapSolPerDay: 0,
      totalCeilingSolPerDay: 0,
      floorSol: 0,
      floorLamports: 0,
      txPerDayCeiling: 0,
      earnsSolPerDay: 0,
    };
  }
  if (input.role === "helper") {
    const txPerDayCeiling = Math.round(input.rpm * 1_440);
    const baseCeilingSolPerDay = Number((txPerDayCeiling * 0.000005).toFixed(2));
    const floorLamports = Math.max(MIN_FLOOR_LAMPORTS, Math.ceil((baseCeilingSolPerDay * 1e9) / 24));
    const floorSol = Math.ceil(floorLamports / 1e5) / 1e4;
    return {
      role: "helper",
      typicalSolPerDay: Math.min(0.03, baseCeilingSolPerDay),
      baseCeilingSolPerDay,
      priorityCapSolPerDay: 0,
      totalCeilingSolPerDay: baseCeilingSolPerDay,
      floorSol,
      floorLamports,
      txPerDayCeiling,
      earnsSolPerDay: 0,
    };
  }
  // Saver: measured in docs/lean-saver.md — 4 active markets: 0.34 SOL/day (1 node), 0.64 SOL/day (3 nodes).
  const nodes = Math.max(1, input.nodeCount);
  const rawTypicalSolPerDay = Number((0.34 + (Math.min(nodes, 6) - 1) * 0.15).toFixed(2));
  const txPerDayCeiling = Math.round(nodes * input.rpm * 1_440);
  const baseCeilingSolPerDay = Number((txPerDayCeiling * LOWEST_TX_SOL).toFixed(2));
  const priorityCapSolPerDay = Number(input.feeDaySol.toFixed(2));
  const totalCeilingSolPerDay = Number((baseCeilingSolPerDay + priorityCapSolPerDay).toFixed(2));
  const floorLamports = Math.max(MIN_FLOOR_LAMPORTS, Math.ceil((totalCeilingSolPerDay * 1e9) / 24));
  const floorSol = Math.ceil(floorLamports / 1e5) / 1e4;
  return {
    role: "saver",
    typicalSolPerDay: Math.min(rawTypicalSolPerDay, totalCeilingSolPerDay),
    baseCeilingSolPerDay,
    priorityCapSolPerDay,
    totalCeilingSolPerDay,
    floorSol,
    floorLamports,
    txPerDayCeiling,
    earnsSolPerDay: 0,
  };
}

/** Check wallet balance and daily priority-fee purse and emit plain-English warnings when running low or unread. */
export function assessPurse(input: {
  role: Part;
  live: boolean;
  pubkey: string | null;
  balanceLamports: number | null;
  priorityPurseSol?: number | null;
  feeDaySol: number;
  nodeCount?: number;
  warnSol: number;
  critSol: number;
  floorSol?: number;
  purseLowSol?: number;
  typicalSolPerDay: number;
}): PurseAssessment {
  if (input.role === "outsider" || !input.pubkey) {
    return { level: "ok", messages: [] };
  }
  const messages: string[] = [];
  let level: PurseAssessment["level"] = "ok";

  if (input.balanceLamports === null) {
    level = "unread";
    messages.push(
      `PURSE UNREAD: could not read wallet ${input.pubkey} balance on devnet${input.live ? " — sending is paused until balance is confirmed above the floor" : ""}.`,
    );
  } else {
    const sol = input.balanceLamports / 1e9;
    const fundHint = `Top up on devnet: solana airdrop 2 ${input.pubkey} --url devnet (or faucet.solana.com)`;
    if (input.balanceLamports === 0) {
      level = "empty";
      messages.push(
        `PURSE EMPTY: wallet ${input.pubkey} has 0.000 SOL on devnet${input.live ? " — sending stopped until funded above the floor" : " (dry-run simulations need devnet SOL to pass fee checks; nothing is sent)"}. ${fundHint}`,
      );
    } else if (sol < input.critSol) {
      level = "critical";
      const floorNote =
        input.floorSol !== undefined && sol < input.floorSol
          ? ` (below ${input.floorSol.toFixed(4)} SOL floor; sending stopped)`
          : "";
      messages.push(
        `PURSE CRITICAL: wallet ${input.pubkey} has only ${sol.toFixed(3)} SOL left (below ${input.critSol} SOL)${floorNote}. ${fundHint}`,
      );
    } else if (input.floorSol !== undefined && sol < input.floorSol) {
      level = "critical";
      messages.push(
        `PURSE BELOW FLOOR: wallet ${input.pubkey} has ${sol.toFixed(4)} SOL left (below ${input.floorSol.toFixed(4)} SOL 1-hour floor; sending stopped). ${fundHint}`,
      );
    } else if (sol < input.warnSol) {
      level = "low";
      const days = input.typicalSolPerDay > 0 ? sol / input.typicalSolPerDay : 0;
      const runway = days > 0 ? `, about ${days.toFixed(1)} day(s) at typical use` : "";
      messages.push(
        `PURSE LOW: wallet ${input.pubkey} has ${sol.toFixed(3)} SOL left (below ${input.warnSol} SOL${runway}). ${fundHint}`,
      );
    }
  }

  const nodeCount = Math.max(1, input.nodeCount ?? 1);
  const startPurseSol = input.feeDaySol / nodeCount / 4;
  const purseLowSol =
    input.purseLowSol !== undefined
      ? input.purseLowSol
      : Math.min(DEFAULT_PURSE_LOW_SOL, startPurseSol * 0.5);
  if (
    input.role === "saver" &&
    input.feeDaySol > 0 &&
    input.priorityPurseSol !== undefined &&
    input.priorityPurseSol !== null &&
    input.priorityPurseSol < purseLowSol
  ) {
    if (level === "ok") level = "low";
    messages.push(
      `PRIORITY PURSE LOW: ${input.priorityPurseSol.toFixed(4)} SOL left in today's priority-fee purse (cap ${input.feeDaySol} SOL/day); extra priority fees pause and transactions fall back to the lowest fee until it refills.`,
    );
  }

  return { level, messages };
}

export function roleDescription(role: Part): string {
  if (role === "saver") {
    return "Reads live devnet markets, moves stale mark prices toward the feed, closes seats below maintenance margin, and unwinds winners when a pool hits its stop. Permissionless — any devnet wallet works.";
  }
  if (role === "helper") {
    return "Posts first prices for new markets, refreshes idle markets, fills owner-requested closes, distributes market fees, and cleans up ended markets. Permissionless.";
  }
  return "Read-only monitor. Sends no transactions and needs no key. Reports whether active keepers are keeping every devnet market healthy.";
}

export function formatPlainSummary(input: {
  opts: KitOptions;
  manifestLabel: string;
  pins: ReturnType<typeof pinsOf>;
  pubkey: string | null;
  keyPath: string | null;
  keyCreated: boolean;
  keyState?: "created" | "existing" | "will-create";
  balanceLamports: number | null;
  cost: CostEstimate;
}): string[] {
  const { opts, pins, cost } = input;
  const modeLine =
    opts.role === "outsider"
      ? "READ-ONLY (sends nothing)"
      : opts.live
        ? "LIVE ON DEVNET (signs and sends transactions)"
        : `DRY RUN (simulates only — signs and sends NOTHING${opts.dryForcedBy ? `; forced by ${opts.dryForcedBy}` : ""})`;

  const lines = [
    "=== Percolator Devnet Keeper Kit ===",
    `Role:     ${opts.role} — ${roleDescription(opts.role)}`,
    `Mode:     ${modeLine}`,
    `Cluster:  Solana devnet ONLY (mainnet is refused).`,
    `Settings: ${input.manifestLabel} | dex ${pins.dex.toBase58()} | controller ${pins.riskController.toBase58()} | relay ${pins.feedRelay.toBase58()}`,
    `RPC:      ${opts.rpcUrls.length} node(s) @ ${opts.rpm} req/min/node (${opts.rpcUrls.map((u) => hostOnly(u)).join(", ")})`,
  ];

  if (input.pubkey && input.keyPath) {
    const bal =
      input.balanceLamports === null
        ? "unread"
        : `${(input.balanceLamports / 1e9).toFixed(4)} SOL on devnet`;
    const keyStatus =
      input.keyState === "will-create"
        ? "will be created with mode 0600 on first run"
        : input.keyCreated || input.keyState === "created"
          ? "created with mode 0600"
          : "existing file";
    // Rule (a): never print user-typed key path; show kit default path or fixed label for custom files.
    const shownKeyPath = opts.keyFromUser ? "custom keypair file" : input.keyPath;
    lines.push(
      `Wallet:   ${input.pubkey} (${bal})`,
      `Key file: ${shownKeyPath} (${keyStatus}; secret key is never printed)`,
    );
  } else {
    lines.push("Wallet:   none (outsider is read-only)");
  }

  if (cost.role === "outsider") {
    lines.push("Cost:     0 SOL/day (read-only; sends nothing).");
  } else if (cost.role === "helper") {
    lines.push(
      `Cost:     ~${cost.typicalSolPerDay.toFixed(2)} devnet SOL/day typical (lowest fee only, ~0.000005 SOL/tx; hard daily ceiling ${cost.totalCeilingSolPerDay.toFixed(2)} SOL/day including fees and ATA rent).`,
    );
  } else {
    lines.push(
      `Cost:     ~${cost.typicalSolPerDay.toFixed(2)} devnet SOL/day typical across 4 active markets (~0.0000053 SOL/tx lowest fee); hard daily ceiling ~${cost.baseCeilingSolPerDay.toFixed(2)} base + ${cost.priorityCapSolPerDay.toFixed(2)} priority cap = ${cost.totalCeilingSolPerDay.toFixed(2)} SOL/day max (persisted across restarts).`,
    );
  }

  lines.push(
    "Earns:    0 SOL/day (nothing — devnet programs pay no keeper bounty; trading fees go to the protocol, creator, buffer, and pool).",
    `Purse:    stops sending below ${cost.floorSol.toFixed(4)} SOL floor (1h at ceiling) or if unread; warns below ${opts.warnSol} SOL, critical below ${opts.critSol} SOL${opts.role === "saver" ? `, priority-fee cap ${opts.feeDaySol} SOL/day` : ""}.`,
  );

  if (opts.ignoredLiveEnv) {
    lines.push("Notice:   LEAN_LIVE=1 in the environment is ignored by keeper-kit; pass --live explicitly to send transactions.");
  }

  return lines;
}

export function formatUsage(): string {
  return [
    "Usage: percolator-keeper [options]",
    "",
    "Runs a permissionless Percolator keeper on Solana devnet (dry-run by default).",
    "",
    "Options (both --flag value and --flag=value are supported):",
    "  --init                 Create/show devnet wallet, print cost/floor and funding command, then exit",
    "  --live                 Sign and send transactions on devnet (requires funded wallet >= floor; default: dry run)",
    "  --dry-run              Force dry run (always overrides --live)",
    "  --role <name>          saver (default) | helper | outsider",
    "  --rpc-prompt           Prompt for devnet https:// RPC URLs and save mode 0600 to ~/.percolator-keeper/rpc-urls.txt",
    "  --rpc-file <file>      Read devnet https:// RPC URLs from an existing file (one per line)",
    "  --key <file>           Path to an existing 0600 Solana keypair .json file (~ expanded; default auto-created)",
    "  --manifest <file|url>  Existing devnet manifest file (~ expanded) or https:// URL (default: shipped devnet launch)",
    "  --rpm <n>              Max RPC requests/min per node (default: 60; 120-240 for private RPC)",
    "  --fee-day <sol>        Max extra priority fees per day in SOL (default: 1)",
    "  --warn-sol <sol>       Low wallet balance warning threshold in SOL (default: 0.5)",
    "  --crit-sol <sol>       Critical wallet balance alert threshold in SOL (default: 0.1)",
    "  --health [file]        Write periodic JSON health snapshot (default ~/.percolator-keeper/health.json or existing file)",
    "  --duration <seconds>   Stop cleanly after N seconds (useful for smoke tests / dry runs)",
    "  --watch <pubkey>       Extra key(s) for --role outsider to watch (repeatable or comma-separated)",
    "  --explain              Print plain-words summary of what it does, costs, and earns, then exit",
    "  -h, --help             Show this help",
  ].join("\n");
}

function sanitizeJsonRpcItem(item: any): any {
  if (!item || typeof item !== "object") return item;
  const out = { ...item };

  if (out.error !== undefined && out.error !== null) {
    const code = Number.isInteger(out.error.code) ? out.error.code : -32000;
    const rawMsg = typeof out.error.message === "string" ? out.error.message : "";
    const ie = out.error.data?.err?.InstructionError;
    let safeMsg = `RPC error ${code}`;
    if (Array.isArray(ie) && Number.isInteger(ie[0])) {
      const custom = ie[1] && typeof ie[1] === "object" && Number.isInteger(ie[1].Custom) ? ie[1].Custom : null;
      safeMsg =
        custom !== null
          ? `RPC error ${code} (InstructionError [${ie[0]}, {"Custom":${custom}}])`
          : `RPC error ${code} (InstructionError [${ie[0]}, "ProgramError"])`;
    } else if (/already been processed/i.test(rawMsg)) {
      safeMsg = `RPC error ${code} (already been processed)`;
    } else if (/blockhash not found/i.test(rawMsg)) {
      safeMsg = `RPC error ${code} (blockhash not found)`;
    } else if (/insufficient (?:lamports|funds)|InsufficientFundsFor(?:Rent|Fee)|Attempt to debit/i.test(rawMsg)) {
      safeMsg = `RPC error ${code} (insufficient funds)`;
    } else if (/AccountNotFound/i.test(rawMsg)) {
      safeMsg = `RPC error ${code} (AccountNotFound)`;
    }
    out.error = { code, message: safeMsg };
  }

  // Sanitize simulateTransaction value.err and value.logs so no node text can leak.
  if (out.result && typeof out.result === "object" && out.result.value && typeof out.result.value === "object") {
    const val = { ...out.result.value };
    if ("err" in val && val.err !== null && val.err !== undefined) {
      const ie = val.err?.InstructionError;
      if (Array.isArray(ie) && Number.isInteger(ie[0])) {
        const custom = ie[1] && typeof ie[1] === "object" && Number.isInteger(ie[1].Custom) ? ie[1].Custom : null;
        val.err = custom !== null ? { InstructionError: [ie[0], { Custom: custom }] } : { InstructionError: [ie[0], "ProgramError"] };
      } else {
        val.err = "SimulationError";
      }
    }
    if (Array.isArray(val.logs)) {
      const safeLogs: string[] = [];
      for (const l of val.logs) {
        if (typeof l !== "string") continue;
        const m = /custom program error: 0x([0-9a-f]{1,8})/i.exec(l);
        if (m) safeLogs.push(`custom program error: 0x${m[1]}`);
      }
      val.logs = safeLogs;
    }
    out.result = { ...out.result, value: val };
  }

  return out;
}

/**
 * Sanitizing RPC fetch wrapper:
 * - Refuses HTTP redirects (redirect: "manual") so a 307 redirect never reaches mainnet.
 * - Discards all non-2xx response bodies, returning strictly `HTTP <status>`.
 * - Strips all JSON-RPC error text/data and simulation log text, keeping only numeric codes and fixed allowlisted Solana states.
 * - Classifies all network/timeout exceptions to fixed kind strings.
 */
function makeSafeFetch(rawFetch: typeof fetch): typeof fetch {
  return (async (input: any, init: any) => {
    let res: Response;
    try {
      res = await rawFetch(input, {
        ...init,
        redirect: "manual",
        signal: AbortSignal.timeout(HANG_MS),
      });
    } catch (err) {
      throw new Error(classifyNodeError(err));
    }

    if (res.status >= 300 && res.status < 400) {
      void res.body?.cancel().catch(() => undefined);
      return new Response(`HTTP ${res.status} redirect`, {
        status: res.status,
        headers: { "content-type": "text/plain" },
      });
    }

    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      return new Response(`HTTP ${res.status}`, {
        status: res.status,
        headers: { "content-type": "text/plain" },
      });
    }

    let rawText: string;
    try {
      rawText = await res.text();
    } catch (err) {
      throw new Error(classifyNodeError(err));
    }

    let parsed: any;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return new Response("node invalid response", {
        status: 502,
        headers: { "content-type": "text/plain" },
      });
    }

    const sanitized = Array.isArray(parsed) ? parsed.map(sanitizeJsonRpcItem) : sanitizeJsonRpcItem(parsed);
    return new Response(JSON.stringify(sanitized), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

function makeConnection(url: string, env: Env): Connection {
  const u = new URL(url);
  const raw = isLoopbackHost(u.hostname) ? globalThis.fetch : keeperSockets(env).fetch;
  return new Connection(url, {
    commitment: "confirmed",
    disableRetryOnRateLimit: true,
    fetch: makeSafeFetch(raw as typeof fetch),
  });
}

export interface ClusterGuardState {
  activeNodeIdx: number | null;
  halted: boolean;
  haltReason: string | null;
  onHalt: (reason: string) => void;
  genesisCheckMs: number;
  now: () => number;
}

export interface PurseSendGate {
  live: boolean;
  pubkey: string | null;
  balanceLamports: number | null;
  spentSinceBalanceRead: number;
  floorLamports: number;
  floorSol: number;
  ceilingSol: number;
  ledger: SpendLedger | null;
  pausedReason: string | null;
  logOnce: (key: string, msg: string) => void;
}

/**
 * Per-node Connection proxy enforcing:
 *   - Rule (b) cluster: re-asks getGenesisHash before every send, before getLatestBlockhash, within genesisCheckMs (default 60s),
 *     after every change of node, and after any RPC error; non-devnet halts immediately and uses no key.
 *   - Rule (c) purse: blocks sends when dry-run, when balance is unread (null) or below floor, or when daily SpendLedger ceiling is hit.
 *   - Rule (a) secrets: classifies any thrown node error strictly to its kind so web3.js StructError/body text never leaks.
 */
export function createKitGuardedConnection(
  rawConn: Connection,
  opts: {
    nodeIdx: number;
    host: string;
    initiallyVerified: boolean;
    cluster: ClusterGuardState;
    purseGate: PurseSendGate;
    log: (line: string) => void;
  },
): Connection {
  const { nodeIdx, host, cluster, purseGate, log } = opts;
  let lastVerifiedAt = opts.initiallyVerified ? cluster.now() : -Infinity;
  let dirty = !opts.initiallyVerified;
  let inflight: Promise<void> | null = null;
  const sendMethods = new Set<PropertyKey>(["sendRawTransaction", "sendTransaction", "sendEncodedTransaction"]);

  const verifyGenesis = async (force: boolean): Promise<void> => {
    if (cluster.halted) {
      throw new KitRefusalError(cluster.haltReason ?? "REFUSED: keeper stopped after cluster check failed");
    }
    const now = cluster.now();
    const nodeChanged = cluster.activeNodeIdx !== null && cluster.activeNodeIdx !== nodeIdx;
    const expired = now - lastVerifiedAt >= cluster.genesisCheckMs;
    if (!force && !dirty && !nodeChanged && !expired) {
      return;
    }
    const runCheck = async () => {
      let g: string;
      try {
        g = await rawConn.getGenesisHash();
      } catch (err) {
        dirty = true;
        throw new Error(classifyNodeError(err));
      }
      if (g !== DEVNET_GENESIS) {
        const reason =
          g === MAINNET_GENESIS
            ? `REFUSED (node ${host}): RPC returned Solana mainnet-beta genesis. Stopping keeper.`
            : `REFUSED (node ${host}): RPC is not Solana devnet. Stopping keeper.`;
        cluster.halted = true;
        cluster.haltReason = reason;
        log(`ALARM ${reason}`);
        cluster.onHalt(reason);
        throw new KitRefusalError(reason);
      }
      lastVerifiedAt = cluster.now();
      dirty = false;
      cluster.activeNodeIdx = nodeIdx;
    };
    if (force) {
      await runCheck();
      return;
    }
    if (!inflight) {
      inflight = runCheck().finally(() => {
        inflight = null;
      });
    }
    await inflight;
  };

  return new Proxy(rawConn, {
    get(target: any, prop: PropertyKey) {
      const value = target[prop];
      if (typeof value !== "function") return value;

      if (prop === "getGenesisHash") {
        return async (...args: any[]) => {
          try {
            return await value.apply(target, args);
          } catch (err) {
            dirty = true;
            throw new Error(classifyNodeError(err));
          }
        };
      }

      if (sendMethods.has(prop)) {
        return async (...args: any[]) => {
          if (!purseGate.live) {
            throw new KitRefusalError("DRY RUN GUARD: refused to send transaction (dry run sends nothing)");
          }
          // Rule (b): always verify devnet genesis right before every send.
          await verifyGenesis(true);

          // Rule (c): unread balance is not full; below stated floor stops sending.
          if (purseGate.balanceLamports === null) {
            purseGate.pausedReason = "unread";
            purseGate.logOnce(
              "pause:unread",
              `SENDING STOPPED: wallet balance could not be read (an unread balance is not treated as funded); waiting for confirmed balance above ${purseGate.floorSol.toFixed(4)} SOL.`,
            );
            throw new KitRefusalError("SENDING STOPPED (insufficient funds): wallet balance unread");
          }

          const rawTx = args[0];
          const txCost =
            rawTx instanceof Uint8Array || Buffer.isBuffer(rawTx)
              ? estimateTxCostLamports(rawTx)
              : { total: BASE_SIG_FEE_LAMPORTS, base: BASE_SIG_FEE_LAMPORTS, priority: 0, extraPriority: 0, rent: 0 };

          const effectiveBal = purseGate.balanceLamports - purseGate.spentSinceBalanceRead;
          if (effectiveBal < purseGate.floorLamports || effectiveBal < txCost.total) {
            purseGate.pausedReason = "floor";
            const hint = purseGate.pubkey ? ` Top up on devnet: solana airdrop 2 ${purseGate.pubkey} --url devnet` : "";
            purseGate.logOnce(
              "pause:floor",
              `SENDING STOPPED: wallet balance ${(Math.max(0, effectiveBal) / 1e9).toFixed(4)} SOL is below the ${purseGate.floorSol.toFixed(4)} SOL floor (1h at ${purseGate.ceilingSol.toFixed(2)} SOL/day ceiling).${hint}`,
            );
            throw new KitRefusalError("SENDING STOPPED (insufficient funds): wallet balance below floor");
          }

          // Rule (c): hard rolling-24h ceiling persisted across fees, rent, starts, restarts.
          if (purseGate.ledger && !purseGate.ledger.trySpend(txCost)) {
            purseGate.pausedReason = "ceiling";
            purseGate.logOnce(
              "pause:ceiling",
              `SENDING STOPPED: daily spend ceiling (${purseGate.ceilingSol.toFixed(2)} SOL/day) reached; sending paused until rolling 24h budget frees up.`,
            );
            throw new KitRefusalError("SENDING STOPPED (insufficient funds): daily spend ceiling reached");
          }

          purseGate.spentSinceBalanceRead += txCost.total;
          try {
            return await value.apply(target, args);
          } catch (err) {
            dirty = true;
            if (err instanceof KitRefusalError) throw err;
            throw new Error(classifyNodeError(err));
          }
        };
      }

      return async (...args: any[]) => {
        // Re-check before getLatestBlockhash too (right before Saver signs with payer) so key is never used on a flipped node.
        const force = prop === "getLatestBlockhash";
        await verifyGenesis(force);
        try {
          return await value.apply(target, args);
        } catch (err) {
          dirty = true;
          if (err instanceof KitRefusalError) throw err;
          throw new Error(classifyNodeError(err));
        }
      };
    },
  });
}

/** Interactive prompt to read devnet RPC URLs without shell history and save mode 0600 to ~/.percolator-keeper/rpc-urls.txt. */
export async function promptAndSaveRpcUrls(opts: {
  homeDir: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  log?: (line: string) => void;
}): Promise<{ filePath: string; urls: string[] }> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const log = opts.log ?? ((l: string) => console.log(l));

  output.write("Enter devnet https:// RPC URL(s), one per line (blank line to finish):\n");
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const rawLines: string[] = [];
  for await (const line of rl) {
    const t = line.trim();
    if (!t) break;
    rawLines.push(t);
  }
  rl.close();

  const parsed: string[] = [];
  for (const line of rawLines) {
    if (line.startsWith("#")) continue;
    for (const part of line.split(",")) {
      const p = part.trim();
      if (!p) continue;
      parsed.push(assertDevnetRpcUrl(p, "RPC prompt"));
    }
  }
  if (!parsed.length) {
    throw new KitRefusalError("No devnet RPC URL entered.");
  }
  const urls = dedupeUrls(parsed);
  const filePath = defaultRpcFilePath(opts.homeDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, urls.join("\n") + "\n", { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // ignore on non-POSIX
  }
  fs.renameSync(tmp, filePath);
  log(`Saved ${urls.length} devnet RPC node(s) (mode 0600): ${urls.map((u) => hostOnly(u)).join(", ")}`);
  return { filePath, urls };
}

export interface RunResult {
  role: Part;
  live: boolean;
  pubkey: string | null;
  keyPath: string | null;
  keyCreated: boolean;
  balanceLamports: number | null;
  health: Record<string, unknown>;
}

async function readBalanceAny(
  conns: readonly Pick<Connection, "getBalance">[],
  pubkey: PublicKey,
): Promise<number | null> {
  for (const conn of conns) {
    try {
      return await conn.getBalance(pubkey, "confirmed");
    } catch (err) {
      if (err instanceof KitRefusalError) throw err;
      // Try next RPC node.
    }
  }
  return null;
}

/** Run the devnet keeper kit end-to-end. Safe by default (dry run sends nothing; mainnet always refused). */
export async function runKeeperKit(
  opts: KitOptions,
  deps: {
    env?: Env;
    log?: (line: string) => void;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    heartbeatMs?: number;
    genesisCheckMs?: number;
    createConnection?: (url: string) => Connection;
    stdin?: NodeJS.ReadableStream;
    stdout?: NodeJS.WritableStream;
    now?: () => number;
  } = {},
): Promise<RunResult> {
  const knownUrls = [
    ...opts.rpcUrls,
    ...(opts.manifestSource && /^https?:\/\//i.test(opts.manifestSource) ? [opts.manifestSource] : []),
  ];
  try {
    return await runKeeperKitInner(opts, deps, knownUrls);
  } catch (err) {
    if (err instanceof KitRefusalError) {
      throw new KitRefusalError(scrubKitLine(err.message, knownUrls));
    }
    if (err instanceof KitOperationalError) {
      throw new KitOperationalError(scrubKitLine(err.message, knownUrls));
    }
    throw new KitOperationalError(classifyNodeError(err));
  }
}

async function runKeeperKitInner(
  opts: KitOptions,
  deps: {
    env?: Env;
    log?: (line: string) => void;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    heartbeatMs?: number;
    genesisCheckMs?: number;
    createConnection?: (url: string) => Connection;
    stdin?: NodeJS.ReadableStream;
    stdout?: NodeJS.WritableStream;
    now?: () => number;
  },
  knownUrls: readonly string[],
): Promise<RunResult> {
  const env = deps.env ?? process.env;
  const rawLog = deps.log ?? ((line: string) => console.log(`${new Date().toISOString()} ${line}`));
  const log = (line: string) => rawLog(scrubKitLine(line, knownUrls));
  const nowFn = deps.now ?? (() => Date.now());

  // 0. Interactive RPC prompt saves mode 0600 file and exits cleanly.
  if (opts.rpcPrompt) {
    await promptAndSaveRpcUrls({
      homeDir: opts.homeDir,
      input: deps.stdin,
      output: deps.stdout,
      log,
    });
    return {
      role: opts.role,
      live: false,
      pubkey: null,
      keyPath: null,
      keyCreated: false,
      balanceLamports: null,
      health: { rpcPromptSaved: true },
    };
  }

  // 1. Load & validate devnet manifest (shipped, existing local file, or https URL).
  const { manifest, label: manifestLabel } = await loadKitManifest(opts.manifestSource, deps.fetchImpl);
  const cfg = loadRewriteConfig(manifest, {
    LEAN_RPC_PER_MIN: String(opts.rpm),
  });
  const pins = pinsOf(cfg);
  const cost = estimateDailyCost({
    role: opts.role,
    nodeCount: opts.rpcUrls.length,
    rpm: opts.rpm,
    feeDaySol: opts.feeDaySol,
  });

  if (opts.explainOnly) {
    const resolvedKey = opts.role === "outsider" ? null : path.resolve(expandHomePath(opts.keyPath, opts.homeDir));
    let keyExists = false;
    if (resolvedKey !== null && fs.existsSync(resolvedKey)) {
      if (!fs.statSync(resolvedKey).isFile()) {
        throw new KitRefusalError(KEY_PATH_REFUSAL);
      }
      keyExists = true;
    }
    const lines = formatPlainSummary({
      opts,
      manifestLabel,
      pins,
      pubkey: opts.role === "outsider" ? null : "(loaded or created at start)",
      keyPath: resolvedKey,
      keyCreated: false,
      keyState: keyExists ? "existing" : "will-create",
      balanceLamports: null,
      cost,
    });
    for (const l of lines) log(l);
    return {
      role: opts.role,
      live: opts.live,
      pubkey: null,
      keyPath: opts.keyFromUser ? null : resolvedKey,
      keyCreated: false,
      balanceLamports: null,
      health: { explained: true },
    };
  }

  // 2. Probe all RPC nodes in parallel BEFORE touching any key: refuse immediately if ANY node returns non-devnet genesis.
  const buildConn = deps.createConnection ?? ((u: string) => makeConnection(u, env));
  const rawConns = opts.rpcUrls.map((u) => buildConn(u));
  const probeResults = await Promise.all(
    rawConns.map(async (conn, i) => {
      const label = `RPC node ${i + 1} (${hostOnly(opts.rpcUrls[i])})`;
      try {
        await assertDevnetGenesis(conn, label);
        return { idx: i, ok: true as const, refusal: null as KitRefusalError | null, kind: "" };
      } catch (err) {
        if (err instanceof KitRefusalError) {
          return { idx: i, ok: false as const, refusal: err, kind: "" };
        }
        return { idx: i, ok: false as const, refusal: null, kind: classifyNodeError(err) };
      }
    }),
  );

  const genesisRefusal = probeResults.find((r) => r.refusal)?.refusal;
  if (genesisRefusal) throw genesisRefusal;

  const healthyIndices = probeResults.filter((r) => r.ok).map((r) => r.idx);
  const unhealthyIndices = probeResults.filter((r) => !r.ok).map((r) => r.idx);
  if (healthyIndices.length === 0) {
    const firstKind = probeResults[0]?.kind || "node network error";
    throw new KitOperationalError(`could not reach any devnet RPC node (${firstKind})`);
  }
  for (const idx of unhealthyIndices) {
    log(
      `WARNING RPC node ${idx + 1} (${hostOnly(opts.rpcUrls[idx])}) unreachable at startup (${probeResults[idx].kind}); continuing with ${healthyIndices.length} healthy node(s) — it will be genesis-checked before use`,
    );
  }

  // AbortController shared with the cluster guard so a mid-run non-devnet response stops the keeper immediately.
  const ac = new AbortController();
  const clusterGuard: ClusterGuardState = {
    activeNodeIdx: healthyIndices[0],
    halted: false,
    haltReason: null,
    onHalt: () => ac.abort(),
    genesisCheckMs: deps.genesisCheckMs ?? GENESIS_CHECK_INTERVAL_MS,
    now: nowFn,
  };

  const pauseLogged = new Map<string, number>();
  const purseGate: PurseSendGate = {
    live: opts.live,
    pubkey: null,
    balanceLamports: null,
    spentSinceBalanceRead: 0,
    floorLamports: cost.floorLamports,
    floorSol: cost.floorSol,
    ceilingSol: cost.totalCeilingSolPerDay,
    ledger: null,
    pausedReason: null,
    logOnce: (key, msg) => {
      const t = nowFn();
      if (t - (pauseLogged.get(key) ?? -Infinity) < 60_000) return;
      pauseLogged.set(key, t);
      log(msg);
    },
  };

  // Wrap connections in healthy-first order with our rule-enforcing proxy (cluster + purse + kind-only errors).
  const orderedIndices = [...healthyIndices, ...unhealthyIndices];
  const healthySet = new Set(healthyIndices);
  const conns = orderedIndices.map((idx) =>
    createKitGuardedConnection(rawConns[idx], {
      nodeIdx: idx,
      host: hostOnly(opts.rpcUrls[idx]),
      initiallyVerified: healthySet.has(idx),
      cluster: clusterGuard,
      purseGate,
      log,
    }),
  );

  // 3. Load existing keypair (if user-supplied) or atomically load/create the default 0600 keypair.
  let payer: Keypair | null = null;
  let resolvedKeyPath: string | null = null;
  let keyCreated = false;
  let balanceLamports: number | null = null;
  let keyLock: { release: () => void } | null = null;

  try {
    if (opts.role !== "outsider") {
      const k = ensureDevnetKeypair(opts.keyPath, {
        warn: log,
        homeDir: opts.homeDir,
        allowCreate: !opts.keyFromUser,
      });
      payer = k.keypair;
      resolvedKeyPath = k.path;
      keyCreated = k.created;
      purseGate.pubkey = payer.publicKey.toBase58();

      // Rule (d): one key, one keeper — acquire exclusive per-key lock before running (skip only for --init).
      if (!opts.initOnly) {
        keyLock = acquireKeyLock(resolvedKeyPath, payer.publicKey.toBase58(), opts.role);
      }

      // Initialize persistent rolling-24h hard spend ledger for this key.
      const spendFile = path.join(path.dirname(resolvedKeyPath), `.percolator-spend-${payer.publicKey.toBase58()}.json`);
      purseGate.ledger = new SpendLedger(
        spendFile,
        Math.round(cost.totalCeilingSolPerDay * 1e9),
        Math.round(cost.priorityCapSolPerDay * 1e9),
        nowFn,
      );

      balanceLamports = await readBalanceAny(conns, payer.publicKey);
      purseGate.balanceLamports = balanceLamports;
      if (balanceLamports === null) {
        log("WARNING could not read wallet devnet SOL balance at startup");
      }
    }

    const pubkey = payer ? payer.publicKey.toBase58() : null;

    // Rule (c): in --live, an unread balance is not full, and below stated 1-hour floor refuses to start sending.
    if (opts.live && opts.role !== "outsider" && pubkey) {
      if (balanceLamports === null) {
        throw new KitRefusalError(
          `REFUSED (--live): could not read wallet ${pubkey} balance on devnet; an unread balance is not treated as funded. Check RPC and try again.`,
        );
      }
      if (balanceLamports < cost.floorLamports) {
        throw new KitRefusalError(
          `REFUSED (--live): wallet ${pubkey} has ${(balanceLamports / 1e9).toFixed(4)} SOL on devnet, below the ${cost.floorSol.toFixed(4)} SOL floor (1h at ${cost.totalCeilingSolPerDay.toFixed(2)} SOL/day ceiling). Fund it first with "solana airdrop 2 ${pubkey} --url devnet" (or faucet.solana.com), then rerun with --live.`,
        );
      }
    }

    // 4. Print plain-English summary and startup purse status.
    const summary = formatPlainSummary({
      opts,
      manifestLabel,
      pins,
      pubkey,
      keyPath: resolvedKeyPath,
      keyCreated,
      balanceLamports,
      cost,
    });
    for (const l of summary) log(l);

    const bootPurse = assessPurse({
      role: opts.role,
      live: opts.live,
      pubkey,
      balanceLamports,
      feeDaySol: opts.feeDaySol,
      nodeCount: conns.length,
      warnSol: opts.warnSol,
      critSol: opts.critSol,
      floorSol: cost.floorSol,
      typicalSolPerDay: cost.typicalSolPerDay,
    });
    for (const m of bootPurse.messages) log(m);

    // Rule (e): step 1 (--init, or default dry-run on an unfunded 0 SOL wallet with no --duration/signal) ends cleanly by itself.
    if (
      opts.initOnly ||
      (!opts.live && opts.role !== "outsider" && opts.durationSec === null && !deps.signal && balanceLamports === 0)
    ) {
      if (pubkey && (balanceLamports === null || balanceLamports < cost.floorLamports)) {
        log(`Next step: solana airdrop 2 ${pubkey} --url devnet (then rerun with --live)`);
      }
      return {
        role: opts.role,
        live: opts.live,
        pubkey,
        keyPath: opts.keyFromUser ? null : resolvedKeyPath,
        keyCreated,
        balanceLamports,
        health: { initialized: true },
      };
    }

    // 5. Start the requested launch worker(s) using src/lean/saver/* unmodified.
    const onExternalAbort = () => ac.abort();
    deps.signal?.addEventListener("abort", onExternalAbort, { once: true });
    if (deps.signal?.aborted) ac.abort();

    const onSig = (sig: NodeJS.Signals) => {
      log(`${sig}: stopping`);
      ac.abort();
    };
    const bindSignals = !deps.signal;
    if (bindSignals) {
      process.on("SIGINT", onSig);
      process.on("SIGTERM", onSig);
    }

    const clock = {
      now: () => realClock.now(),
      sleep: (ms: number) =>
        new Promise<void>((resolve) => {
          if (ac.signal.aborted) {
            resolve();
            return;
          }
          const onAbort = () => {
            clearTimeout(t);
            resolve();
          };
          const t = setTimeout(() => {
            ac.signal.removeEventListener("abort", onAbort);
            resolve();
          }, ms);
          ac.signal.addEventListener("abort", onAbort, { once: true });
        }),
    };
    const named = (i: number) => (l: string) => log(conns.length > 1 ? `[${i + 1}] ${l}` : l);
    const helps = opts.role === "helper";
    const purses = (helps ? [0] : conns).map(
      (_, __, all) => new PersistentPurse((opts.feeDaySol * 1e9) / all.length, clock, purseGate.ledger!, nowFn),
    );

    const saver =
      opts.role === "outsider"
        ? null
        : new Lanes<Saver>({
            nodes: conns,
            clock,
            log,
            inTurn: helps,
            make: (nodes, i) =>
              new (helps ? Helper : Saver)({
                nodes,
                pins,
                payer: payer!,
                live: opts.live,
                perMin: opts.rpm,
                feeMost: cfg.feeMost,
                purse: purses[helps ? 0 : i],
                log: named(i),
              }),
          });

    const outsider = saver
      ? null
      : new Lanes<Outsider>({
          nodes: conns,
          clock,
          log,
          make: (nodes, i) =>
            new Outsider({
              nodes,
              pins,
              log: named(i),
              keys: opts.watchKeys,
              warnLamports: Math.round(opts.warnSol * 1e9),
              critLamports: Math.round(opts.critSol * 1e9),
              dayLamports: Math.round(Math.max(2, opts.feeDaySol * 2) * 1e9),
            }),
        });
    const bench = outsider ? new Bench(() => outsider.is, () => clock.now()) : null;

    const snapshot = (): Record<string, unknown> => {
      if (saver) {
        return {
          keeper: opts.role,
          mode: opts.live ? "live" : "dry",
          balanceSol: balanceLamports === null ? null : Number((balanceLamports / 1e9).toFixed(4)),
          floorSol: cost.floorSol,
          sendingPaused: purseGate.pausedReason,
          spent24hSol: purseGate.ledger ? Number((purseGate.ledger.spent24h().total / 1e9).toFixed(4)) : 0,
          ...factsOf(saver.is),
        };
      }
      return {
        keeper: "outsider",
        mode: "read-only",
        ...bench!.verdict(),
        slot: Math.max(...outsider!.is.map((x) => x.slot)),
        markets: Math.max(...outsider!.is.map((x) => x.pools.size)),
        seats: Math.max(...outsider!.is.map((x) => x.rows.size)),
      };
    };

    const heartbeatMs = deps.heartbeatMs ?? 30_000;
    const timers: NodeJS.Timeout[] = [];

    const checkAndReport = async () => {
      if (ac.signal.aborted) return;
      if (payer) {
        try {
          const nextBal = await readBalanceAny(conns, payer.publicKey);
          // Rule (c): an unread balance is NOT treated as full — clear stale balance when unreadable.
          balanceLamports = nextBal;
          purseGate.balanceLamports = nextBal;
          if (nextBal !== null) purseGate.spentSinceBalanceRead = 0;

          if (opts.live) {
            if (nextBal === null) {
              if (purseGate.pausedReason !== "unread") {
                purseGate.pausedReason = "unread";
                log(
                  `SENDING STOPPED: wallet ${pubkey} balance could not be read (an unread balance is not treated as funded); sending paused until confirmed above ${cost.floorSol.toFixed(4)} SOL.`,
                );
              }
            } else if (nextBal < cost.floorLamports) {
              if (purseGate.pausedReason !== "floor") {
                purseGate.pausedReason = "floor";
                log(
                  `SENDING STOPPED: wallet ${pubkey} has ${(nextBal / 1e9).toFixed(4)} SOL, below the ${cost.floorSol.toFixed(4)} SOL floor (1h at ${cost.totalCeilingSolPerDay.toFixed(2)} SOL/day ceiling). Top up on devnet: solana airdrop 2 ${pubkey} --url devnet`,
                );
              }
            } else if (purseGate.pausedReason === "floor" || purseGate.pausedReason === "unread") {
              purseGate.pausedReason = null;
              log(
                `SENDING RESUMED: wallet ${pubkey} has ${(nextBal / 1e9).toFixed(4)} SOL (above ${cost.floorSol.toFixed(4)} SOL floor).`,
              );
            }
          }
        } catch (err) {
          if (err instanceof KitRefusalError) {
            ac.abort();
            return;
          }
        }
      }
      if (ac.signal.aborted) return;
      const h = snapshot();
      if (saver) {
        const purseSol = typeof h.purse === "number" ? h.purse : null;
        const balText = balanceLamports === null ? "unread" : `${(balanceLamports / 1e9).toFixed(3)} SOL`;
        const actionVerb = opts.live ? "sent" : "simulated";
        log(
          `STATUS slot ${h.slot} | ${h.markets} markets, ${h.seats} seats | ${actionVerb} ${h.sent} (refused ${h.refused}, lost ${h.lost}) | wallet ${balText}${purseSol !== null ? ` | priority purse ${purseSol.toFixed(4)} SOL` : ""}`,
        );
        const p = assessPurse({
          role: opts.role,
          live: opts.live,
          pubkey,
          balanceLamports,
          priorityPurseSol: purseSol,
          feeDaySol: opts.feeDaySol,
          nodeCount: conns.length,
          warnSol: opts.warnSol,
          critSol: opts.critSol,
          floorSol: cost.floorSol,
          typicalSolPerDay: cost.typicalSolPerDay,
        });
        // Avoid repeating identical floor-stop message on every tick when live sending is already paused.
        if (!(opts.live && purseGate.pausedReason)) {
          for (const m of p.messages) log(m);
        }
      } else {
        const reasons = Array.isArray(h.reasons) && h.reasons.length ? ` — ${h.reasons.join("; ").slice(0, 300)}` : "";
        log(`STATUS outsider code ${h.code} | slot ${h.slot} | ${h.markets} markets, ${h.seats} seats${reasons}`);
      }
    };

    const heartbeatTimer = setInterval(() => void checkAndReport(), heartbeatMs);
    heartbeatTimer.unref();
    timers.push(heartbeatTimer);

    // Periodic genesis check timer (within a minute) so even an idle keeper stops promptly if a node flips off devnet.
    const genesisTimer = setInterval(() => {
      if (ac.signal.aborted) return;
      void conns[0].getSlot().catch(() => undefined);
    }, Math.min(clusterGuard.genesisCheckMs, GENESIS_CHECK_INTERVAL_MS));
    genesisTimer.unref();
    timers.push(genesisTimer);

    if (opts.healthFile) {
      const file = opts.healthFile;
      const rawHealthMs = Number(env.LEAN_HEALTH_MS ?? 2_000);
      const healthMs = Number.isFinite(rawHealthMs) && rawHealthMs >= 250 ? rawHealthMs : 2_000;
      const ht = setInterval(
        () => void writeHealthSnapshot(async () => JSON.stringify(snapshot()), file, "keeper-kit"),
        healthMs,
      );
      ht.unref();
      timers.push(ht);
    }
    if (opts.durationSec !== null) {
      timers.push(
        setTimeout(() => {
          log(`duration ${opts.durationSec}s reached: stopping`);
          ac.abort();
        }, opts.durationSec * 1_000),
      );
    }

    try {
      await Promise.race([
        (saver ?? outsider)!.run(ac.signal),
        new Promise<void>((resolve) => {
          if (ac.signal.aborted) resolve();
          else ac.signal.addEventListener("abort", () => resolve(), { once: true });
        }),
      ]);
    } finally {
      for (const t of timers) clearInterval(t);
      deps.signal?.removeEventListener("abort", onExternalAbort);
      if (bindSignals) {
        process.off("SIGINT", onSig);
        process.off("SIGTERM", onSig);
      }
    }

    if (clusterGuard.halted) {
      throw new KitRefusalError(clusterGuard.haltReason ?? "REFUSED: RPC node is not Solana devnet. Stopping keeper.");
    }

    const finalHealth = snapshot();
    if (opts.healthFile) {
      await writeHealthSnapshot(async () => JSON.stringify(finalHealth), opts.healthFile, "keeper-kit");
    }
    log(
      `stopped: ${opts.role} (${opts.live ? "live" : "dry"}) | slot ${finalHealth.slot} | ${finalHealth.markets} markets, ${finalHealth.seats} seats${saver ? ` | ${opts.live ? "sent" : "simulated"} ${finalHealth.sent}, refused ${finalHealth.refused}` : ""}`,
    );
    return {
      role: opts.role,
      live: opts.live,
      pubkey,
      keyPath: opts.keyFromUser ? null : resolvedKeyPath,
      keyCreated,
      balanceLamports,
      health: finalHealth,
    };
  } finally {
    keyLock?.release();
  }
}
