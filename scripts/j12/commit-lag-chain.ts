// J12 round 3: commit lag per push from CHAIN TRUTH (read-only; nothing is signed or sent).
//
// The 1 s account probe (commit-lag-probe.ts) samples about every 2.5 slots, so it cannot resolve a 2-slot SLO and misses
// pushes superseded between samples (round-2 council finding 2). This reads every landed transaction that touched each market
// in a window and, for every successful PushAuthMark on the market, finds the slot the pushed mark was committed:
//   - the SAME tx, when a successful PermissionlessCrank WITH observation on that market follows the push in it (lag 0);
//   - else the first later successful tx carrying such a crank on the market (lag = its slot - the push slot);
//   - else "uncommitted" (superseded by a newer push before any commit, or not committed by the window end + margin).
// A crank counts as a commit only if its instruction data equals the keeper's observation crank for that market (AUTH_MARK form),
// so a refresh (no-observation) crank never counts: conservative (a missed commit can only make the lag look larger).
//
// Usage: node --import tsx/esm scripts/j12/commit-lag-chain.ts <registry.json> <startISO> <endISO> <out.jsonl>
// Env: J12_RPC (default public devnet; the URL is never printed). Program ids from the run-script env.
import { Connection, PublicKey } from "@solana/web3.js";
import { readFileSync, writeFileSync } from "node:fs";
import { buildObservationCrankIx } from "../../src/cross-cluster/positioned-refresh.ts";
import { WRAPPER_PROGRAM_ID } from "../../src/program-ids.ts";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function bs58decode(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(B58.indexOf(c));
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 255n));
    n >>= 8n;
  }
  for (const c of s) {
    if (c !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

const [regPath, startIso, endIso, out] = process.argv.slice(2);
const conn = new Connection(process.env.J12_RPC ?? "https://api.devnet.solana.com", "confirmed");
const start = Date.parse(startIso) / 1000;
const end = Date.parse(endIso) / 1000;
const MARGIN_S = 120;
const reg = JSON.parse(readFileSync(regPath, "utf8"));
const markets: Array<{ label: string; addr: string }> = (reg.markets ?? reg).map((m: any) => ({
  label: String(m.symbol ?? m.label ?? m.name ?? m.slabAddress ?? m.marketAddress).split(" ")[0],
  addr: String(m.slabAddress ?? m.marketAddress ?? m.slab),
}));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function retry<T>(f: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i >= 8) throw e;
      await sleep(500 * 2 ** Math.min(i, 5));
    }
  }
}

const PUSH_TAG = 63;
const dummy = PublicKey.default;

type Op = { t: "p"; mark: bigint } | { t: "c" };
type Ev = { slot: number; sig: string; blockTime: number; ops: Op[] };

async function eventsFor(addr: string): Promise<Ev[]> {
  const market = new PublicKey(addr);
  const obsData = Buffer.from(buildObservationCrankIx(dummy, market, dummy).data).toString("hex");
  const sigs: Array<{ signature: string; slot: number; blockTime: number }> = [];
  let before: string | undefined;
  for (;;) {
    const page = await retry(() => conn.getSignaturesForAddress(market, { before, limit: 1000 }));
    if (page.length === 0) break;
    for (const s of page) {
      if (s.err === null && s.blockTime != null && s.blockTime >= start && s.blockTime <= end + MARGIN_S) sigs.push({ signature: s.signature, slot: s.slot, blockTime: s.blockTime });
    }
    const last = page[page.length - 1];
    if (last.blockTime != null && last.blockTime < start) break;
    before = last.signature;
  }
  const evs: Ev[] = [];
  const conc = 4;
  for (let i = 0; i < sigs.length; i += conc) {
    const batch = sigs.slice(i, i + conc);
    const txs = await Promise.all(batch.map((s) => retry(() => conn.getTransaction(s.signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }))));
    txs.forEach((tx, j) => {
      if (!tx || tx.meta?.err) return;
      const msg: any = tx.transaction.message;
      const keys: PublicKey[] = msg.staticAccountKeys ?? msg.accountKeys;
      const ixs: Array<{ programIdIndex: number; accounts?: number[]; accountKeyIndexes?: number[]; data: string | Uint8Array }> = msg.compiledInstructions ?? msg.instructions;
      const ops: Op[] = [];
      for (const ix of ixs) {
        if (!keys[ix.programIdIndex]?.equals(WRAPPER_PROGRAM_ID)) continue;
        const acc = (ix.accountKeyIndexes ?? ix.accounts ?? []).map((k) => keys[k]);
        if (!acc[1]?.equals(market)) continue;
        const data = typeof ix.data === "string" ? Buffer.from(bs58decode(ix.data)) : Buffer.from(ix.data);
        if (data[0] === PUSH_TAG && data.length >= 27) ops.push({ t: "p", mark: data.readBigUInt64LE(19) });
        else if (data.toString("hex") === obsData) ops.push({ t: "c" });
      }
      if (ops.length > 0) evs.push({ slot: batch[j].slot, sig: batch[j].signature, blockTime: batch[j].blockTime, ops });
    });
  }
  // getSignaturesForAddress is newest first; chain order is oldest first (same-slot order kept reversed back)
  return evs.reverse();
}

const rows: any[] = [];
for (const m of markets) {
  const evs = await eventsFor(m.addr);
  // Replay the market's landed ops in chain order. committed = the engine target (the mark the last commit crank took);
  // unknown until the first commit in the window, so pushes before it are a warm-up and not sampled.
  let committed: bigint | null = null;
  let lastPushed: bigint | null = null;
  let pending: Array<{ slot: number; t: number; sig: string; mark: bigint; row: any }> = [];
  for (const e of evs) {
    for (const op of e.ops) {
      if (op.t === "p") {
        lastPushed = op.mark;
        const inWin = e.blockTime >= start && e.blockTime <= end && committed !== null;
        const row: any = { m: m.label, a: m.addr.slice(0, 8), slot: e.slot, t: e.blockTime, sig: e.sig, mark: op.mark.toString(), how: "uncommitted", commitSlot: null, lag: null };
        if (committed !== null && op.mark === committed) {
          // a heartbeat of the mark the engine already holds: nothing to commit
          row.how = "already-committed";
          row.commitSlot = e.slot;
          row.lag = 0;
        } else {
          // a newer push makes every older pending mark one the engine never took
          for (const p of pending) if (p.row.how === "uncommitted") p.row.how = "superseded";
          pending = [];
          pending.push({ slot: e.slot, t: e.blockTime, sig: e.sig, mark: op.mark, row });
        }
        if (inWin) rows.push(row);
      } else {
        if (lastPushed !== null) committed = lastPushed;
        for (const p of pending) {
          if (p.mark === committed) {
            p.row.commitSlot = e.slot;
            p.row.lag = e.slot - p.slot;
            p.row.how = p.sig === e.sig ? "same-tx" : "later-crank";
          }
        }
        pending = [];
      }
    }
  }
  console.error(`${m.label}: ${rows.filter((r) => r.a === m.addr.slice(0, 8)).length} pushes`);
}
writeFileSync(out, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
