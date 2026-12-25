/**
 * The seat keeper's duty B (SK_LIQ=1), apart from duty A: liquidation from a seat of its own in every pool of version 8. It takes over positions under
 * maintenance margin (op 18, the arithmetic is rewrite/plan.ts) and gives what it holds back to the pool with a reduce-only order at the price servers,
 * signed by the seat's trading key. No network of its own.
 */
import { createHash } from "node:crypto";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Keypair, PublicKey } from "@solana/web3.js";
import { errText, readMarket, readPortfolio, type Pfl } from "./rewrite/core.ts";
import { check, planTakeover } from "./rewrite/plan.ts";
import * as ord from "./rewrite/vendor/companions/orders.js";
import { REC_SIZE } from "./rewrite/vendor/companions/risk.js";
import * as core from "./rewrite/vendor/core2/index.js";
import { refreshes, type Acc, type Base, type PoolInfo, type Pools } from "./seat-keeper.ts";

// ---- the price servers ----
export interface Sock { send(s: string): void }
export type Answer = { t: "done" | "failed" | "silent" } | { t: "no"; code: string };
/** the three servers as one: every message goes to all, the first good answer counts, two `no` kill an order */
export class Servers {
  private slotNow: { s: bigint; at: number } | undefined; private waits = new Map<string, { no: Set<number>; end: (a: Answer) => void }>();
  constructor(private o: { socks: Sock[]; now: () => number; waitMs?: number }) {}
  private all(x: unknown) { const s = JSON.stringify(x); for (const k of this.o.socks) { try { k.send(s); } catch { /* that one is away */ } } }
  hear(i: number, text: string) {
    let x: any; try { x = JSON.parse(text); } catch { return; }
    if ((x.t === "slot" || x.t === "ready") && x.slot) { const s = BigInt(x.slot); if (!this.slotNow || s > this.slotNow.s) this.slotNow = { s, at: this.o.now() }; return; }
    const w = typeof x.id === "string" ? this.waits.get(x.id) : undefined; if (!w) return;
    if (x.t === "done" || x.t === "failed") w.end({ t: x.t }); else if (x.t === "no") { w.no.add(i); if (w.no.size >= 2) w.end({ t: "no", code: String(x.code) }); }
  }
  /** "slot now" as the servers said it lately; never our own node's number */
  slot(): bigint | undefined { return this.slotNow && this.o.now() - this.slotNow.at < 3_000 ? this.slotNow.s : undefined; }
  hello(pool: PublicKey, seat: PublicKey, portfolio: PublicKey) { this.all({ t: "hello", pool: pool.toBase58(), seat: seat.toBase58(), portfolio: portfolio.toBase58() }); }
  order(pool: PublicKey, portfolio: PublicKey, key: Keypair, o: ord.Order): Promise<Answer> {
    const id = `${o.seat.toBase58()}/${o.seq}`, sig = Buffer.from(ord.signOrderIx(key, o).data.subarray(48, 112));
    return new Promise((ok) => {
      const end = (a: Answer) => { clearTimeout(t); this.waits.delete(id); ok(a); }, t = setTimeout(() => end({ t: "silent" }), this.o.waitMs ?? 8_000);
      this.waits.set(id, { no: new Set(), end });
      this.all({ t: "order", pool: pool.toBase58(), order: ord.orderMessage(o).toString("base64"), sig: sig.toString("base64"), key: key.publicKey.toBase58(), portfolio: portfolio.toBase58() });
    });
  }
}

/** the trading key of the keeper's seat in a pool: made from the wallet's secret, so there is nothing to store */
export const tradingKey = (wallet: Keypair, cfg: PublicKey) => Keypair.fromSeed(createHash("sha256").update("percolator seat-keeper trading key").update(wallet.secretKey.subarray(0, 32)).update(cfg.toBuffer()).digest());
/** slots a trading key lives (about 7 days), and the rest at which it is renewed */
const KEY_LIFE = 1_500_000n, KEY_REST = 200_000n;
/** share of the seat's money that stays out of the takeover calculation, because prices move until it lands */
const SAFETY_BPS = 500n, SLIP_BPS = 100n, SLIP_MOST = 1_000n;

export class SeatLiquidator {
  private busy = new Set<string>(); private slip = new Map<string, bigint>(); private paid = new Set<string>();
  readonly stats = { opened: 0, takeovers: 0, unwinds: 0, refused: 0 };
  constructor(private o: Base & { pools: Pools; wallet: Keypair; /** collateral atoms put into a new seat */ money: bigint; servers: Servers }) {}

  /** every pool once; a pool that is still busy or fails does not hold up the others */
  async round(): Promise<void> {
    await Promise.all((await this.o.pools.all()).map(async (p) => {
      const id = p.pool.cfg.toBase58(); if (this.busy.has(id)) return; this.busy.add(id);
      try { await this.pool(p); } catch (e) { this.o.log(`liq ${id}: ${errText(e)}`); } finally { this.busy.delete(id); }
    }));
  }

  private async pool(p: PoolInfo): Promise<void> {
    const { read, wallet } = this.o, [seat] = ord.deriveSeat(p.pool.program, p.pool.cfg, wallet.publicKey), [a] = await read.accounts([seat]);
    if (!a || !a.owner.equals(p.pool.program)) return this.open(p);
    const s = ord.parseSeat(p.pool, wallet.publicKey, seat, a); if (s.asked) return;
    const [mine, market, lp] = await read.accounts([s.portfolio, p.pool.market, p.pool.lpPortfolio]); if (!mine || !market || !lp) return;
    const me = readPortfolio(s.portfolio, mine.data), m = readMarket(p.pool.market, market.data), { slot } = await read.clock(), key = tradingKey(wallet, p.pool.cfg);
    if (me.capital === 0n && me.totalLockedMm === 0n && !me.legs.length) return this.pay(p, s.portfolio);
    const had = s.keys.find((k) => k.key.equals(key.publicKey));
    if (!had || had.end < slot + KEY_REST) { await this.o.send([ord.setKey(p.pool, { wallet: wallet.publicKey, place: had?.place ?? 0, key: key.publicKey, keyEnd: slot + KEY_LIFE })], { label: `liq key ${p.pool.cfg.toBase58()}`, units: 50_000 }); return; }
    const leg = core.openLegs(me).find((l) => l.market.equals(p.pool.market));
    if (leg) return this.unwind(p, s, key, m.markPrice, leg.side === core.SIDE.LONG);
    await this.takeOver(p, s, seat, me, mine, market, key, slot);
  }

  private async takeOver(p: PoolInfo, s: ord.Seat, seat: PublicKey, me: Pfl, mine: Acc, market: Acc, key: Keypair, slot: bigint) {
    const { read } = this.o, rc = p.pool.program, id = p.pool.market.toBase58();
    const recs = await read.scan(rc, { size: REC_SIZE, memcmp: [{ offset: 16, bytes: p.pool.cfg.toBase58() }] });
    const who = recs.map((r) => new PublicKey(r.acc.data.subarray(48, 80))).filter((k) => !k.equals(s.portfolio) && !k.equals(p.pool.lpPortfolio)), markets = new Map([[id, readMarket(p.pool.market, market.data)]]);
    for (let i = 0; i < who.length; i += 100) {
      const part = who.slice(i, i + 100), got = await read.accounts(part);
      for (const [j, acc] of got.entries()) {
        if (!acc || !acc.owner.equals(p.pool.percolator)) continue;
        try {
          const loser = readPortfolio(part[j]!, acc.data); if (!loser.legs.length || loser.legs.some((l) => l.market.toBase58() !== id)) continue;
          const c = check(loser, markets, slot); if (c.state !== "takeover" || !c.risk.some((x) => x.market === id && !x.stale)) continue;
          const plan = planTakeover(loser, id, me, markets, slot, { safetyBps: SAFETY_BPS }); if (!plan.ok) { this.o.log(`liq ${loser.key}: ${plan.why}`); continue; }
          const at = { loser: { key: part[j]!, pfl: acc }, taker: { key: s.portfolio, pfl: mine } };
          const ixs = plan.refresh.map((r) => core.refreshPortfolio(p.pool.percolator, { dex: p.pool.dex, portfolio: at[r.who].key, markets: r.markets.map((m) => m.market) }));
          const sent = await this.o.send([...ixs, ord.seatTakeover(p.pool, { seat, portfolio: s.portfolio, signer: key.publicKey, loser: part[j]!, qty: plan.ask })], { label: `liq takeover ${loser.key}`, units: 400_000, signers: [key] });
          if (sent.ok) { if (!sent.dry) this.stats.takeovers++; this.o.log(`liq ${loser.key}: ${sent.dry ? "(dry) would be taken over" : "taken over"}`); return; } // one a round: the next one needs our portfolio as it is then
          this.stats.refused++; this.o.log(`liq ${loser.key}: ${sent.code ?? ""} ${sent.why}`);
        } catch (e) { this.o.log(`liq ${part[j]!.toBase58()}: ${errText(e)}`); }
      }
    }
  }

  /** give the whole position back to the pool; a refused order is signed again in the next round */
  private async unwind(p: PoolInfo, s: ord.Seat, key: Keypair, mark: bigint, long: boolean) {
    const [seat] = ord.deriveSeat(p.pool.program, p.pool.cfg, this.o.wallet.publicKey), id = p.pool.cfg.toBase58();
    this.o.servers.hello(p.pool.cfg, seat, s.portfolio);
    const slot = this.o.servers.slot(); if (slot === undefined) { this.o.log(`liq ${id}: no slot from the price servers yet`); return; }
    const slip = this.slip.get(id) ?? SLIP_BPS, d = (mark * slip) / 10_000n;
    const o: ord.Order = { seat, seq: s.seq, qty: ord.ALL, worst: long ? mark - d : mark + d, buys: !long, reduceOnly: true, madeSlot: slot, lastSlot: slot + 25n };
    const r = await this.o.servers.order(p.pool.cfg, s.portfolio, key, o);
    if (r.t === "done") { this.stats.unwinds++; this.slip.delete(id); this.o.log(`liq ${id}: position given back`); return; }
    this.stats.refused++; if (r.t === "no" && r.code === "worst") this.slip.set(id, slip * 2n > SLIP_MOST ? SLIP_MOST : slip * 2n);
    this.o.log(`liq ${id}: order ${s.seq} ${r.t}${r.t === "no" ? ` ${r.code}` : ""}; a new one next round`);
  }

  /** the pool's collateral: its token account at the wallet, and Core's vault */
  private async cash(p: PoolInfo) {
    const [d] = await this.o.read.accounts([p.pool.dex]); if (!d) throw new Error("no dex account");
    const dex = core.parseDex(d.data), [mint] = await this.o.read.accounts([dex.quoteMint]); if (!mint) throw new Error("no mint");
    const source = getAssociatedTokenAddressSync(dex.quoteMint, this.o.wallet.publicKey, false, mint.owner), [t] = await this.o.read.accounts([source]);
    return { mint: dex.quoteMint, vault: dex.vault, source, have: t ? t.data.readBigUInt64LE(64) : 0n };
  }
  private deposit(p: PoolInfo, portfolio: PublicKey, c: { mint: PublicKey; vault: PublicKey; source: PublicKey }) {
    return core.depositCollateral(p.pool.percolator, { dex: p.pool.dex, mint: c.mint, vault: c.vault, portfolio, depositor: this.o.wallet.publicKey, sourceToken: c.source, amount: this.o.money });
  }

  private async open(p: PoolInfo) {
    const { read, wallet, send } = this.o, id = p.pool.cfg.toBase58(), c = await this.cash(p);
    if (c.have < this.o.money) { this.o.log(`liq ${id}: no seat: the wallet has ${c.have} atoms of the collateral, ${this.o.money} are needed`); return; }
    const pfl = Keypair.generate(), key = tradingKey(wallet, p.pool.cfg), { slot } = await read.clock();
    const r = await send([...ord.prepareSeatIxs(p.pool, { wallet: wallet.publicKey, payer: wallet.publicKey, lamports: await read.rent(ord.SEAT_SIZE) }),
      core.createProgramAccount({ payer: wallet.publicKey, account: pfl.publicKey, programId: p.pool.percolator, space: core.PORTFOLIO_SIZE, lamports: await read.rent(core.PORTFOLIO_SIZE) }),
      ord.openSeat(p.pool, { wallet: wallet.publicKey, portfolio: pfl.publicKey, key: key.publicKey, keyEnd: slot + KEY_LIFE }), ord.seatRecord(p.pool, { payer: wallet.publicKey, portfolio: pfl.publicKey })], { label: `liq seat ${id}`, units: 200_000, signers: [pfl] });
    if (!r.ok) { this.o.log(`liq ${id}: seat: ${r.code ?? ""} ${r.why}`); return; }
    if (!r.dry) { this.stats.opened++; await this.pay(p, pfl.publicKey, c); }
  }
  /** once a run for each seat: a seat that lost its money is not filled up again by itself */
  private async pay(p: PoolInfo, portfolio: PublicKey, had?: Awaited<ReturnType<SeatLiquidator["cash"]>>) {
    const id = portfolio.toBase58(); if (this.paid.has(id)) return;
    const c = had ?? (await this.cash(p)); if (c.have < this.o.money) { this.o.log(`liq ${p.pool.cfg.toBase58()}: the seat is empty and the wallet cannot fill it`); return; }
    const r = await this.o.send([this.deposit(p, portfolio, c)], { label: `liq deposit ${p.pool.cfg.toBase58()}`, units: 100_000 });
    if (r.ok) this.paid.add(id); else this.o.log(`liq ${p.pool.cfg.toBase58()}: deposit: ${r.code ?? ""} ${r.why}`);
  }
}
