/**
 * Paging hook (v2.2 devnet readiness item 9): hand CRITICAL alerts (and their RESOLVED) to an operator-owned pager.
 *
 * ALERT-ONLY and OFF BY DEFAULT. The hook never changes what the keeper does (no restart, no tx, no flag), and it never
 * talks to the network itself: there is deliberately no built-in HTTP/Telegram/PagerDuty client here. It can only
 *
 *   KEEPER_PAGE_HOOK=off                (default; also unset / empty)
 *   KEEPER_PAGE_HOOK=file:/abs/path     append one JSON line per page to a local file (a sidecar / log shipper reads it)
 *   KEEPER_PAGE_HOOK=cmd:/abs/path      run an operator-owned executable, the JSON page on stdin, no shell, no args,
 *                                       a minimal env (PATH, HOME only: never the keeper's keys / RPC URLs), 10 s timeout
 *
 * Anything else (a relative path, an http(s) URL, an unknown scheme) refuses the boot: a pager that silently does nothing
 * is worse than none. KEEPER_PAGE_MIN_SEVERITY (critical | warn, default critical) sets what is paged.
 *
 * Delivery never blocks the keeper loop and never throws into it: pages are queued on one promise chain, at most
 * PAGE_QUEUE_CAP pending (beyond that they are dropped with one log line), and a failed page is logged without the
 * hook path's arguments or the page body.
 */
import { appendFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import path from "node:path";

export type PageSeverity = "critical" | "warn";

export interface PageEvent {
  /** "PAGE" when an alert fires, "RESOLVED" when a paged alert clears. */
  tag: "PAGE" | "RESOLVED";
  kind: string;
  severity: string;
  subject: string;
  message: string;
  /** ISO time the page was raised. */
  at: string;
  /** Free-form source: "alert" (the AlertSink) or "deadman" (the heartbeat watchdog). */
  source: string;
  /** BUILDTAG / host label so a pager can tell the three keeper hosts apart. */
  instance: string;
}

export type PageHookConfig =
  | { kind: "off" }
  | { kind: "file"; path: string; minSeverity: PageSeverity }
  | { kind: "cmd"; path: string; minSeverity: PageSeverity; timeoutMs: number };

export const PAGE_QUEUE_CAP = 50;
export const PAGE_CMD_TIMEOUT_MS = 10_000;

type Env = Readonly<Record<string, string | undefined>>;

/** Parse KEEPER_PAGE_HOOK / KEEPER_PAGE_MIN_SEVERITY. Throws on anything that is not off / file:/abs / cmd:/abs. */
export function pageHookConfigFromEnv(env: Env): PageHookConfig {
  const raw = (env.KEEPER_PAGE_HOOK ?? "").trim();
  if (raw === "" || /^(off|0|false|no)$/i.test(raw)) return { kind: "off" };
  const sevRaw = (env.KEEPER_PAGE_MIN_SEVERITY ?? "critical").trim().toLowerCase();
  if (sevRaw !== "critical" && sevRaw !== "warn") throw new Error("KEEPER_PAGE_MIN_SEVERITY must be critical or warn");
  const minSeverity = sevRaw as PageSeverity;
  const m = /^(file|cmd):(.+)$/.exec(raw);
  if (!m) {
    // Never echo the value: someone may have pasted a webhook URL (a credential) here.
    throw new Error("KEEPER_PAGE_HOOK must be off, file:/absolute/path or cmd:/absolute/path (the hook never posts to a URL itself)");
  }
  const p = m[2].trim();
  if (!path.isAbsolute(p) || p.includes("\0")) throw new Error(`KEEPER_PAGE_HOOK ${m[1]}: path must be absolute`);
  return m[1] === "file" ? { kind: "file", path: p, minSeverity } : { kind: "cmd", path: p, minSeverity, timeoutMs: PAGE_CMD_TIMEOUT_MS };
}

export function describePageHook(c: PageHookConfig): string {
  return c.kind === "off" ? "page hook off" : `page hook ${c.kind} (min severity ${c.minSeverity})`;
}

export interface PageHookDeps {
  appendLine?: (file: string, line: string) => Promise<void>;
  runCmd?: (file: string, input: string, timeoutMs: number) => Promise<void>;
  logError?: (line: string) => void;
  now?: () => number;
  instance?: string;
}

const defaultAppend = (file: string, line: string): Promise<void> => appendFile(file, line, { encoding: "utf8", mode: 0o600 });

const defaultRunCmd = (file: string, input: string, timeoutMs: number): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = execFile(
      file,
      [],
      { timeout: timeoutMs, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/" }, shell: false, windowsHide: true },
      (err) => (err ? reject(new Error(`exit ${(err as NodeJS.ErrnoException).code ?? "?"}${err.killed ? " (timeout)" : ""}`)) : resolve()),
    );
    child.stdin?.on("error", () => undefined); // a hook that never reads stdin must not crash us with EPIPE
    child.stdin?.end(input);
  });

export class PageHook {
  private chain: Promise<void> = Promise.resolve();
  private pending = 0;
  private dropped = 0;
  /** Keys paged and not yet resolved: a RESOLVED is sent only for these. */
  private readonly open = new Set<string>();
  readonly sent: PageEvent[] = [];
  private readonly d: Required<PageHookDeps>;

  constructor(readonly cfg: PageHookConfig, deps: PageHookDeps = {}) {
    this.d = {
      appendLine: deps.appendLine ?? defaultAppend,
      runCmd: deps.runCmd ?? defaultRunCmd,
      logError: deps.logError ?? ((l) => console.error(l)),
      now: deps.now ?? Date.now,
      instance: deps.instance ?? process.env.KEEPER_INSTANCE ?? process.env.BUILDTAG ?? "keeper",
    };
  }

  get enabled(): boolean {
    return this.cfg.kind !== "off";
  }

  /** Should an alert of this severity page? */
  pages(severity: string): boolean {
    if (this.cfg.kind === "off") return false;
    return severity === "critical" || (this.cfg.minSeverity === "warn" && severity === "warn");
  }

  /** Raise (tag PAGE) or clear (tag RESOLVED) one page. Never throws, never awaits delivery. */
  page(tag: "PAGE" | "RESOLVED", key: string, a: { kind: string; severity: string; subject: string; message: string }, source = "alert"): boolean {
    if (this.cfg.kind === "off") return false;
    if (tag === "PAGE") {
      if (!this.pages(a.severity)) return false;
      this.open.add(key);
    } else {
      if (!this.open.has(key)) return false; // never paged: nothing to resolve
      this.open.delete(key);
    }
    const ev: PageEvent = {
      tag, kind: a.kind, severity: a.severity, subject: a.subject, message: a.message.slice(0, 2000),
      at: new Date(this.d.now()).toISOString(), source, instance: this.d.instance,
    };
    if (this.pending >= PAGE_QUEUE_CAP) {
      if (this.dropped++ === 0) this.d.logError(`[page-hook] queue full (${PAGE_QUEUE_CAP} pending): dropping pages until it drains`);
      return false;
    }
    this.pending++;
    this.sent.push(ev);
    if (this.sent.length > 100) this.sent.splice(0, this.sent.length - 100);
    const line = JSON.stringify(ev);
    const cfg = this.cfg;
    this.chain = this.chain
      .then(() => (cfg.kind === "file" ? this.d.appendLine(cfg.path, line + "\n") : cfg.kind === "cmd" ? this.d.runCmd(cfg.path, line, cfg.timeoutMs) : undefined))
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.d.logError(`[page-hook] ${cfg.kind} delivery failed: ${msg.slice(0, 200)}`);
      })
      .finally(() => {
        this.pending--;
        if (this.pending === 0 && this.dropped > 0) {
          this.d.logError(`[page-hook] queue drained; ${this.dropped} page(s) were dropped while it was full`);
          this.dropped = 0;
        }
      });
    return true;
  }

  /** Resolves once every queued page has settled (tests; shutdown). */
  flush(): Promise<void> {
    return this.chain;
  }
}
