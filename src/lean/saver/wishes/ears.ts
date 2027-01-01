/**
 * saver/wishes/ears.ts — what the nodes tell without being asked. Three subscriptions to each node, however many markets and seats there are:
 *   seats   every seat of the RiskController in which its owner asks for a close (byte 6 = 1), whenever it is written
 *   logs    every confirmed transaction of the RiskController: whether ours landed, and which one wrote a wish
 *   hash    the RecentBlockhashes account: a blockhash to sign on, the slot, and a sign of life in every slot
 * A wish that is told is read from the chain before anything is sent, and one ear that tells is enough. A refusal, a hash or a slot is taken as it is told: it costs a try. An ear that says nothing for SILENT_MS is opened again.
 */
import bs58 from "bs58";
import type { PublicKey } from "@solana/web3.js";
import { SEAT_SIZE } from "../../rewrite/vendor/companions/orders.js";
import type { Clock } from "../nodes.js";

export interface Told {
  wish(node: number, seat: string, data: Buffer, slot: number): void;
  heard(node: number, sig: string, err: unknown, logs: readonly string[], slot: number): void;
  hash(node: number, hash: string, slot: number): void;
  /** it hears the wishes now, or not any more */ up(node: number, is: boolean): void;
}
/** opens the ear of a node, until `stop` */ export type Listen = (node: number, told: Told, stop: AbortSignal) => void;

/** seats whose owner asks for a close: for the subscription and for the list */
export const ASKING = [{ dataSize: SEAT_SIZE }, { memcmp: { offset: 6, bytes: bs58.encode(Uint8Array.of(1)) } }];
const HASHES = "SysvarRecentB1ockHashes11111111111111111111", SILENT_MS = 8_000, FIRST_MS = 250, MOST_MS = 15_000, /** an ear that was open for so long begins again after the shortest pause */ GOOD_MS = 30_000, CHECK_MS = 1_000;

/** the part of a WebSocket that is used here */
export interface Socket { send(x: string): void; close(): void; onopen: (() => void) | null; onmessage: ((e: { data: unknown }) => void) | null; onclose: (() => void) | null; onerror: ((e: unknown) => void) | null }

/** ears over real websockets. `urls`: one for each node. No address is ever logged: it may hold a key */
export function sockets(o: { urls: readonly string[]; program: PublicKey; clock: Clock; log: (l: string) => void; open?: (url: string) => Socket }): Listen {
  const open = o.open ?? ((url) => new WebSocket(url) as unknown as Socket), program = o.program.toBase58();
  const asks = [
    ["accountSubscribe", [HASHES, { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 48 } }]],
    ["programSubscribe", [program, { encoding: "base64", commitment: "confirmed", filters: ASKING }]],
    ["logsSubscribe", [{ mentions: [program] }, { commitment: "confirmed" }]],
  ] as const, [HASH, SEATS, LOGS] = [1, 2, 3];
  /** one connection, until it ends; gives back for how long it was open */
  const once = (node: number, told: Told, stop: AbortSignal): Promise<number> => new Promise((done) => {
    const { clock } = o, born = clock.now(), subs = new Map<number, number>(); let alive = born, over = false, up = false, s: Socket;
    const end = (): void => { if (over) return; over = true; stop.removeEventListener("abort", end); if (up) told.up(node, false); try { s?.close(); } catch { /* it is closed */ } done(clock.now() - born); };
    const take = (m: any): void => {
      if (m?.id !== undefined) { // the answer to a subscription
        if (typeof m.result === "number") { subs.set(m.result, m.id); if (m.id === SEATS) { up = true; told.up(node, true); } return; }
        o.log(`EAR ${node + 1}: ${asks[m.id - 1]?.[0] ?? "?"} refused: ${String(m.error?.message ?? "").slice(0, 100)}`); if (m.id !== LOGS) end(); /* (without the logs it is asked what became of a transaction) */ return;
      }
      const what = subs.get(m?.params?.subscription), r = m?.params?.result, slot = r?.context?.slot; if (what === undefined || typeof slot !== "number" || !r.value) return;
      const bytes = (x: any): Buffer => Buffer.from(String(x?.data?.[0] ?? ""), "base64");
      if (what === HASH) { const b = bytes(r.value); if (b.length < 40) return; alive = clock.now(); told.hash(node, bs58.encode(b.subarray(8, 40)), slot); }
      else if (what === SEATS) told.wish(node, String(r.value.pubkey), bytes(r.value.account), slot);
      else told.heard(node, String(r.value.signature), r.value.err ?? null, Array.isArray(r.value.logs) ? r.value.logs : [], slot);
    };
    try { s = open(o.urls[node]); } catch { return end(); } stop.addEventListener("abort", end);
    s.onopen = () => asks.forEach(([method, params], i) => s.send(JSON.stringify({ jsonrpc: "2.0", id: i + 1, method, params })));
    s.onmessage = (e) => { if (over) return; let m: unknown; try { m = JSON.parse(String(e.data)); } catch { return; } take(m); };
    s.onclose = s.onerror = end;
    void (async () => { while (!over) { await clock.sleep(CHECK_MS); if (!over && clock.now() - alive > SILENT_MS) { o.log(`EAR ${node + 1} is silent: opened again`); end(); } } })();
  });
  return (node, told, stop) => void (async () => { for (let pause = FIRST_MS; !stop.aborted; ) { const lived = await once(node, told, stop); if (lived >= GOOD_MS) pause = FIRST_MS; await o.clock.sleep(pause); pause = Math.min(MOST_MS, pause * 2); } })();
}

/** the websocket of a node: the same address, unless it is named */
export const socketOf = (url: string): string => url.replace(/^http/, "ws");
