/** The accounts of fixtures/launch.json (made by the real programs, e2e/capture.ts), and a node that answers from a map. For tests only. */
import * as fs from "node:fs";
import { Keypair, PublicKey, type Connection } from "@solana/web3.js";
import { Chain, type Acct } from "../chain.js";
import type { Pins } from "../registry.js";

const j = JSON.parse(fs.readFileSync(new URL("./launch.json", import.meta.url), "utf8")), id = (n: string) => new PublicKey(j.ids[n]);
export const SLOT: number = j.slot, UNIX = BigInt(j.unix), OWNER = new PublicKey(j.owner), CREATOR = new PublicKey(j.creator);
export type Name = "launcherCfg" | "record" | "market" | "relay" | "feed" | "riskCfg" | "long" | "short";
export const keyOfAccount = (n: Name): PublicKey => new PublicKey(j.accounts[n].key);
/** a fresh copy; `edit` changes its bytes */
export function account(n: Name, edit?: (b: Buffer) => void, o: { owner?: PublicKey; slot?: number } = {}): Acct { const a = j.accounts[n], data = Buffer.from(a.data, "base64"); edit?.(data); return { data, owner: o.owner ?? new PublicKey(a.owner), lamports: a.lamports, slot: o.slot ?? SLOT }; }
export const pins = (o: Partial<Pins> = {}): Pins => ({ percolator: id("percolator"), dex: new PublicKey(j.dex), launcher: id("launcher"), launcherCfgs: [keyOfAccount("launcherCfg")], feedRelay: id("feed_relay"), oracleAdapter: id("oracle_adapter"), riskController: id("risk_controller"), official: [], ...o });
/** a clock that only moves when told, and a log */
export const bench = () => { const b = { ms: 1_000_000, lines: [] as string[], now: () => b.ms, log: (l: string) => { b.lines.push(l); } }; return b; };
export const payer = Keypair.generate();
/** a Chain on a hand-made connection */
export const chainOf = (conn: Record<string, (...a: any[]) => unknown>, now: () => number, perMin = 6_000): Chain => { const c = new Chain({ conn: Object.fromEntries(Object.entries<(...a: any[]) => unknown>({ getLatestBlockhash: () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_150 }), ...conn }).map(([k, f]) => [k, async (...a: any[]) => f(...a)])) as unknown as Connection, payer, now, perMin }); c.slot = 1_000; return c; };
