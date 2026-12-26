/** Log lines for the PushFeed pusher: every line starts with `PFP <EVENT>` so alert rules can grep it; secrets are masked. */
import { maskPythSecrets } from "../vendor/percolator-cli/lean/pyth.js";

export type Log = (line: string) => void;

/** the keys of this process. One set for all: whoever writes an error text down (log, health file, shared source cache, archive) masks it, and none of them has to be told the keys */
const secrets = new Set<string>();
/** maskPythSecrets plus any api-key-looking URL path segment and every literal secret registered with `addSecret`. */
export const mask = (x: unknown): string => {
  let t = maskPythSecrets(String(x)).replace(/(https?:\/\/[^\s"')]*?)\/[A-Za-z0-9_-]{24,}/g, "$1/***");
  t = t.replace(/(x-cg-(?:demo|pro)-api-key|x-api-key)["':= ]+[A-Za-z0-9_-]+/gi, "$1=***");
  for (const s of secrets) t = t.split(s).join("***");
  // a message is often cut to a length before it gets here, and the cut can go through a key: its first eight characters are enough to know it
  for (const s of secrets) if (/^[\w-]{12,}$/.test(s)) t = t.replace(new RegExp(`${s.slice(0, 8)}[\\w-]*`, "g"), "***");
  return t;
};
export const addSecret = (s: string | undefined): void => { if (s && s.length >= 4) secrets.add(s); };
export const makeMasker = () => ({ mask, addSecret });
/** what went wrong, without our keys. Masked before it is cut: a cut can go through a key */
export const errText = (e: unknown, most = 300): string => mask((e as Error)?.message ?? e).slice(0, most);

const fmt = (v: unknown): string => {
  const s = typeof v === "bigint" ? v.toString() : typeof v === "string" ? v : JSON.stringify(v);
  return /[\s"=]/.test(s) ? JSON.stringify(s) : s;
};
/** `PFP EVENT k=v k=v` (values with spaces are JSON-quoted). Events: START, TICK, SKIP, POST, DRYRUN, LAND, FAIL, ALERT, SOURCE, STOP. */
export function pfp(event: string, fields: Record<string, unknown> = {}): string {
  return `PFP ${event}` + Object.entries(fields).filter(([, v]) => v !== undefined).map(([k, v]) => ` ${k}=${fmt(v)}`).join("");
}
