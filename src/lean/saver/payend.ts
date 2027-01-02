/** saver/payend.ts — the helper as it runs. It makes its payouts as ever (helper.ts); the one of a market that has ended under a config that keeps the stakers' part for them gets, when it is sent, the form that the program takes then (rewrite/payend.ts) */
import type { TransactionInstruction } from "@solana/web3.js";
import { refusal, type Fired } from "../rewrite/answers.js";
import { endedKeeping, keeping, keptAt, paidBy } from "../rewrite/payend.js";
import { Helper } from "./helper.js";

export class HelperAtEnd extends Helper {
  /** the record is read at that moment, one request for each such payout: whoever paid in between has named the account. While no node shows it nothing is sent, and the next round tries again */
  protected override async hand(ixs: readonly TransactionInstruction[], ...how: [fee: number, units: number, skip: number]): Promise<Fired> {
    const { launcher } = this.o.pins, pay = paidBy(launcher, ixs), m = pay && this.pools.get(pay.market.toBase58())?.pool.m; if (!pay || !m || !endedKeeping(m)) return super.hand(ixs, ...how);
    const k = pay.record.toBase58(), a = await this.get([pay.record], (x) => !!x.of.get(k)?.owner.equals(launcher)).then((x) => x.of.get(k), (e) => refusal(e));
    if (!a || "ok" in a || !a.owner.equals(launcher)) return { ok: false, refused: false, code: null, index: -1, why: `the launcher's record of an ended market was not shown${a && "why" in a ? `: ${a.why}` : ""}`, logs: [] }; return super.hand(keeping(launcher, ixs, keptAt(a.data)), ...how);
  }
}
