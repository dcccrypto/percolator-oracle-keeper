/**
 * lean/kit/kit.ts — one-command devnet keeper kit so any stranger with a devnet wallet can keep Percolator launch markets alive.
 *
 * Stays beside src/lean/saver/* (reuses Saver, Helper, Outsider, Lanes, Purse unmodified):
 *   - Ships public devnet launch settings (devnet-launch.json) or fetches/reads an explicit devnet manifest (--manifest)
 *   - Creates a fresh 0600 devnet keypair or loads one by path (--key), never printing a single secret byte
 *   - Refuses mainnet unconditionally (CLI flags, env, RPC URLs, manifest, and live getGenesisHash() on every node)
 *   - Dry-run by default: simulates only, never signs, and wraps RPC connections with a hard send-refusal guard
 *   - Explains in plain words what it does, what it costs a day, what it earns (0), and when its purse runs low
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { writeHealthSnapshot } from "../../cross-cluster/health-file.ts";
import { dryRunDecision } from "../../dry-run-switch.ts";
import { GENESIS_HASH, parseFallbackUrls, redactText } from "../../rpc-failover.ts";
import { maskSecrets } from "../vendor/percolator-cli/lean/index.js";
import { loadKeypairFile } from "../mainnet-guard.ts";
import { keeperSockets } from "../rpc.ts";
import { loadRewriteConfig, type RewriteConfig } from "../rewrite/config.js";
import { Helper } from "../saver/helper.js";
import { Lanes } from "../saver/lanes.js";
import { guarded, pinsOf, type Part } from "../saver/main.ts";
import { realClock } from "../saver/nodes.js";
import { Bench, Outsider } from "../saver/outsider.js";
import { Purse } from "../saver/purse.js";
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

export interface KitOptions {
  role: Part;
  live: boolean;
  dryForcedBy: string | null;
  ignoredLiveEnv: boolean;
  rpcUrls: string[];
  keyPath: string;
  manifestSource: string | null;
  rpm: number;
  feeDaySol: number;
  warnSol: number;
  critSol: number;
  healthFile: string | null;
  durationSec: number | null;
  watchKeys: PublicKey[];
  explainOnly: boolean;
  helpOnly: boolean;
}

export interface CostEstimate {
  role: Part;
  typicalSolPerDay: number;
  baseCeilingSolPerDay: number;
  priorityCapSolPerDay: number;
  totalCeilingSolPerDay: number;
  txPerDayCeiling: number;
  earnsSolPerDay: 0;
}

export interface PurseAssessment {
  level: "ok" | "low" | "critical" | "empty";
  messages: string[];
}

export const KEY_PATH_REFUSAL =
  "Pass a file path to a Solana keypair .json file, never a secret key, seed phrase, or token.";
const SECRET_JSON_ARRAY_RE = /\[\s*\d+(?:\s*,\s*\d+){31,}\s*\]/g;
const SECRET_HEX_128_RE = /\b(?:0x)?[0-9a-fA-F]{128}\b/g;
const SECRET_B58_64_RE = /\b[1-9A-HJ-NP-Za-km-z]{80,100}\b/g;
const SECRET_B64_64_RE = /(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/]{86}==(?![A-Za-z0-9+/=_-])/g;

export function expandHomePath(raw: string, homeDir = os.homedir()): string {
  if (raw === "~") return homeDir;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(homeDir, raw.slice(2));
  }
  return raw;
}

export function defaultKeyPath(homeDir = os.homedir()): string {
  return path.join(homeDir, ".percolator-keeper", "devnet-keypair.json");
}

/** Mask a single URL to origin only (plus `/***` whenever path, query, hash, or credentials are present). Never throws. */
export function maskUrlStrict(raw: string): string {
  try {
    const u = new URL(raw);
    const hasSecretSurface = Boolean(u.username || u.password || u.search || u.hash || (u.pathname && u.pathname !== "/"));
    return hasSecretSurface ? `${u.origin}/***` : u.origin;
  } catch {
    return "<url>";
  }
}

/** Collect any URLs passed on argv or via kit/RPC env vars so error handlers can always scrub their path/query/userinfo tokens. */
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

/** Scrub RPC keys, path/query/userinfo tokens, and any accidental secret-like values from output lines and errors. */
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
      if (!tok) return;
      out = out.split(tok).join("***");
      try {
        const decoded = decodeURIComponent(tok);
        if (decoded && decoded !== tok && decoded.length >= 3) {
          out = out.split(decoded).join("***");
        }
      } catch {
        // Ignore malformed percent-encoding.
      }
    };
    for (const frag of [u.pathname, u.search, u.password, u.username, u.hash.slice(1)]) {
      if (frag.length > 1 && frag !== "/") stripToken(frag);
    }
    for (const seg of u.pathname.split("/")) {
      if (seg.length >= 4) stripToken(seg);
    }
    for (const [k, val] of u.searchParams.entries()) {
      if (val.length >= 3) stripToken(val);
      if (val === "" && k.length >= 4) stripToken(k);
    }
  }
  out = maskSecrets(out);
  out = out.replace(/\b(?:https?|wss?):\/\/[^\s"'<>),]+/gi, (m) => maskUrlStrict(m));
  out = out
    .replace(SECRET_JSON_ARRAY_RE, "[***]")
    .replace(SECRET_HEX_128_RE, "***")
    .replace(SECRET_B58_64_RE, "***")
    .replace(SECRET_B64_64_RE, "***");
  return out;
}

/** Reject anything that is not a Solana keypair .json file path, with one plain sentence that never repeats what was typed. */
export function assertKeyPathNotInlineSecret(raw: string, _label?: string, homeDir = os.homedir()): string {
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
  const base = path.basename(expanded);
  const stem = base.replace(/\.json$/i, "");
  if (
    !stem ||
    /\s/.test(stem) ||
    /^(?:0x)?[0-9a-fA-F]{64,}$/.test(stem) ||
    /^[1-9A-HJ-NP-Za-km-z]{64,}$/.test(stem) ||
    /^[A-Za-z0-9_-]{64,}$/.test(stem)
  ) {
    throw new KitRefusalError(KEY_PATH_REFUSAL);
  }
  const expandedDir = path.dirname(expanded);
  if (!fs.existsSync(path.resolve(expandedDir))) {
    const dirPart = path.dirname(trimmed);
    for (const seg of dirPart.split(/[\\/]/)) {
      if (!seg || seg === "." || seg === ".." || seg === "~") continue;
      if (
        seg.trim().split(/\s+/).length >= 4 ||
        /^(?:0x)?[0-9a-fA-F]{64,}$/.test(seg) ||
        /^[1-9A-HJ-NP-Za-km-z]{64,}$/.test(seg) ||
        /^[A-Za-z0-9_-]{64,}$/.test(seg)
      ) {
        throw new KitRefusalError(KEY_PATH_REFUSAL);
      }
    }
  }
  return expanded;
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

/** Validate an RPC URL and refuse non-loopback plain http:// or any URL targeting mainnet before making a network call. */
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
  const hostAndPath = `${u.hostname}${u.pathname}`.toLowerCase();
  if (/(^|[.\-_/])mainnet(-beta)?([.\-_/]|$)/.test(hostAndPath)) {
    throw new KitRefusalError(
      `REFUSED (${label}): ${u.origin} looks like a mainnet RPC endpoint. This keeper kit runs on devnet only.`,
    );
  }
  return trimmed;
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

function unknownOptionError(rawArg: string): KitRefusalError {
  const flagName = rawArg.includes("=") ? rawArg.slice(0, rawArg.indexOf("=")) : rawArg;
  if (/^--[a-zA-Z0-9_-]{1,32}$/.test(flagName)) {
    return new KitRefusalError(`Unknown option "${flagName}". Run with --help to see available options.`);
  }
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
  let keyRaw = (env.KEEPER_KEYPAIR === "" ? undefined : env.KEEPER_KEYPAIR) ?? (env.LEAN_KEYPAIR === "" ? undefined : env.LEAN_KEYPAIR);
  let sawKeyFlag = false;
  let manifestSource: string | null = env.KEEPER_MANIFEST?.trim() || env.LEAN_STACK_MANIFEST?.trim() || env.LEAN_MANIFEST?.trim() || null;
  let rpm = env.LEAN_RPC_PER_MIN?.trim() ? parseNum(env.LEAN_RPC_PER_MIN.trim(), "LEAN_RPC_PER_MIN", 10, 6_000) : DEFAULT_RPM;
  let feeDaySol = env.LEAN_FEE_DAY_SOL?.trim() ? parseNum(env.LEAN_FEE_DAY_SOL.trim(), "LEAN_FEE_DAY_SOL", 0, 10) : DEFAULT_FEE_DAY_SOL;
  let warnSol = env.LEAN_PAYER_WARN_SOL?.trim() ? parseNum(env.LEAN_PAYER_WARN_SOL.trim(), "LEAN_PAYER_WARN_SOL", 0, 1_000) : DEFAULT_WARN_SOL;
  let critSol = env.LEAN_PAYER_CRIT_SOL?.trim() ? parseNum(env.LEAN_PAYER_CRIT_SOL.trim(), "LEAN_PAYER_CRIT_SOL", 0, 1_000) : DEFAULT_CRIT_SOL;
  let healthFile: string | null = env.LEAN_HEALTH_FILE?.trim() || null;
  let durationSec: number | null = null;
  let explainOnly = false;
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
      // Validate immediately so unquoted multi-word secrets stop on token 1 with zero echo.
      keyRaw = assertKeyPathNotInlineSecret(val, "keypair", homeDir);
    } else if (flag === "--role") {
      roleRaw = takeVal();
    } else if (flag === "--rpc") {
      cliRpcs.push(...takeVal().split(",").map((s) => s.trim()).filter(Boolean));
    } else if (flag === "--manifest") {
      manifestSource = takeVal().trim();
    } else if (flag === "--rpm") {
      rpm = parseNum(takeVal(), "--rpm", 10, 6_000);
    } else if (flag === "--fee-day") {
      feeDaySol = parseNum(takeVal(), "--fee-day", 0, 10);
    } else if (flag === "--warn-sol") {
      warnSol = parseNum(takeVal(), "--warn-sol", 0, 1_000);
    } else if (flag === "--crit-sol") {
      critSol = parseNum(takeVal(), "--crit-sol", 0, 1_000);
    } else if (flag === "--health") {
      healthFile = takeVal().trim();
    } else if (flag === "--duration") {
      durationSec = parseNum(takeVal(), "--duration", 1, 86_400);
    } else if (flag === "--watch") {
      watchKeyStrings.push(...takeVal().split(",").map((s) => s.trim()).filter(Boolean));
    } else if (flag === "--cluster") {
      assertDevnetCluster(takeVal(), "--cluster");
    } else {
      throw unknownOptionError(arg);
    }
  }

  const role = roleRaw.trim().toLowerCase();
  if (role !== "saver" && role !== "helper" && role !== "outsider") {
    throw new KitRefusalError("--role must be saver, helper, or outsider");
  }

  if (critSol > warnSol) {
    throw new KitRefusalError(`--crit-sol (${critSol}) cannot be greater than --warn-sol (${warnSol})`);
  }

  const envPrimary = env.KEEPER_RPC_URL?.trim() || env.LEAN_RPC_URL?.trim();
  let rawRpcs: string[];
  if (cliRpcs.length) {
    rawRpcs = cliRpcs;
  } else if (envPrimary) {
    let envFallbacks: string[];
    try {
      envFallbacks = parseFallbackUrls(env.LEAN_RPC_FALLBACKS, []);
    } catch (e) {
      throw new KitRefusalError(String((e as Error)?.message ?? e));
    }
    rawRpcs = [envPrimary, ...envFallbacks];
  } else {
    rawRpcs = [DEFAULT_DEVNET_RPC];
  }

  const rpcUrls = dedupeUrls(rawRpcs.map((u, idx) => assertDevnetRpcUrl(u, idx === 0 ? "primary RPC" : `fallback RPC #${idx}`)));

  const keyPath = keyRaw !== undefined
    ? assertKeyPathNotInlineSecret(keyRaw, "keypair", homeDir)
    : defaultKeyPath(homeDir);

  if (manifestSource && !/^https?:\/\//i.test(manifestSource)) {
    manifestSource = expandHomePath(manifestSource, homeDir);
  }
  if (healthFile) {
    if (
      /[\r\n\t\0"'`\[\]{},=+]/.test(healthFile) ||
      healthFile.trim().split(/\s+/).length >= 4 ||
      /^(?:0x)?[0-9a-fA-F]{64,}$/.test(path.basename(healthFile)) ||
      /^[1-9A-HJ-NP-Za-km-z]{64,}$/.test(path.basename(healthFile))
    ) {
      throw new KitRefusalError("--health: pass a file path, never a secret or token");
    }
    healthFile = expandHomePath(healthFile, homeDir);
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
    manifestSource,
    rpm,
    feeDaySol,
    warnSol,
    critSol,
    healthFile,
    durationSec,
    watchKeys,
    explainOnly,
    helpOnly,
  };
}

/** Validate that a manifest is strictly for Solana devnet launch (rewrite-v1) and refuses mainnet or invalid settings. */
export function assertDevnetManifest(manifest: any, sourceLabel: string): { cfg: RewriteConfig; genesis: string } {
  if (!manifest || typeof manifest !== "object") {
    throw new KitRefusalError(`REFUSED (${sourceLabel}): manifest must be a JSON object`);
  }
  const cluster = String(manifest.network ?? manifest.cluster ?? "").trim().toLowerCase();
  if (cluster === "mainnet" || cluster === "mainnet-beta") {
    throw new KitRefusalError(`REFUSED (${sourceLabel}): manifest is for mainnet. This keeper kit runs on devnet only.`);
  }
  if (cluster !== "devnet") {
    throw new KitRefusalError(
      `REFUSED (${sourceLabel}): manifest cluster must be "devnet", got ${JSON.stringify(manifest.network ?? manifest.cluster ?? null)}`,
    );
  }
  const genesis = manifest.genesisHash;
  if (typeof genesis !== "string" || !genesis.trim()) {
    throw new KitRefusalError(`REFUSED (${sourceLabel}): manifest must include devnet genesisHash`);
  }
  if (genesis === MAINNET_GENESIS) {
    throw new KitRefusalError(`REFUSED (${sourceLabel}): manifest carries Solana mainnet genesisHash`);
  }
  if (genesis !== DEVNET_GENESIS) {
    throw new KitRefusalError(
      `REFUSED (${sourceLabel}): manifest genesisHash ${genesis.slice(0, 8)}... does not match Solana devnet`,
    );
  }
  const cfg = loadRewriteConfig(manifest, {});
  pinsOf(cfg);
  return { cfg, genesis };
}

/** Load shipped public devnet launch manifest, a local JSON file, or fetch a public HTTPS manifest. */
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
    const safeLabel = maskUrlStrict(source);
    const res = await fetchImpl(source, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) {
      throw new KitRefusalError(`--manifest: failed to fetch ${safeLabel} (HTTP ${res.status})`);
    }
    const text = await res.text();
    if (text.length > MAX_MANIFEST_BYTES) {
      throw new KitRefusalError(`--manifest: response from ${safeLabel} exceeds ${MAX_MANIFEST_BYTES} bytes`);
    }
    let manifest: any;
    try {
      manifest = JSON.parse(text);
    } catch {
      throw new KitRefusalError(`--manifest: ${safeLabel} is not valid JSON`);
    }
    assertDevnetManifest(manifest, safeLabel);
    return { manifest, label: safeLabel };
  }

  const localPath = expandHomePath(source);
  let text: string;
  try {
    text = fs.readFileSync(localPath, "utf8");
  } catch {
    throw new KitRefusalError("--manifest: cannot read manifest file (check the path)");
  }
  let manifest: any;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw new KitRefusalError("--manifest: manifest file is not valid JSON");
  }
  assertDevnetManifest(manifest, localPath);
  return { manifest, label: localPath };
}

/** Load an existing devnet keypair file or generate a new 0600 one at keyPath. Never prints or echoes secret bytes. */
export function ensureDevnetKeypair(
  keyPath: string,
  opts: { warn?: (line: string) => void; homeDir?: string } = {},
): { keypair: Keypair; path: string; created: boolean } {
  const safePath = assertKeyPathNotInlineSecret(keyPath, "keeper keypair", opts.homeDir);
  const resolved = path.resolve(safePath);

  if (fs.existsSync(resolved)) {
    const st = fs.statSync(resolved);
    if (!st.isFile()) {
      throw new KitRefusalError(KEY_PATH_REFUSAL);
    }
    const keypair = loadKeypairFile(resolved, {
      cluster: "devnet",
      what: "keeper keypair",
      warn: opts.warn,
    });
    return { keypair, path: resolved, created: false };
  }

  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keypair = Keypair.generate();
  const payload = JSON.stringify(Array.from(keypair.secretKey)) + "\n";
  fs.writeFileSync(resolved, payload, { mode: 0o600, flag: "wx" });
  try {
    fs.chmodSync(resolved, 0o600);
  } catch {
    // Best-effort on non-POSIX filesystems.
  }
  return { keypair, path: resolved, created: true };
}

/** Verify a live RPC connection is Solana devnet and explicitly refuse mainnet before any work begins. */
export async function assertDevnetGenesis(
  conn: Pick<Connection, "getGenesisHash">,
  label: string,
): Promise<string> {
  const genesis = await conn.getGenesisHash();
  if (genesis === MAINNET_GENESIS) {
    throw new KitRefusalError(
      `REFUSED (${label}): RPC returned Solana mainnet-beta genesis (${genesis.slice(0, 8)}...). This keeper kit runs on devnet only.`,
    );
  }
  if (genesis !== DEVNET_GENESIS) {
    throw new KitRefusalError(
      `REFUSED (${label}): RPC is not Solana devnet (genesis ${String(genesis).slice(0, 8)}..., expected ${DEVNET_GENESIS.slice(0, 8)}...).`,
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

/** Plain-numbers daily cost estimate matching measured values in docs/lean-saver.md. */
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
      txPerDayCeiling: 0,
      earnsSolPerDay: 0,
    };
  }
  if (input.role === "helper") {
    // Helper runs one worker at a time and offers lowest fee only (no priority fee increases).
    const txPerDayCeiling = Math.round(input.rpm * 1_440);
    const baseCeilingSolPerDay = Number((txPerDayCeiling * 0.000005).toFixed(2));
    return {
      role: "helper",
      typicalSolPerDay: Math.min(0.03, baseCeilingSolPerDay),
      baseCeilingSolPerDay,
      priorityCapSolPerDay: 0,
      totalCeilingSolPerDay: baseCeilingSolPerDay,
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
  return {
    role: "saver",
    typicalSolPerDay: Math.min(rawTypicalSolPerDay, totalCeilingSolPerDay),
    baseCeilingSolPerDay,
    priorityCapSolPerDay,
    totalCeilingSolPerDay,
    txPerDayCeiling,
    earnsSolPerDay: 0,
  };
}

/** Check wallet balance and daily priority-fee purse and emit plain-English warnings when running low. */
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
  purseLowSol?: number;
  typicalSolPerDay: number;
}): PurseAssessment {
  if (input.role === "outsider" || !input.pubkey) {
    return { level: "ok", messages: [] };
  }
  const messages: string[] = [];
  let level: PurseAssessment["level"] = "ok";

  if (input.balanceLamports !== null) {
    const sol = input.balanceLamports / 1e9;
    const fundHint = `Top up on devnet: solana airdrop 2 ${input.pubkey} --url devnet (or faucet.solana.com)`;
    if (input.balanceLamports === 0) {
      level = "empty";
      messages.push(
        `PURSE EMPTY: wallet ${input.pubkey} has 0.000 SOL on devnet${input.live ? " — live transactions will fail until funded" : " (dry-run simulations need devnet SOL to pass fee checks; nothing is sent)"}. ${fundHint}`,
      );
    } else if (sol < input.critSol) {
      level = "critical";
      messages.push(
        `PURSE CRITICAL: wallet ${input.pubkey} has only ${sol.toFixed(3)} SOL left (below ${input.critSol} SOL). ${fundHint}`,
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
    `RPC:      ${opts.rpcUrls.length} node(s) @ ${opts.rpm} req/min/node (${opts.rpcUrls.map((u) => maskUrlStrict(u)).join(", ")})`,
  ];

  if (input.pubkey && input.keyPath) {
    const bal =
      input.balanceLamports === null
        ? "not checked yet"
        : `${(input.balanceLamports / 1e9).toFixed(4)} SOL on devnet`;
    const keyStatus =
      input.keyState === "will-create"
        ? "will be created with mode 0600 on first run"
        : input.keyCreated || input.keyState === "created"
          ? "created with mode 0600"
          : "existing file";
    lines.push(
      `Wallet:   ${input.pubkey} (${bal})`,
      `Key file: ${input.keyPath} (${keyStatus}; secret key is never printed)`,
    );
  } else {
    lines.push("Wallet:   none (outsider is read-only)");
  }

  if (cost.role === "outsider") {
    lines.push("Cost:     0 SOL/day (read-only; sends nothing).");
  } else if (cost.role === "helper") {
    lines.push(
      `Cost:     ~${cost.typicalSolPerDay.toFixed(2)} devnet SOL/day typical (lowest fee only, ~0.000005 SOL/tx; ceiling ~${cost.totalCeilingSolPerDay.toFixed(2)} SOL/day at ${opts.rpm} req/min).`,
    );
  } else {
    lines.push(
      `Cost:     ~${cost.typicalSolPerDay.toFixed(2)} devnet SOL/day typical across 4 active markets (~0.0000053 SOL/tx lowest fee); ceiling ~${cost.baseCeilingSolPerDay.toFixed(2)} base + ${cost.priorityCapSolPerDay.toFixed(2)} priority cap = ~${cost.totalCeilingSolPerDay.toFixed(2)} SOL/day max.`,
    );
  }

  lines.push(
    "Earns:    0 SOL/day (nothing — devnet programs pay no keeper bounty; trading fees go to the protocol, creator, buffer, and pool).",
    `Purse:    warns below ${opts.warnSol} SOL, critical below ${opts.critSol} SOL${opts.role === "saver" ? `, priority-fee cap ${opts.feeDaySol} SOL/day` : ""}.`,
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
    "  --live                 Sign and send transactions on devnet (requires funded wallet; default: dry run)",
    "  --dry-run              Force dry run (always overrides --live)",
    "  --role <name>          saver (default) | helper | outsider",
    "  --rpc <url>            Devnet https:// RPC URL (repeatable or comma-separated; env: KEEPER_RPC_URL)",
    "  --key <path>           Path to Solana keypair .json file (~ expanded; auto-created 0600; never printed)",
    "  --manifest <path|url>  Public devnet manifest file (~ expanded) or https:// URL (default: shipped devnet launch)",
    "  --rpm <n>              Max RPC requests/min per node (default: 60; 120-240 for private RPC)",
    "  --fee-day <sol>        Max extra priority fees per day in SOL (default: 1)",
    "  --warn-sol <sol>       Low wallet balance warning threshold in SOL (default: 0.5)",
    "  --crit-sol <sol>       Critical wallet balance alert threshold in SOL (default: 0.1)",
    "  --health <path>        Write periodic JSON health snapshot to this path",
    "  --duration <seconds>   Stop cleanly after N seconds (useful for smoke tests / dry runs)",
    "  --watch <pubkey>       Extra key(s) for --role outsider to watch (repeatable or comma-separated)",
    "  --explain              Print plain-words summary of what it does, costs, and earns, then exit",
    "  -h, --help             Show this help",
  ].join("\n");
}

function makeConnection(url: string, env: Env): Connection {
  const u = new URL(url);
  const raw = isLoopbackHost(u.hostname) ? globalThis.fetch : keeperSockets(env).fetch;
  const timed = (async (input: any, init: any) =>
    (raw as typeof fetch)(input, { ...init, signal: AbortSignal.timeout(HANG_MS) })) as typeof fetch;
  return new Connection(url, {
    commitment: "confirmed",
    disableRetryOnRateLimit: true,
    fetch: timed,
  });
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
    } catch {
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
    createConnection?: (url: string) => Connection;
  } = {},
): Promise<RunResult> {
  const knownUrls = [
    ...opts.rpcUrls,
    ...(opts.manifestSource && /^https?:\/\//i.test(opts.manifestSource) ? [opts.manifestSource] : []),
  ];
  try {
    return await runKeeperKitInner(opts, deps, knownUrls);
  } catch (err) {
    const scrubbed = scrubKitLine(String((err as Error)?.message ?? err), knownUrls);
    if (err instanceof KitRefusalError) {
      throw new KitRefusalError(scrubbed);
    }
    throw new Error(scrubbed);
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
    createConnection?: (url: string) => Connection;
  },
  knownUrls: readonly string[],
): Promise<RunResult> {
  const env = deps.env ?? process.env;
  const rawLog = deps.log ?? ((line: string) => console.log(`${new Date().toISOString()} ${line}`));
  const log = (line: string) => rawLog(scrubKitLine(line, knownUrls));

  // 1. Load & validate devnet manifest (shipped, local file, or https URL).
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
    const resolvedKey = opts.role === "outsider" ? null : path.resolve(expandHomePath(opts.keyPath));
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
      keyPath: resolvedKey,
      keyCreated: false,
      balanceLamports: null,
      health: { explained: true },
    };
  }

  // 2. Probe all RPC nodes in parallel: refuse immediately if ANY node returns mainnet/non-devnet genesis;
  //    if at least one node verifies as devnet, warn on unreachable secondaries and continue safely.
  const buildConn = deps.createConnection ?? ((u: string) => makeConnection(u, env));
  const rawConns = opts.rpcUrls.map((u) => buildConn(u));
  const probeResults = await Promise.all(
    rawConns.map(async (conn, i) => {
      const label = `RPC node ${i + 1} (${maskUrlStrict(opts.rpcUrls[i])})`;
      try {
        await assertDevnetGenesis(conn, label);
        return { idx: i, ok: true as const, refusal: null as KitRefusalError | null, err: null as unknown };
      } catch (err) {
        if (err instanceof KitRefusalError) {
          return { idx: i, ok: false as const, refusal: err, err: null };
        }
        return { idx: i, ok: false as const, refusal: null, err };
      }
    }),
  );

  const genesisRefusal = probeResults.find((r) => r.refusal)?.refusal;
  if (genesisRefusal) throw genesisRefusal;

  const healthyIndices = probeResults.filter((r) => r.ok).map((r) => r.idx);
  const unhealthyIndices = probeResults.filter((r) => !r.ok).map((r) => r.idx);
  if (healthyIndices.length === 0) {
    const firstErr = probeResults[0]?.err;
    throw new Error(
      `could not reach any devnet RPC node: ${String((firstErr as Error)?.message ?? firstErr)}`,
    );
  }
  for (const idx of unhealthyIndices) {
    log(
      `WARNING RPC node ${idx + 1} (${maskUrlStrict(opts.rpcUrls[idx])}) unreachable at startup; continuing with ${healthyIndices.length} healthy node(s) — it will be genesis-checked before use`,
    );
  }

  // Wrap connections in healthy-first order: devnet genesis guard + hard dry-run send guard when not live.
  const orderedIndices = [...healthyIndices, ...unhealthyIndices];
  const conns = orderedIndices.map((idx) => {
    const g = guarded(rawConns[idx], DEVNET_GENESIS, log, `node ${idx + 1}`);
    return opts.live ? g : dryGuardConnection(g);
  });

  // 3. Load or create keypair (0600, never printed) and read devnet SOL balance across healthy-first nodes.
  let payer: Keypair | null = null;
  let resolvedKeyPath: string | null = null;
  let keyCreated = false;
  let balanceLamports: number | null = null;

  if (opts.role !== "outsider") {
    const k = ensureDevnetKeypair(opts.keyPath, { warn: log });
    payer = k.keypair;
    resolvedKeyPath = k.path;
    keyCreated = k.created;
    balanceLamports = await readBalanceAny(conns, payer.publicKey);
    if (balanceLamports === null) {
      log("WARNING could not read wallet devnet SOL balance at startup");
    }
  }

  const pubkey = payer ? payer.publicKey.toBase58() : null;

  // Refuse --live with a confirmed 0 SOL wallet so a stranger funds first instead of failing live txs.
  if (opts.live && opts.role !== "outsider" && pubkey && balanceLamports === 0) {
    throw new KitRefusalError(
      `REFUSED (--live): wallet ${pubkey} has 0.000 SOL on devnet. Fund it first with "solana airdrop 2 ${pubkey} --url devnet" (or faucet.solana.com), then rerun with --live.`,
    );
  }

  // 4. Print plain-English summary and startup purse status (all scrubbed).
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
    typicalSolPerDay: cost.typicalSolPerDay,
  });
  for (const m of bootPurse.messages) log(m);

  // 6. Start the requested launch worker(s) using src/lean/saver/* directly.
  const ac = new AbortController();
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
  const purses = (helps ? [0] : conns).map((_, __, all) => new Purse((opts.feeDaySol * 1e9) / all.length, clock));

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
    if (payer) {
      const nextBal = await readBalanceAny(conns, payer.publicKey);
      if (nextBal !== null) balanceLamports = nextBal;
    }
    const h = snapshot();
    if (saver) {
      const purseSol = typeof h.purse === "number" ? h.purse : null;
      const balText = balanceLamports === null ? "?" : `${(balanceLamports / 1e9).toFixed(3)} SOL`;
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
        typicalSolPerDay: cost.typicalSolPerDay,
      });
      for (const m of p.messages) log(m);
    } else {
      const reasons = Array.isArray(h.reasons) && h.reasons.length ? ` — ${h.reasons.join("; ").slice(0, 300)}` : "";
      log(`STATUS outsider code ${h.code} | slot ${h.slot} | ${h.markets} markets, ${h.seats} seats${reasons}`);
    }
  };

  const heartbeatTimer = setInterval(() => void checkAndReport(), heartbeatMs);
  heartbeatTimer.unref();
  timers.push(heartbeatTimer);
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
    keyPath: resolvedKeyPath,
    keyCreated,
    balanceLamports,
    health: finalHealth,
  };
}
