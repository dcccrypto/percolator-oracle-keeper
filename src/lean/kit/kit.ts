/**
 * kit/kit.ts — a keeper that anybody can run (keeper-kit/README.md): the saver and the helper of the public launch, on devnet, in one process, through one node.
 *
 * What it may spend is the money in a purse of its own, and nothing else limits it: it makes the key itself, shows its address and takes no key, no words and no limit from anybody. So there is nothing to count, to store or to lock.
 *   nothing is taken in     no options, no settings; one file may name a node. Whatever comes from there or from a node is never shown: every line it says is one of its own sentences with numbers in it
 *   devnet only             before each send the node that gets it says which chain it is on; another chain ends the process. A blockhash of one chain is worth nothing on another, so a node that changes in between gets bytes that no other chain takes
 *   two copies              do the same work twice. The programs let the first have its effect; the second costs its fee, at most what is in its purse
 *   --dry                   watching only: no purse, no money, and the node gets no transaction (the object that the workers hold has no way to send one). It says what it would have done
 *   the page                page.html in its folder says what it did (page.ts). Like the lines it holds our own words and numbers, our own transactions' signatures and the purse's address
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { Helper } from "../saver/helper.js";
import { Lanes } from "../saver/lanes.js";
import { realClock, type Clock } from "../saver/nodes.js";
import type { Pins } from "../saver/reader.js";
import { Saver } from "../saver/saver.js";
import { render, type Did, type State } from "./page.js";

export interface Chain { genesis: string; pins: Pins }
const key = (s: string) => new PublicKey(s);
export const DEVNET: Chain = { genesis: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG", pins: {
  percolator: key("4Az46WvF3DG3pDQjrGQtZcrxMPyrhdUd4BcJGjmwSjKa"), dex: key("5CuDemDHRmupGrFhA2D7M8zwcZLniwNw98qr1LqttuaU"), launcher: key("AcJrdUVAEEvxg7StF7LvyWf6ALH2wY7kKf7vkxR2T5Rt"),
  launcherCfgs: [key("39NwoYfAtSjFAYJafk91SggF1dYwRN9tTyjrKmYTds8M"), key("3Z2UsSpyPXrenvxhXkDVTxBFLopn8S4wS5wVmJd9SrYt")], feedRelay: key("4jFuWmjNRanhsMtB1bPUDXR6xJ51WfRpTd2EoV8su76f"), riskController: key("GGdBYP2u4xiA9Ukf2GyEY4x9j5uuxn47fJR6FKxhcx4z") } };
const PUBLIC_NODE = "https://api.devnet.solana.com", PAGE = "page.html", SIG = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
/** between two requests: under 120 a minute, whatever is due. Two a second is what the saver needs of its node (docs/lean-saver.md); saver and helper are paced for less than that together */ const GAP_MS = 525; /** what waited longer than this is dropped, by its places */ const WAIT_MS: Record<number, number> = { 1: 3_500, 2: 2_500 }; /** so many of them each may plan with; the rest is for the question before a send and for the purse */ const PER_MIN = { saver: 24, helper: 55 };
/** the purse counts as empty below this: an account can not go under 0.00089 SOL, and a transaction costs about 0.000005 */ export const EMPTY = LAMPORTS_PER_SOL / 1_000;
const LATER_MS = Number(process.env.KL ?? 35_000), MINUTE_MS = 60_000, HANG_MS = 10_000, TRIES = 5, PAGE_MS = 10_000, FIRST_MS = 20_000, SHOWN = 100;
/** a cost per day is only said after so long: a few minutes say nothing about a day */ const DAY_AFTER_MS = 10 * MINUTE_MS;

/** ends the process with a sentence of ours: the only errors that are shown */ export class Say extends Error {}

/** The purse: made here at the first start. Two first starts at once end up with the same one, and none is ever written over */
export function purseIn(folder: string): Keypair {
  const file = path.join(folder, "purse.json"), draft = `${file}.${randomUUID()}`;
  try {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(file)) try { fs.writeFileSync(draft, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600, flag: "wx", flush: true }); fs.linkSync(draft, file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; } finally { fs.rmSync(draft, { force: true }); }
    fs.chmodSync(folder, 0o700); fs.chmodSync(file, 0o600);
  } catch { throw new Say("Its folder .percolator-keeper in your home folder can not be written. Nothing was started."); }
  try { return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8")))); } catch { throw new Say("purse.json can not be read. It was left as it is; move it away and a new purse is made."); }
}
/** The node: the one address in node.txt, else the public one */
export function nodeIn(folder: string): string {
  let text: string; try { text = fs.readFileSync(path.join(folder, "node.txt"), "utf8").trim(); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return PUBLIC_NODE; throw new Say("node.txt can not be read."); }
  const u = URL.canParse(text) && !/\s/.test(text) ? new URL(text) : null; if (u && !u.username && !u.password && (u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1", "localhost"].includes(u.hostname)))) return text;
  throw new Say("node.txt must hold one address of a devnet node and nothing else, beginning with https://");
}
/** (an answer that sends us on to another address is no answer) */
export const connect = (url: string): Connection => new Connection(url, { commitment: "confirmed", disableRetryOnRateLimit: true, fetch: ((i: any, init: any) => fetch(i, { ...init, redirect: "error", signal: AbortSignal.timeout(HANG_MS) })) as typeof fetch });

/**
 * All that the kit asks of its node goes through one door, one request after the other, so a node that gives two places a second has nothing to refuse. Saver and helper have a line each and are served in turns: neither can take the other's places, and what one leaves the other has. In a line a transaction comes first, and after one a read that waits.
 * Who asks gives up after a few seconds: what waited longer than that is not asked any more, else the kit would soon only do what nobody waits for. What is asked again while it waits is one request; a transaction (`places` 2) also while it is on its way.
 */
export function door(clock: Clock): Record<"saver" | "helper", <T>(id: string, f: () => Promise<T>, places?: 1 | 2) => Promise<T>> {
  interface Job { ms: number; places: number; go: () => void; no: (e: Error) => void }
  interface Line { txs: Job[]; reads: Job[]; sent: boolean }
  const fresh = (): Line => ({ txs: [], reads: [], sent: false }), saver = fresh(), helper = fresh(), lines = [saver, helper]; let open = false;
  // a transaction waits from when it was first handed in: tried again after an error it gets no new time, else it could leave after its sender has given up
  const first = new Map<string, number>(), since = (id: string): number => { const now = clock.now(); if (first.size > 100) for (const [k, ms] of first) if (now - ms > MINUTE_MS) first.delete(k); const ms = first.get(id) ?? now; first.set(id, ms); return ms; };
  const serve = async (): Promise<void> => {
    if (open) return; open = true; while (lines.some((l) => l.txs.length + l.reads.length)) {
      let l = lines[0], tx: boolean; const O = process.env.ORDER;
      if (O === "1") { const a = lines.find((x) => x.txs.length), b = lines.find((x) => x.reads.length); tx = !!a && !(lastTx && !!b); l = (tx ? a : b)!; }
      else if (O === "2" && helper.txs.length && !(lastHelperTx && saver.txs.length + saver.reads.length)) { l = helper; tx = true; }
      else { tx = l.txs.length > 0 && !(l.sent && l.reads.length); }
      const job = (tx ? l.txs : l.reads).shift(); lines.splice(lines.indexOf(l), 1); lines.push(l); if (!job) continue; lastTx = tx; lastHelperTx = tx && l === helper;
      if (clock.now() - job.ms > (job.places === 2 ? Number(process.env.WT ?? 2_500) : Number(process.env.WR ?? 3_500))) { job.no(new Error("waited too long")); continue; } l.sent = tx; job.go(); await clock.sleep(job.places * GAP_MS);
    } open = false;
  };
  const line = (l: Line) => { const had = new Map<string, Promise<any>>(); return <T>(id: string, f: () => Promise<T>, places: 1 | 2 = 1): Promise<T> => {
    const same = had.get(id); if (same) return same; const done = () => { had.delete(id); }, p = new Promise<void>((go, no) => { (places === 2 ? l.txs : l.reads).push({ ms: places === 2 ? since(id) : clock.now(), places, go, no }); }).then(() => { if (places === 1) done(); return f(); }); had.set(id, p); p.then(places === 2 ? done : () => undefined, done); void serve(); return p;
  }; };
  return { saver: line(saver), helper: line(helper) };
}

const WORK: Record<string, string> = { mark: "prices", refresh: "prices", under: "seats under their line", broke: "seats under their line", two: "pools past their stop", ask: "pools past their stop", fill: "pools past their stop", wish: "owners who want to close", crank: "upkeep", record: "upkeep", pay: "upkeep", clear: "upkeep", claim: "upkeep", resolve: "upkeep" };
const sol = (n: number) => (n / LAMPORTS_PER_SOL).toFixed(6);

/** Runs until the purse is empty, the node is on another chain or `stop`; gives back why it ended, null when it was told to */
export async function keep(o: { conn: Connection; key: Keypair; chain: Chain; clock: Clock; say: (l: string) => void; stop: AbortController; dice?: () => number; /** watching only: `key` is one that holds nothing and is kept nowhere */ dry?: boolean; page?: (html: string) => void }): Promise<string | null> {
  const { conn, chain, clock, say, stop } = o, live = !o.dry, me = o.key.publicKey, pass = door(clock); let why: string | null = null; const end = (s: string) => { why ??= s; stop.abort(); };
  const onChain = async (): Promise<void> => { if ((await conn.getGenesisHash()) !== chain.genesis) end("The node is not on devnet. Stopped."); if (stop.signal.aborted) throw new Error("stopped"); };
  // the purse: what it holds, and all that ever went out of it. Answers from before the last one do not count
  let had: number | null = null, cost = 0, came = 0, at = -1; const purse = async (): Promise<void> => { const { context, value } = await pass.helper("purse", () => conn.getBalanceAndContext(me)); if (context.slot < at) return; at = context.slot; if (had !== null) { cost += Math.max(0, had - value); came += Math.max(0, value - had); } had = value; if (value < EMPTY) end(`The purse is empty. Send devnet SOL to ${me.toBase58()} (https://faucet.solana.com) and start it again. (With --dry it watches without money.)`); };
  for (let i = 1, there = false; !(there && (had !== null || !live)) && !stop.signal.aborted; i++) try { await pass.helper("where", onChain); there = true; if (live) await purse(); } catch { if (!stop.signal.aborted) { if (i === TRIES) return "The node does not answer. Nothing was started."; await clock.sleep(i * 1_000); } }
  if (stop.signal.aborted) return why;

  const sent = new Map<string, number>(), did: Did[] = [], log = (l: string): void => { const [first, kind] = l.split(" ", 2); if (first !== "SENT") return; const w = WORK[kind] ?? "upkeep", sig = l.slice(l.lastIndexOf(" ") + 1); sent.set(w, (sent.get(w) ?? 0) + 1); did.unshift({ at: new Date(), what: w, sig: live && SIG.test(sig) ? sig : null }); did.length = Math.min(did.length, SHOWN); };
  // all that a worker can do with the node. A transaction goes to it only after it has said, for this very transaction, that it is on devnet
  const node = (line: "saver" | "helper") => { const ask = <T>(id: string, f: () => Promise<T>, places?: 1 | 2): Promise<T> => pass[line](id, () => (stop.signal.aborted ? Promise.reject(new Error("stopped")) : f()), places); return {
    getMultipleAccountsInfoAndContext: (keys: PublicKey[], x: any) => ask(keys.join(), () => conn.getMultipleAccountsInfoAndContext(keys, x)), getProgramAccounts: (p: PublicKey, x: any) => ask(`${p}${JSON.stringify(x)}`, () => (conn as any).getProgramAccounts(p, x)), getLatestBlockhash: () => ask("hash", () => conn.getLatestBlockhash("confirmed")),
    ...(live ? { sendRawTransaction: (raw: Buffer, x: any) => ask(raw.toString("base64"), async () => { await Promise.all([onChain(), clock.sleep(GAP_MS)]); if (stop.signal.aborted) throw new Error("stopped"); return conn.sendRawTransaction(raw, x); }, 2) }
      // (watching: the workers are told that all is well, and nobody is asked anything)
      : { simulateTransaction: async () => ({ value: { err: null } }) }),
  } as unknown as Connection; };
  const worker = (Kind: typeof Saver, line: "saver" | "helper", perMin: number) => new Lanes<Saver>({ nodes: [node(line)], clock, log, make: (nodes) => new Kind({ nodes, pins: chain.pins, payer: o.key, live, perMin, dice: o.dice, log }) });
  /** Is a pool or a seat being saved? Then the helper's round waits, with all that it does: it would take places that the saver needs now. Not for more than LATER_MS: a worker that has not looked for a minute counts as stuck */
  const saver = worker(Saver, "saver", PER_MIN.saver), busy = () => [...saver.is[0].due.keys()].some((id) => /^(ask|fill|under|broke|two):/.test(id));
  class Later extends Helper { private last = clock.now(); override async round(): Promise<number> { if (this.slot && busy() && clock.now() - this.last < LATER_MS) { if (process.env.WONLY) { await this.see(() => 2); this.send(this.plan().filter((j) => j.kind === "wish"), 2); return Number(process.env.WONLY) * 1_000; } return 1_000; } const pause = await super.round(); this.last = clock.now(); return pause; } }
  const helper = worker(Later, "helper", PER_MIN.helper);
  const t0 = clock.now(), perDay = (): number | null => (clock.now() - t0 >= DAY_AFTER_MS ? (cost * MINUTE_MS * 24 * 60) / (clock.now() - t0) : null);
  const seen = (): { away: number | null; markets: number; seats: number } => { const x = saver.is[0], away = x.sinceLookMs / 1_000; return { away: Number.isFinite(away) ? Math.round(Math.max(0, away)) : null, markets: x.pools.size, seats: x.rows.size }; };
  const line = (): string => { const { away, markets, seats } = seen(), day = perDay(), work = [...sent].map(([w, n]) => `${n} for ${w}`).join(", "); return [away === null || away > 60 ? "The node has shown nothing new for a minute or more" : `Watches ${markets} markets with ${seats} seats`, ...(live
    ? [`sent ${work || "nothing so far"}`, "earned 0 SOL (devnet pays keepers nothing)", `cost ${sol(cost)} SOL${day === null ? "" : ` (${sol(day)} a day at this rate)`}, ${sol(had!)} left${came ? `, ${sol(came)} came in` : ""}`]
    : [`would have sent ${work || "nothing so far"}`, "watching only: nothing is sent, it costs nothing"])].join(" | "); };
  const show = (): void => { if (!o.page) return; const state: State = { at: new Date(), dry: !live, ended: why, ...seen(), work: [...sent], did, purse: live ? { address: me.toBase58(), left: had!, cost, came, perDay: perDay() } : null }; o.page(render(state)); };
  const watch = async (): Promise<void> => { /* (the first line comes sooner: a minute of silence after the start looks broken) */ let next = clock.now() + FIRST_MS; while (!stop.signal.aborted) { await clock.sleep(PAGE_MS); if (stop.signal.aborted) return; if (clock.now() < next) { show(); continue; } next += MINUTE_MS; let known = false; for (let i = 0; i < TRIES && !known; i++) known = await (live ? purse() : pass.helper("where", onChain)).then(() => true, () => false); if (stop.signal.aborted) return; say(line() + (known ? "" : live ? " when the node last told" : "")); show(); } };
  say(live ? `Keeps the markets of Percolator on devnet going: moves prices, closes seats under their line, fills closes that owners ask for. Purse ${me.toBase58()} with ${sol(had!)} SOL: it can not spend more than that.`
    : "Watching the markets of Percolator on devnet: it sends nothing and needs no money. Each minute it says what it saw.");
  if (o.page) say(`The same is on a page: .percolator-keeper/${PAGE} in your home folder. Open it in a browser.`);
  show();
  await Promise.race([Promise.all([saver.run(stop.signal), helper.run(stop.signal), watch()]), new Promise<void>((f) => stop.signal.addEventListener("abort", () => f()))]);
  say(line()); show(); return why;
}

/** writes the page beside its place and moves it there, so nobody reads half of it. A page that can not be written stops nothing */
export function pageIn(folder: string): (html: string) => void {
  const file = path.join(folder, PAGE), draft = `${file}.new`;
  return (html) => { try { fs.writeFileSync(draft, html, { mode: 0o600 }); fs.renameSync(draft, file); } catch { /* the lines on the screen go on */ } };
}

/** The process: 0 = it did what it could (told to stop, or the purse is empty), 1 = somebody has to look */
export async function main(folder: string, args: readonly string[], chain: Chain = DEVNET): Promise<never> {
  const say = (l: string) => console.log(`${new Date().toISOString().slice(0, 19)}Z ${l}`), stop = new AbortController(), fail = (e: unknown): never => { say(e instanceof Say ? e.message : "Stopped by an error that it does not know."); process.exit(1); };
  for (const s of ["uncaughtException", "unhandledRejection"] as const) process.on(s, fail); for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => stop.abort());
  try {
    const dry = args.length === 1 && args[0] === "--dry";
    if (args.length && !dry) throw new Say("The only option is --dry (watch, send nothing). Without it the keeper works, with its own purse. See keeper-kit/README.md.");
    const conn = connect(nodeIn(folder));
    if (dry) try { fs.mkdirSync(folder, { recursive: true, mode: 0o700 }); } catch { /* then there is no page */ }
    const key = dry ? Keypair.generate() : purseIn(folder);
    const why = await keep({ conn, key, chain, clock: realClock, say, stop, dry, page: pageIn(folder) }); if (why) say(why); process.exit(why && !why.startsWith("The purse") ? 1 : 0);
  } catch (e) { return fail(e); }
}
