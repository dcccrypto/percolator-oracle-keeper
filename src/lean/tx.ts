/**
 * lean/tx.ts — simulate / send / confirm for the Lean keeper.
 *
 * Semantics follow Toly's scripts/_lean-lib.ts `sendTx`: a transaction that may have landed is NEVER rebuilt unless its
 * blockhash has provably expired; a program error is never retried; transport hiccups while polling are swallowed.
 * Everything goes through the `Connection` it is given, so the RPC failover (src/rpc-failover.ts) applies to every call.
 */
import { ComputeBudgetProgram, Connection, Keypair, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { errText, leanErrorName } from "./vendor/percolator-cli/lean/index.js";
import { LERR as LAUNCHER_ERR } from "./vendor/companions/launcher.js";
import { RERR as RELAY_ERR } from "./vendor/companions/feedrelay.js";
import { RERR as RC_ERR } from "./vendor/companions/risk.js";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The Lean core's custom program error code inside an error text / simulation error, or null. */
export function customCode(e: unknown): number | null {
  const s = typeof e === "string" ? e : errText(e);
  const hex = /custom program error: 0x([0-9a-fA-F]+)/.exec(s);
  if (hex) return parseInt(hex[1], 16);
  const dec = /"Custom":\s*(\d+)/.exec(s);
  return dec ? Number(dec[1]) : null;
}
// ---- companion error bands (specs/README.md): a code alone can be ambiguous (980/981: FeedRelay notUpgradeAuth/notPinnable vs PositionCustody), so it is
// resolved by the FAILING PROGRAM when it is known (registerCompanionPrograms + the "Program <id> failed" log line). Names come from the vendored client
// tables; companions this keeper does not vendor (custody, beta-gate, earn-tranche, long-tail-vault, buffer-tranche) are labelled by band only.
export type CompanionName = "launcher" | "betaGate" | "feedRelay" | "positionCustody" | "earnTranche" | "riskController" | "longTailVault" | "bufferTranche";
export interface CompanionBand { ranges: readonly (readonly [number, number])[]; names: Readonly<Record<string, number>> | null }
export const COMPANION_BANDS: Readonly<Record<CompanionName, CompanionBand>> = {
  launcher: { ranges: [[900, 919], [1090, 1099], [1130, 1135]], names: LAUNCHER_ERR },
  betaGate: { ranges: [[920, 939]], names: null },
  feedRelay: { ranges: [[960, 979], [980, 981]], names: RELAY_ERR },
  positionCustody: { ranges: [[980, 999]], names: null },
  earnTranche: { ranges: [[1000, 1019], [1100, 1115]], names: null },
  riskController: { ranges: [[1020, 1039]], names: RC_ERR },
  longTailVault: { ranges: [[1040, 1059], [1120, 1127]], names: null },
  bufferTranche: { ranges: [[1060, 1089]], names: null },
};
export interface CompanionError { companion: CompanionName | null; code: number; name: string }
const inBand = (b: CompanionBand, c: number) => b.ranges.some(([lo, hi]) => c >= lo && c <= hi);
const bandName = (b: CompanionBand, c: number) => (b.names ? Object.entries(b.names).filter(([, v]) => v === c).map(([k]) => k).join(" | ") || `unnamed(${c})` : `unvendored(${c})`);
/** With `companion`, only that companion's band; without, a code of exactly one companion resolves to it and a shared code is "ambiguous". Null outside every band. */
export function describeCompanionError(code: number, companion?: CompanionName): CompanionError | null {
  if (companion) { const b = COMPANION_BANDS[companion]; return inBand(b, code) ? { companion, code, name: bandName(b, code) } : null; }
  const hits = (Object.entries(COMPANION_BANDS) as [CompanionName, CompanionBand][]).filter(([, b]) => inBand(b, code));
  if (!hits.length) return null;
  if (hits.length === 1) return { companion: hits[0][0], code, name: bandName(hits[0][1], code) };
  return { companion: null, code, name: `ambiguous: ${hits.map(([c, b]) => `${c}.${bandName(b, code)}`).join(" | ")}` };
}
const programs = new Map<string, CompanionName>();
/** tell the error map which program id is which companion in this deployment (the keeper registers its relay / RC / launcher programs at start-up) */
export function registerCompanionPrograms(m: Partial<Record<CompanionName, { toBase58(): string }>>): void {
  for (const [n, k] of Object.entries(m) as [CompanionName, { toBase58(): string } | undefined][]) if (k) programs.set(k.toBase58(), n);
}
/**
 * the program that raised a custom error, from "Program <id> failed: custom program error: 0x.." in the logs / message. A CPI chain logs the origin first and every caller
 * after it with the same code, so the origin is the FIRST failure line that carries the transaction's code (default: `customCode(e)`); with no such line, the last one.
 */
export function failingProgramOf(e: unknown, logs?: readonly string[], code: number | null = customCode(e)): string | null {
  const parts: string[] = [...(logs ?? [])];
  if (e && typeof e === "object") { const o = e as { message?: unknown; logs?: unknown }; if (Array.isArray(o.logs)) parts.push(...o.logs.map(String)); if (typeof o.message === "string") parts.push(o.message); }
  else if (typeof e === "string") parts.push(e);
  const fails = [...parts.join("\n").matchAll(/Program (\w{32,44}) failed: custom program error: 0x([0-9a-f]+)/gi)].map((m) => ({ id: m[1], code: parseInt(m[2], 16) }));
  if (fails.length === 0) return null;
  return (code === null ? undefined : fails.find((f) => f.code === code))?.id ?? fails[fails.length - 1].id;
}
/** "123 stalePortfolioLeg" for a core error, "980 feedRelay.notUpgradeAuth" for a companion error (by the failing program), else the first 160 characters of the (masked) text. */
export function errLabel(e: unknown, logs?: readonly string[]): string {
  const c = customCode(e);
  if (c === null) return errText(e).replace(/\s+/g, " ").slice(0, 160);
  const pid = failingProgramOf(e, logs, c), ce = describeCompanionError(c, (pid ? programs.get(pid) : undefined));
  return ce ? `${c} ${ce.companion ? `${ce.companion}.${ce.name}` : ce.name}` : `${c} ${leanErrorName(c)}`;
}

const isConfirmed = (st: { confirmationStatus?: string | null } | null | undefined) => !!st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized");

export interface SimResult { err: string | null; logs: string[] }

/** RPC simulation of exactly what would be sent. `err` null = ok, else the program error (code + name). */
export async function simulateIxs(conn: Connection, payer: Keypair, ixs: TransactionInstruction[], cuLimit: number): Promise<SimResult> {
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: blockhash }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }), ...ixs);
  const r = await conn.simulateTransaction(tx);
  if (!r.value.err) return { err: null, logs: r.value.logs ?? [] };
  const c = customCode(JSON.stringify(r.value.err));
  return { err: c === null ? JSON.stringify(r.value.err) : `${errLabel(JSON.stringify(r.value.err), r.value.logs ?? [])} ${JSON.stringify(r.value.err)}`, logs: r.value.logs ?? [] };
}

/** confirm-poll interval; the entry point sets it from LEAN_CONFIRM_POLL_MS (free public endpoints allow ~10 getSignatureStatuses per 10 s) */
export const txDefaults = { pollMs: 400 };

export interface SendOpts { pollMs?: number; maxAttempts?: number; expiredProcessedChecks?: number; backoffMs?: number }

/** Send + confirm with a fresh blockhash. Retries only transport-level problems / an expired blockhash. */
export async function sendIxs(conn: Connection, payer: Keypair, ixs: TransactionInstruction[], cuLimit: number, signers: Keypair[] = [], opt: SendOpts = {}): Promise<string> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < (opt.maxAttempts ?? 4); attempt++) {
    try {
      const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
      const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: blockhash }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }), ...ixs);
      // sign with the payer and with the extra keys that SOME instruction asks to sign: web3.js throws "unknown signer" for a key no
      // instruction needs (the price loop always offers the oracle key; on devnet the feed writer is a different key, so its pushes
      // that carry no extra instruction would all fail)
      const needed = new Set(ixs.flatMap((i) => i.keys.filter((k) => k.isSigner).map((k) => k.pubkey.toBase58())));
      const uniq = new Map<string, Keypair>([[payer.publicKey.toBase58(), payer]]);
      for (const s of signers) if (needed.has(s.publicKey.toBase58())) uniq.set(s.publicKey.toBase58(), s);
      tx.sign(...uniq.values());
      const raw = tx.serialize();
      const sig = await conn.sendRawTransaction(raw, { preflightCommitment: "confirmed", maxRetries: 0 });
      let expiredProcessed = 0;
      for (let i = 0; ; i++) {
        await sleep(opt.pollMs ?? txDefaults.pollMs);
        const st = (await conn.getSignatureStatuses([sig]).catch(() => null))?.value[0];
        if (st?.err) throw new Error(`transaction failed: ${JSON.stringify(st.err)} (${sig})`);
        if (isConfirmed(st)) return sig;
        if (i % 4 === 3) {
          const h = await conn.getBlockHeight("confirmed").catch(() => 0);
          if (h > lastValidBlockHeight + 5) {
            const fin = (await conn.getSignatureStatuses([sig], { searchTransactionHistory: true })).value[0];
            if (fin?.err) throw new Error(`transaction failed: ${JSON.stringify(fin.err)} (${sig})`);
            if (isConfirmed(fin)) return sig;
            if (fin) {
              if (++expiredProcessed >= (opt.expiredProcessedChecks ?? 20)) throw new Error(`UNCONFIRMED: ${sig} is still only "processed" after its blockhash expired; outcome unknown`);
              continue;
            }
            throw new Error("block height exceeded");
          }
          await conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => undefined);
        }
      }
    } catch (e) {
      lastErr = e;
      const t = errText(e);
      // never retry a program error / an unconfirmed-but-possibly-landed transaction
      if (/transaction failed|UNCONFIRMED|custom program error|"Custom"/.test(t)) throw e;
      if (attempt + 1 < (opt.maxAttempts ?? 4)) await sleep(opt.backoffMs ?? 1_000);
    }
  }
  throw lastErr;
}
