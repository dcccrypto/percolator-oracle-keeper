/**
 * lean/core.ts — small helpers on top of vendor/core2 (parsers, builders and money math of the rewritten Core): accounts that know their own address, scan filters, the size of a
 * transaction, log events and texts without secrets.
 */
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { LEG_SIZE, LegOff, MAGIC, MAX_LEGS, PORTFOLIO_HEADER_SIZE, PORTFOLIO_SIZE, PflOff, SIDE, parseMarket, parsePortfolio, type Leg, type Market, type Portfolio } from "./vendor/core2/index.js";

export type Mkt = Market & { key: string };
export type Pfl = Portfolio & { key: string };

const keys = new Map<string, PublicKey>();
/** the same address always gives the same object, whose text is computed once (the simulations ask for it all the time) */
export function keyOf(k: PublicKey | string): PublicKey {
  const s = typeof k === "string" ? k : k.toBase58(), had = keys.get(s); if (had) return had;
  const x = new PublicKey(s); Object.defineProperty(x, "toBase58", { value: () => s, enumerable: false }); if (keys.size > 50_000) keys.clear(); keys.set(s, x); return x;
}
export const readMarket = (key: PublicKey | string, data: Uint8Array): Mkt => ({ key: typeof key === "string" ? key : key.toBase58(), ...parseMarket(data) });
export const readPortfolio = (key: PublicKey | string, data: Uint8Array): Pfl => { const p = parsePortfolio(data); return { key: typeof key === "string" ? key : key.toBase58(), ...p, legs: p.legs.map((l) => ({ ...l, market: keyOf(l.market) })) }; };
export const mkt = (l: Pick<Leg, "market">): string => l.market.toBase58();
export const isOpen = (l: Pick<Leg, "side" | "rawBasis">): boolean => l.side !== SIDE.FLAT && l.rawBasis > 0n;

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const magicBytes = (() => { let n = BigInt(`0x${[0, 8, 16, 24].map((s) => ((MAGIC.PORTFOLIO >>> s) & 0xff).toString(16).padStart(2, "0")).join("")}`), out = ""; for (; n > 0n; n /= 58n) out = B58[Number(n % 58n)] + out; return out; })();
/** getProgramAccounts filters for "a portfolio whose place `place` is on `market`" */
export function portfolioLegFilters(market: PublicKey, place: number) {
  if (!Number.isInteger(place) || place < 0 || place >= MAX_LEGS) throw new RangeError(`portfolioLegFilters: place ${place} out of range`);
  return [{ dataSize: PORTFOLIO_SIZE }, { memcmp: { offset: PflOff.magic, bytes: magicBytes } }, { memcmp: { offset: PORTFOLIO_HEADER_SIZE + place * LEG_SIZE + LegOff.market, bytes: market.toBase58() } }];
}
/** getProgramAccounts filters for "every portfolio of this dex" */
export const portfolioDexFilters = (dex: PublicKey) => [{ dataSize: PORTFOLIO_SIZE }, { memcmp: { offset: PflOff.magic, bytes: magicBytes } }, { memcmp: { offset: PflOff.dex, bytes: dex.toBase58() } }];

/** a transaction may be this long */
export const TX_MAX = 1_232;
const compact = (n: number) => (n < 128 ? 1 : n < 16_384 ? 2 : 3);
/** bytes of the legacy transaction with these instructions, a compute-limit instruction and `signers` signatures */
export function txSize(ixs: readonly TransactionInstruction[], payer: PublicKey, signers = 1): number {
  const all = new Set([payer.toBase58(), "ComputeBudget111111111111111111111111111111"]); let body = 1 + 1 + 1 + 5;
  for (const i of ixs) { all.add(i.programId.toBase58()); for (const k of i.keys) all.add(k.pubkey.toBase58()); body += 1 + compact(i.keys.length) + i.keys.length + compact(i.data.length) + i.data.length; }
  return 1 + 64 * signers + 3 + compact(all.size) + 32 * all.size + 32 + 1 + body;
}

/** strips what must never reach a log: RPC api keys in a url query and Bearer tokens */
export const maskSecrets = (s: unknown): string => String(s).replace(/(api[-_]?key=)[^&\s"'`)<>]+/gi, "$1***").replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***");
/** the message of anything thrown, masked */
export const errText = (e: unknown): string => maskSecrets((e as { message?: unknown } | null | undefined)?.message ?? e);

/** one `sol_log_64_` line: the tag, the four words after it, and the program that logged it */
export interface LogEvent { tag: bigint; args: [bigint, bigint, bigint, bigint]; program: string | null }
const LINE = /^Program log: (0x[0-9a-f]{1,16}), (0x[0-9a-f]{1,16}), (0x[0-9a-f]{1,16}), (0x[0-9a-f]{1,16}), (0x[0-9a-f]{1,16})$/, INVOKE = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[(\d+)\]$/, EXIT = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) (?:success$|failed)/;
/** every event of a transaction's logs, or only those of one program */
export function decodeSolLog64(logs: readonly string[] | null | undefined, o: { program?: PublicKey } = {}): LogEvent[] {
  const out: LogEvent[] = [], stack: string[] = [], only = o.program?.toBase58();
  for (const line of logs ?? []) {
    if (typeof line !== "string") continue;
    const inv = INVOKE.exec(line); if (inv) { const d = Number(inv[2]); if (d >= 1 && d <= 64) { stack.length = Math.min(stack.length, d - 1); stack.push(inv[1]); } continue; }
    const ex = EXIT.exec(line); if (ex) { const at = stack.lastIndexOf(ex[1]); if (at >= 0) stack.length = at; continue; }
    const m = LINE.exec(line); if (!m) continue;
    const program = stack.at(-1) ?? null; if (only && program !== only) continue;
    const w = m.slice(1, 6).map(BigInt); out.push({ tag: w[0], args: [w[1], w[2], w[3], w[4]], program });
  }
  return out;
}
