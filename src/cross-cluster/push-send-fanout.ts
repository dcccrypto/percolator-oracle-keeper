/**
 * cross-cluster/push-send-fanout.ts — re-send the SAME signed push tx through a second devnet RPC.
 *
 * WHY: run 7 (side gate, 13:35-14:35 GMT 2026-12-08) lost 14 of 371 sends: the RPC accepted them (a signature came back)
 * but they never appeared on chain on either the Helius or the public devnet endpoint. Sends use maxRetries 0 on purpose
 * (a node rebroadcast seconds later lands after its successor and reverts Custom(19)), so a lost first delivery is only
 * replaced by the next push, ~8-10 s later with the gate on.
 *
 * WHAT: right after the primary sendRawTransaction succeeds, post the identical serialized tx (same signature) to the
 * other devnet endpoints that the failover has already vetted (genesis-matched, confirmed fresh, not down). Fire-and-forget:
 * never awaited, never throws, never changes the primary result. Same signature = the cluster de-duplicates it, so this
 * cannot create a second, later tx; a copy that lands after a newer push is the same tx and is ordered by the leader.
 *
 * FLAG: KEEPER_PUSH_SEND_FANOUT=on (default off).
 */
import { redactUrl } from "../rpc-failover.ts";

export interface FanoutEndpoint {
  url: string;
  ok: boolean; // vetted: genesis ok, confirmed fresh, not down/refused
}

type Provider = () => FanoutEndpoint[];
let provider: Provider | null = null;
export const pushSendFanoutStats = { attempted: 0, accepted: 0, failed: 0 };

export function pushSendFanoutEnabled(env: { KEEPER_PUSH_SEND_FANOUT?: string } = process.env): boolean {
  return (env.KEEPER_PUSH_SEND_FANOUT ?? "off").toLowerCase() === "on";
}

export function setPushSendFanoutProvider(p: Provider | null): void {
  provider = p;
}

/** Extra endpoints to re-send to: vetted ones only, at most MAX_EXTRA. */
const MAX_EXTRA = 2;
export function fanoutTargets(): FanoutEndpoint[] {
  if (!provider || !pushSendFanoutEnabled()) return [];
  try {
    return provider().filter((e) => e.ok).slice(0, MAX_EXTRA);
  } catch {
    return [];
  }
}

export function fanoutSignedPush(raw: Uint8Array, fetchImpl: typeof fetch = fetch, timeoutMs = 3_000): void {
  const targets = fanoutTargets();
  if (targets.length === 0) return;
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "sendTransaction",
    params: [Buffer.from(raw).toString("base64"), { encoding: "base64", skipPreflight: true, maxRetries: 0 }],
  });
  for (const t of targets) {
    pushSendFanoutStats.attempted++;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    fetchImpl(t.url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: ctl.signal })
      .then(async (res) => {
        const j = (await res.json().catch(() => null)) as { result?: unknown; error?: unknown } | null;
        if (res.ok && j && typeof j.result === "string") pushSendFanoutStats.accepted++;
        else pushSendFanoutStats.failed++;
      })
      .catch(() => {
        pushSendFanoutStats.failed++;
      })
      .finally(() => clearTimeout(timer));
  }
}

export function pushSendFanoutHealth(): Record<string, unknown> | null {
  if (!pushSendFanoutEnabled()) return null;
  return { ...pushSendFanoutStats, targets: fanoutTargets().map((t) => redactUrl(t.url)) };
}
