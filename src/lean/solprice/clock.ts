/**
 * How far this machine's clock may be behind, without any price service: four public time servers of four companies, asked by SNTP (RFC 4330). Used where fewer than two sources write a time of their own (settings.ts, `needsClock`).
 * A server writes when our question came. It can not have come before we sent it, so our clock is behind by no more than that time minus ours at the sending, whatever the way took: a slow way makes the number larger, never smaller.
 * The second largest of at least three counts: one server that is wrong, either way, changes nothing. Fewer than three: nobody knows (undefined), and then there is no price for orders.
 * The answers are not signed, so whoever sits on the home's own line could write them. What he can win with that is little: the words of pools are dated by blocks on this same clock, as the orders are, and need no true time (POOLS.md).
 */
import { randomBytes } from "node:crypto";
import * as dgram from "node:dgram";

export const TIME_HOSTS = ["time.cloudflare.com", "time.google.com", "time.apple.com", "time.aws.com"];
/** each is asked so often, one after the other; what it said counts for so long; no answer by then is none */
export const EVERY_MS = 5_000, COUNTS_MS = 15_000, ANSWER_MS = 1_500;
const LEAST = 3, TO_1970 = 2_208_988_800;

/** ms: our clock is behind by no more than this, by one server. Throws when there is no answer that counts */
export function sntp(host: string, now: () => number = Date.now): Promise<number> {
  const [name, port = "123"] = host.split(":"), nonce = randomBytes(8), ask = Buffer.alloc(48); ask[0] = 0x23; nonce.copy(ask, 40);
  return new Promise((done, fail) => {
    const s = dgram.createSocket("udp4"); let sent = 0, over = false; const end = (f: () => void) => { if (over) return; over = true; clearTimeout(t); s.close(); f(); }, t = setTimeout(() => end(() => fail(new Error("silent"))), ANSWER_MS);
    s.on("error", () => end(() => fail(new Error("away"))));
    s.on("message", (m) => {
      // not to our question: it does not end the waiting
      if (m.length < 48 || !m.subarray(24, 32).equals(nonce)) return;
      const at = (m.readUInt32BE(32) - TO_1970) * 1_000 + (m.readUInt32BE(36) / 2 ** 32) * 1_000;
      // it says itself that it has no time: not set (leap 3), no server's answer, or stratum 0 or more than 15
      if (m[0]! >> 6 === 3 || (m[0]! & 7) !== 4 || m[1]! < 1 || m[1]! > 15 || !(at > 0)) return end(() => fail(new Error("no time"))); end(() => done(at - sent));
    });
    // (a name that nobody knows comes here as an error)
    s.connect(Number(port), name!, ((e?: Error) => { if (e || over) return end(() => fail(new Error("away"))); sent = now(); s.send(ask); }) as () => void);
  });
}

export class Clock {
  private said = new Map<string, { t: number; ms: number }>(); private on = true;
  constructor(private env: { now(): number; sleep(ms: number): Promise<void> }, private hosts: readonly string[] = TIME_HOSTS, private ask: (host: string) => Promise<number> = (h) => sntp(h, env.now)) {}
  async one(host: string): Promise<void> { try { const ms = await this.ask(host); this.said.set(host, { t: this.env.now(), ms }); } catch { /* what it said before counts until it is too old */ } }
  /** all at once, and from then on one after the other */
  start(): void { this.hosts.forEach((h, i) => void (async () => { await this.one(h); await this.env.sleep((i * EVERY_MS) / this.hosts.length); while (this.on) { await this.env.sleep(EVERY_MS); await this.one(h); } })()); }
  stop(): void { this.on = false; }
  slow(): number | undefined { const now = this.env.now(), l = [...this.said.values()].filter((x) => x.t <= now && now - x.t <= COUNTS_MS).map((x) => x.ms).sort((a, b) => b - a); return l.length < LEAST ? undefined : Math.max(0, Math.ceil(l[1]!)); }
}
