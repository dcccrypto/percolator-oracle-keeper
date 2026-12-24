import { World, U } from "./world.js";
import { check } from "../plan.js";
const w = new World(), l = ["A","B"].map((x,i)=>w.launch(w.feed(x,100n*U*BigInt(i+1)))), maker = w.trader(1_000_000n*U), tk = w.taker(100_000n*U), k = w.keeper({official:{A:l[0],B:l[1]},takers:[tk.pfl], env:{LEAN_RPC_PER_MIN:"10",LEAN_USER_CAP_USD:"1000000"}});
await w.run(k, 30_000, () => l.every((x) => w.M(x.market).markPrice > 0n));
const t = w.trader(1_900n*U), other = w.trader(3_000n*U); w.trade(l[0].market,t,maker,90n*U); w.trade(l[1].market,t,other,45n*U);
w.post(l[0].feed, l[0].feed.price*85n/100n); w.post(l[1].feed, l[1].feed.price*116n/100n);
const f = (x: bigint) => Number(x)/1e6;
for (let i=0;i<20;i++){ await w.run(k,60_000); const p=w.P(t), c = check(p, new Map(l.map(x=>[x.market.toBase58(), w.M(x.market)])), BigInt(w.slot)), m=w.M(l[1].market); console.log(w.slot, l.map(x=>f(w.M(x.market).markPrice)), c.state, "cap",f(p.capital),"lock",f(p.totalLockedMm),"money",f(c.money),"mm",f(c.mm),"loss",f(c.loss),"unpaid",f(c.unpaid), "| pool B", f(m.realizedPool), "owed", f(m.totalPosPnl), "ins", f(m.insurance), "other", f(w.P(other).capital+w.P(other).totalLockedMm), "legs", w.P(other).legs.map(x=>f(x.posPnl))); }
console.log(w.lines.filter(x=>!/CRANK/.test(x)).join("\n").slice(0,3000));
