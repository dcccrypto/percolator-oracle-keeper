/** kit/page.ts — the page that says what a keeper did. One file, no script, nothing from a node or from the chain in it as text: our own words, numbers, the signatures of what it sent and the address of its purse */
export interface Did { at: Date; what: string; /** none while watching */ sig: string | null }
export interface State {
  at: Date; dry: boolean; ended: string | null; /** seconds since the node showed something new; none yet */ away: number | null; markets: number; seats: number; work: ReadonlyArray<readonly [string, number]>; /** newest first */ did: readonly Did[];
  /** lamports; none while watching */ purse: { address: string; left: number; cost: number; came: number; perDay: number | null } | null;
}
const sol = (n: number) => (n / 1_000_000_000).toFixed(6), time = (d: Date) => `${d.toISOString().slice(0, 19).replace("T", " ")} UTC`, text = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const EXPLORER = "https://explorer.solana.com";

export function render(s: State): string {
  const rows = (l: ReadonlyArray<readonly [string, string]>) => `<table>${l.map(([a, b]) => `<tr><th>${a}</th><td>${b}</td></tr>`).join("")}</table>`;
  const status = s.ended !== null ? `Stopped. ${text(s.ended)}` : s.away === null || s.away > 60 ? "Running, but the node has shown nothing new for a minute or more" : "Running";
  const p = s.purse, money: ReadonlyArray<readonly [string, string]> = p
    ? [["Purse", `<a href="${EXPLORER}/address/${p.address}?cluster=devnet">${p.address}</a>`], ["Left", `${sol(p.left)} SOL`], ["Cost since start", `${sol(p.cost)} SOL`], ["Cost per day at this rate", p.perDay === null ? "said after 10 minutes" : `${sol(p.perDay)} SOL`], ["Came in", `${sol(p.came)} SOL`], ["Earned", "0 SOL (devnet pays keepers nothing)"]]
    : [["Money", "none needed: it watches and sends nothing"]];
  const did = s.did.map((d) => `<tr><td>${time(d.at)}</td><td>${d.what}</td><td>${d.sig ? `<a href="${EXPLORER}/tx/${d.sig}?cluster=devnet">${d.sig.slice(0, 16)}…</a>` : "not sent"}</td></tr>`).join("");
  return `<!doctype html>
<meta charset="utf-8"><meta http-equiv="refresh" content="10"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Percolator keeper (devnet)</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:46em;margin:2em auto;padding:0 1em}table{border-collapse:collapse;margin:1em 0}th,td{text-align:left;padding:2px 14px 2px 0;vertical-align:top;word-break:break-all}</style>
<h1>Percolator keeper, devnet${s.dry ? ", watching only" : ""}</h1>
<p>${status}. Page written ${time(s.at)}; if that is old, the keeper is not running.</p>
${rows([["Markets", String(s.markets)], ["Seats", String(s.seats)], ...s.work.map(([w, n]) => [s.dry ? `Would have sent for ${w}` : `Sent for ${w}`, String(n)] as const)])}
${rows(money)}
<h2>${s.dry ? "What it would have sent" : "What it sent"} (newest first, at most 100)</h2>
${s.dry ? "<p>Nothing is tried on the chain, so what the chain would have refused is counted too.</p>" : "<p>Sent is not the same as landed: somebody else may have been first. The link shows what the chain says.</p>"}
<table><tr><th>When</th><th>For</th><th>Transaction</th></tr>${did || '<tr><td colspan="3">nothing so far</td></tr>'}</table>
`;
}
