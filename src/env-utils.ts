import { readFileSync } from "fs";
/**
 * Shared environment-variable parsing utilities.
 *
 * Kept in a standalone module so unit tests can import the pure helper
 * without triggering the oracle keeper's module-level side-effects
 * (RPC connection, keypair load, etc.).
 */

/**
 * Parse a safety-critical numeric environment variable.
 *
 * If the variable is unset or empty the fallback is used.
 * If the resulting value is not a finite positive number the process throws
 * immediately — a NaN/Infinity/zero/negative value would silently disable
 * guards (e.g. circuit breaker always-false when MAX_PRICE_MOVE_PCT is NaN).
 *
 * @param max - Optional exclusive upper bound. Throws if value >= max.
 *   Useful for percentage guards where >=100 would disable the guard entirely
 *   (e.g. MAX_PRICE_MOVE_PCT=100 means "accept everything" — #44 fix).
 */
export function parsePositiveNumberEnv(name: string, fallback: number, max?: number): number {
  const raw = process.env[name];
  const blank = raw == null || raw.trim() === "";
  // Plain decimal only (#315 rule): Number() would accept 0x10, 0b11, 1e3, +5 and turn a typo into a different threshold.
  const value = blank ? fallback : /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(
      `${name} must be a finite positive number (got: ${JSON.stringify(raw)})`,
    );
  }
  if (max !== undefined && value >= max) {
    throw new Error(
      `${name} must be less than ${max} (got: ${value}) — a value ≥ ${max} would disable the guard`,
    );
  }
  return value;
}

/**
 * Boot-time variant of {@link parsePositiveNumberEnv}: a bad value logs `[fatal] <message>` and exits with code 1.
 *
 * Why not just let the throw propagate: `cross-cluster.ts` installs a process-wide `uncaughtException` handler that logs
 * and stays up once the keeper runs (a transient RPC fault must never kill the keeper). Before the push loop starts, its
 * boot latch exits 1 on any throw, but with a full stack; this helper keeps the one-line `[fatal] <message>`. (Before
 * the latch, that handler swallowed a throw at module evaluation and a bad CC_* value ended the boot with exit code 0:
 * follow-up to #166 / GH#165.) A fatal config error must exit non-zero so the supervisor records a failed boot. `exit`
 * and `logError` are injectable for tests.
 */
export function bootPositiveNumberEnv(
  name: string,
  fallback: number,
  max?: number,
  exit: (code: number) => never = (code) => process.exit(code),
  logError: (line: string) => void = (l) => console.error(l),
): number {
  try {
    return parsePositiveNumberEnv(name, fallback, max);
  } catch (err) {
    logError(`[fatal] ${err instanceof Error ? err.message : String(err)}`);
    return exit(1);
  }
}

/**
 * Validate that PROGRAM_ID is set when the oracle keeper is running in
 * Supabase-only discovery mode (no deployment file, no DEPLOYMENT_JSON).
 *
 * Supabase discovery surfaces slab addresses, oracle modes, and pool addresses
 * but does NOT supply a program id.  The keeper uses `programId` as a fallback
 * when building instructions before a slab's on-chain owner has been cached.
 * Without it, `new PublicKey(undefined)` throws the opaque "_bn" error from
 * inside @solana/web3.js — crashing the service after it has already logged
 * that Supabase-only mode is active (issue #29).
 *
 * @param programIdEnv - value of process.env.PROGRAM_ID (pass explicitly so
 *   the function is a pure helper that tests can drive without touching the
 *   real process.env).
 * @throws Error with a clear diagnostic message when the id is absent.
 */
export function requireProgramIdForSupabaseMode(
  programIdEnv: string | undefined,
): void {
  if (!programIdEnv || programIdEnv.trim() === "") {
    throw new Error(
      "PROGRAM_ID is required for Supabase-only discovery mode (no deployment file present). " +
      "Set PROGRAM_ID to your deployed program's public key, or provide a deployment file / DEPLOYMENT_JSON.",
    );
  }
}

/**
 * Number of lamports in one SOL.
 */
export const LAMPORTS_PER_SOL = 1_000_000_000;
const LAMPORTS_PER_SOL_BIGINT = 1_000_000_000n;

/**
 * Parse a positive SOL-denominated environment variable into lamports exactly.
 *
 * This intentionally parses the decimal string instead of multiplying a JS
 * floating-point number by 1e9. The keeper balance guard compares lamports at
 * runtime, so the converted value must be a positive, safe, whole-lamport
 * integer with no silent rounding.
 */
export function parsePositiveLamportsFromSolEnv(name: string, fallbackSol: number): number {
  const raw = process.env[name];
  const rawValue = raw == null || raw.trim() === "" ? String(fallbackSol) : raw.trim();

  if (!/^(?:\d+|\d+\.\d*|\.\d+)$/.test(rawValue)) {
    throw new Error(
      `${name} must be a finite positive decimal SOL amount (got: ${JSON.stringify(raw)})`,
    );
  }

  const [wholeRaw, fractionRaw = ""] = rawValue.split(".");
  const wholePart = wholeRaw === "" ? "0" : wholeRaw;
  const fractionPadded = fractionRaw.padEnd(9, "0");
  const lamportFraction = fractionPadded.slice(0, 9);
  const fractionalRemainder = fractionRaw.slice(9);

  const lamports =
    BigInt(wholePart) * LAMPORTS_PER_SOL_BIGINT +
    BigInt(lamportFraction === "" ? "0" : lamportFraction);

  if (lamports <= 0n) {
    throw new Error(
      `${name} must convert to at least 1 whole lamport (got: ${rawValue} SOL -> ${lamports} lamports)`,
    );
  }

  if (/[1-9]/.test(fractionalRemainder)) {
    throw new Error(
      `${name} converts to a fractional lamport amount (got: ${rawValue} SOL)`,
    );
  }

  if (lamports > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(
      `${name} converts to an unsafe lamport amount (got: ${rawValue} SOL -> ${lamports} lamports)`,
    );
  }

  return Number(lamports);
}

const SWITCH_OFF_WORDS = ["off", "0", "false", "no"];
const SWITCH_ON_WORDS = ["on", "1", "true", "yes"];

/**
 * A default-ON job switch (CRANK_ENABLED, P3_EXHAUSTED_RESOLVE_ENABLED, ...).
 *
 * These used to compare with the exact string "false", so `0`, `off`, `no` or `FALSE` left the job running,
 * including the tag 39 resolve, which cannot be undone. Rule: off / 0 / false / no (any case) = off; unset, empty or
 * on / 1 / true / yes = on. Any other value keeps the job ON, as before, with a warning. Never throws, so no value
 * that boots today stops a keeper from booting.
 */
export function defaultOnSwitch(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  warn: (line: string) => void = console.warn,
): boolean {
  const v = (env[key] ?? "").trim().toLowerCase();
  if (SWITCH_OFF_WORDS.includes(v)) return false;
  if (v !== "" && !SWITCH_ON_WORDS.includes(v)) {
    warn(`[env] WARNING: ${key} is set to an unrecognised value; the job stays ON. Use off/0/false/no to turn it off.`);
  }
  return true;
}

/**
 * Parse a keypair JSON (a 64-number byte array, as `solana-keygen` writes it) without echoing it.
 *
 * JSON.parse's SyntaxError quotes a window of the input (V8: ~10 chars each side of the bad token), and Node's crash
 * printer adds the whole offending source line. For a keypair that is secret-key bytes, so the parse error is replaced by
 * one that names only `source` (the variable name or file path). No position either: it depends on the digits before
 * the bad character, so it carries a little information about the key. Deliberately no `cause`: Node prints a cause's
 * message and stack too. Still a SyntaxError, so handlers and tests that match on it keep working.
 * A valid key returns exactly what `Uint8Array.from(JSON.parse(text))` did; size/curve checks stay in Keypair.fromSecretKey.
 */
export function parseSecretKeyJson(text: string, source: string): Uint8Array {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SyntaxError(
      `${source} is not valid JSON: expected the 64-number byte array from a ` +
        "`solana-keygen` keypair file (base58 is not accepted). The parse error is omitted because it can contain secret-key bytes.",
    );
  }
  return Uint8Array.from(parsed as number[]);
}

/**
 * The secret-key bytes a keeper entry point should sign with: the inline KEEPER_KEYPAIR JSON when set, else the file at
 * `keypairPath`. Errors name only the variable or the path (see parseSecretKeyJson). The entry points keep their own
 * default path and missing-file handling; this is the shared branch they all had.
 */
export function loadSecretKey(inline: string | undefined, keypairPath: string): Uint8Array {
  if (inline) return parseSecretKeyJson(inline, "KEEPER_KEYPAIR");
  return parseSecretKeyJson(readFileSync(keypairPath, "utf8"), `keypair file ${keypairPath}`);
}
