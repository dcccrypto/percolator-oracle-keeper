/**
 * lean/tx.ts — simulate / send / confirm for the Lean keeper.
 *
 * Semantics follow Toly's scripts/_lean-lib.ts `sendTx`: a transaction that may have landed is NEVER rebuilt unless its
 * blockhash has provably expired; a program error is never retried; transport hiccups while polling are swallowed.
 * Everything goes through the `Connection` it is given, so the RPC failover (src/rpc-failover.ts) applies to every call.
 */
import { ComputeBudgetProgram, Connection, Keypair, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { errText, leanErrorName } from "./vendor/percolator-cli/lean/index.js";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The Lean core's custom program error code inside an error text / simulation error, or null. */
export function customCode(e: unknown): number | null {
  const s = typeof e === "string" ? e : errText(e);
  const hex = /custom program error: 0x([0-9a-fA-F]+)/.exec(s);
  if (hex) return parseInt(hex[1], 16);
  const dec = /"Custom":\s*(\d+)/.exec(s);
  return dec ? Number(dec[1]) : null;
}
/** "123 stalePortfolioLeg" for a program error, else the first 160 characters of the (masked) text. */
export function errLabel(e: unknown): string {
  const c = customCode(e);
  return c === null ? errText(e).replace(/\s+/g, " ").slice(0, 160) : `${c} ${leanErrorName(c)}`;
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
  return { err: c === null ? JSON.stringify(r.value.err) : `${c} ${leanErrorName(c)} ${JSON.stringify(r.value.err)}`, logs: r.value.logs ?? [] };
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
