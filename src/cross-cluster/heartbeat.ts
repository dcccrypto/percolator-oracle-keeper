/**
 * Dead-man heartbeat (v2.2 devnet readiness item 9).
 *
 * `GET /heartbeat` on the keeper's health port answers 200 only while the keeper is demonstrably doing its job, and 503
 * otherwise, with a tiny body (no market data, no endpoints, no keys) so it can be polled by an outside monitor — the
 * other keeper hosts, an uptime checker — without exposing /health. A DEAD-MAN signal: silence (connection refused,
 * timeout) and 503 both mean "page someone"; only a fresh 200 means alive. That outside poll is the real dead-man: a hung
 * or killed process cannot report its own death.
 *
 * Alive = all of
 *   - the main loop finished a cycle within `maxCycleAgeMs`            (KEEPER_HEARTBEAT_MAX_CYCLE_AGE_MS,
 *                                                                        default max(60 s, 20 x CC_INTERVAL_MS))
 *   - a push went out within `maxPushAgeMs` while there are pushable markets (KEEPER_HEARTBEAT_MAX_PUSH_AGE_MS, default
 *     10 min; 0 = do not require pushes; skipped in dry-run, where nothing is sent)
 *   - past the boot grace (`graceMs`, KEEPER_HEARTBEAT_GRACE_MS, default 3 min) both checks count from process start.
 *
 * In-process watchdog (`DeadmanWatch`): re-evaluates every `checkMs` and reconciles ONE critical `keeper-deadman` alert
 * through the AlertSink, so it reaches the log, the webhook/Telegram if configured, and the paging hook if configured
 * (page-hook.ts, off by default). It catches a loop that is alive but not cycling / not pushing; it cannot catch process
 * death, which is what the outside poll is for. Alert-only: it never restarts, signals or changes anything.
 */
import type { Alert } from "./alerting.ts";

export interface HeartbeatConfig {
  maxCycleAgeMs: number;
  /** 0 = pushes are not required. */
  maxPushAgeMs: number;
  graceMs: number;
  checkMs: number;
}

export interface HeartbeatInput {
  nowMs: number;
  startedAt: number;
  lastCycleAt: number | null;
  lastSuccessfulPushAt: number | null;
  dryRun: boolean;
  /** Markets the push loop can push (registered minus terminal). 0 = nothing to push, so no push is required. */
  pushableMarkets: number;
}

export interface HeartbeatVerdict {
  alive: boolean;
  reasons: string[];
  body: {
    alive: boolean;
    uptimeSec: number;
    lastCycleAgoSec: number | null;
    lastPushAgoSec: number | null;
    pushRequired: boolean;
    reasons: string[];
    instance: string;
  };
}

type Env = Readonly<Record<string, string | undefined>>;

function envMs(env: Env, name: string, fallback: number, allowZero: boolean): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const t = raw.trim();
  if (!/^\d+$/.test(t)) throw new Error(`${name}="${raw}" must be a decimal integer number of milliseconds`);
  const n = Number(t);
  if (!Number.isSafeInteger(n) || (!allowZero && n === 0)) throw new Error(`${name}="${raw}" must be ${allowZero ? ">= 0" : "> 0"}`);
  return n;
}

export function heartbeatConfigFromEnv(env: Env, intervalMs: number): HeartbeatConfig {
  return {
    maxCycleAgeMs: envMs(env, "KEEPER_HEARTBEAT_MAX_CYCLE_AGE_MS", Math.max(60_000, 20 * intervalMs), false),
    maxPushAgeMs: envMs(env, "KEEPER_HEARTBEAT_MAX_PUSH_AGE_MS", 10 * 60_000, true),
    graceMs: envMs(env, "KEEPER_HEARTBEAT_GRACE_MS", 3 * 60_000, true),
    checkMs: envMs(env, "KEEPER_HEARTBEAT_CHECK_MS", 15_000, false),
  };
}

const agoSec = (nowMs: number, t: number | null): number | null => (t === null ? null : Math.max(0, Math.floor((nowMs - t) / 1000)));

/** Pure verdict. A clock step backwards reads as age 0 (never as "dead"), a step forwards as old (fail toward paging). */
export function evaluateHeartbeat(i: HeartbeatInput, cfg: HeartbeatConfig, instance = "keeper"): HeartbeatVerdict {
  const reasons: string[] = [];
  const pastGrace = i.nowMs - i.startedAt >= cfg.graceMs;
  const cycleRef = i.lastCycleAt ?? (pastGrace ? i.startedAt : null);
  if (cycleRef !== null && i.nowMs - cycleRef > cfg.maxCycleAgeMs) {
    reasons.push(i.lastCycleAt === null ? `no cycle completed in ${Math.floor((i.nowMs - i.startedAt) / 1000)}s since start` : `last cycle ${agoSec(i.nowMs, i.lastCycleAt)}s ago (max ${Math.floor(cfg.maxCycleAgeMs / 1000)}s)`);
  }
  const pushRequired = cfg.maxPushAgeMs > 0 && !i.dryRun && i.pushableMarkets > 0;
  if (pushRequired) {
    const pushRef = i.lastSuccessfulPushAt ?? (pastGrace ? i.startedAt : null);
    if (pushRef !== null && i.nowMs - pushRef > cfg.maxPushAgeMs) {
      reasons.push(i.lastSuccessfulPushAt === null ? `no push sent since start (${i.pushableMarkets} pushable market(s))` : `last push ${agoSec(i.nowMs, i.lastSuccessfulPushAt)}s ago (max ${Math.floor(cfg.maxPushAgeMs / 1000)}s, ${i.pushableMarkets} pushable market(s))`);
    }
  }
  const alive = reasons.length === 0;
  return {
    alive,
    reasons,
    body: {
      alive,
      uptimeSec: Math.max(0, Math.floor((i.nowMs - i.startedAt) / 1000)),
      lastCycleAgoSec: agoSec(i.nowMs, i.lastCycleAt),
      lastPushAgoSec: agoSec(i.nowMs, i.lastSuccessfulPushAt),
      pushRequired,
      reasons,
      instance,
    },
  };
}

/** The `keeper-deadman` alert set for one verdict (empty when alive). */
export function deadmanAlerts(v: HeartbeatVerdict, subject: string): Alert[] {
  if (v.alive) return [];
  return [{ kind: "keeper-deadman", severity: "critical", subject, message: `keeper heartbeat failing: ${v.reasons.join("; ")}` }];
}

export interface DeadmanSink {
  reconcile(scope: string, active: Alert[]): Promise<unknown>;
}

/** In-process watchdog: reconciles the `keeper-deadman` alert every `checkMs`. Alert-only; the timer is unref'd. */
export class DeadmanWatch {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  lastVerdict: HeartbeatVerdict | null = null;

  constructor(
    private readonly read: () => HeartbeatInput,
    private readonly cfg: HeartbeatConfig,
    private readonly sink: DeadmanSink,
    private readonly subject: string,
    private readonly instance = "keeper",
  ) {}

  /** One evaluation + reconcile. Never throws. */
  async tick(): Promise<HeartbeatVerdict | null> {
    if (this.running) return this.lastVerdict; // a slow sink must not stack ticks
    this.running = true;
    try {
      const v = evaluateHeartbeat(this.read(), this.cfg, this.instance);
      this.lastVerdict = v;
      await this.sink.reconcile("deadman", deadmanAlerts(v, this.subject));
      return v;
    } catch {
      return this.lastVerdict;
    } finally {
      this.running = false;
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.cfg.checkMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
