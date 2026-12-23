//! Golden cases for Liquidate (Core op 12) on a portfolio, produced by running a REAL percolator.so in LiteSVM.
//! HOW TO RUN: put this file next to boring_tests.rs of percolator-lean's svm-runner, add `#[cfg(test)] #[path = "golden_portfolio_liq.rs"] mod golden_portfolio_liq;` at its end,
//! replace `Keypair::new()` / `Address::new_unique()` in main.rs and boring_tests.rs by a counter-seeded `crate::det_keypair()` with `crate::det_reset()` (two programs must see the
//! same accounts), `cargo test --release --no-run`, then once per program:
//!   GOLDEN_ELF=<percolator.so> GOLDEN_OUT=<out.json> <test binary> golden_portfolio_cases       and merge the two files with merge-portfolio-golden.mjs.
//! Random states: GOLDEN_ELF, GOLDEN_ELF2, GOLDEN_OUT, GOLDEN_OUT2, GOLDEN_SEEDS=100 <test binary> golden_portfolio_fuzz, merge to a file of your own, then PORTFOLIO_GOLDEN=<file> on
//! src/lean/portfolio-rule.test.ts.
//! Every attempt starts from the same dumped accounts: refresh the other open legs in the keeper's order (gains, neutral, losses; a leg
//! that cannot pay is probed last), then Liquidate, all in one slot. Child of `boring_tests` so it can use `BoringEnv`, `Trader`, ...

use super::*;
use solana_instruction_error::InstructionError;
use solana_transaction_error::TransactionError;
use std::fmt::Write as _;

const USD: u64 = POS_SCALE;

fn elf() -> Vec<u8> { std::fs::read(std::env::var("GOLDEN_ELF").expect("GOLDEN_ELF")).expect("read GOLDEN_ELF") }
fn hex(b: &[u8]) -> String { let mut s = String::new(); for x in b { write!(s, "{x:02x}").unwrap(); } s }
fn data(e: &BoringEnv, a: &Address) -> Vec<u8> { e.svm.get_account(a).unwrap().data }
fn at(d: &[u8], o: usize) -> u64 { u64::from_le_bytes(d[o..o + 8].try_into().unwrap()) }

fn send(e: &mut BoringEnv, ix: Instruction, extra: &[&Keypair]) -> Result<(), u32> {
    e.svm.expire_blockhash();
    let payer = e.payer.insecure_clone();
    let mut s: Vec<&Keypair> = vec![&payer];
    s.extend_from_slice(extra);
    let tx = Transaction::new_signed_with_payer(&[ix], Some(&payer.pubkey()), &s, e.svm.latest_blockhash());
    match e.svm.send_transaction(tx) {
        Ok(_) => Ok(()),
        Err(f) => Err(match &f.err { TransactionError::InstructionError(_, InstructionError::Custom(c)) => *c, o => { if std::env::var("GOLDEN_TRACE").is_ok() { eprintln!("other error {o:?}"); } 9999 } }),
    }
}

/// open legs: (slot, market, rank) with rank 0 = unsettled gain, 1 = none, 2 = loss, at the market's current K
fn legs(e: &BoringEnv, pfl: &Address) -> Vec<(usize, Address, u8, u64)> {
    let d = data(e, pfl);
    let mut out = vec![];
    for i in 0..8usize {
        let b = 144 + i * 104;
        if d[b] == 0 || d[b + 1] == 0 { continue; }
        let m = Address::from(<[u8; 32]>::try_from(&d[b + 16..b + 48]).unwrap());
        let md = data(e, &m);
        let (k, ek, raw) = (at(&md, if d[b + 1] == 1 { 256 } else { 264 }), at(&d, b + 56), at(&d, b + 48));
        let den = POS_SCALE as u128 * K_SCALE as u128;
        let r = if k > ek && (raw as u128 * (k - ek) as u128) / den > 0 { 0 } else if ek > k { 2 } else { 1 };
        out.push((i, m, r, raw));
    }
    out
}
fn flat_gains(e: &BoringEnv, pfl: &Address) -> Vec<Address> {
    let d = data(e, pfl);
    (0..8usize).map(|i| 144 + i * 104).filter(|&b| d[b] != 0 && d[b + 1] == 0 && at(&d, b + 64) > 0)
        .map(|b| Address::from(<[u8; 32]>::try_from(&d[b + 16..b + 48]).unwrap())).collect()
}

struct Rec { cases: Vec<String>, tried: usize, ok: usize }
struct P<'a> { name: &'static str, t: &'a Trader }

fn snap(e: &BoringEnv, extra: &[Address]) -> Vec<(Address, Account)> {
    let mut k: Vec<Address> = e.markets.clone();
    k.extend(e.portfolios.iter().copied()); k.extend_from_slice(extra); k.push(e.dex); k.push(e.dex_vault);
    k.into_iter().map(|a| (a, e.svm.get_account(&a).unwrap())).collect()
}
fn restore(e: &mut BoringEnv, s: &[(Address, Account)]) { for (a, x) in s { e.svm.set_account(*a, x.clone()).unwrap(); } }
fn idx(e: &BoringEnv, m: &Address) -> usize { e.markets.iter().position(|x| x == m).unwrap() }

/// One attempt on the live state (the caller restores it).
fn attempt(e: &mut BoringEnv, liq: &Trader, pfl: Address, target: Address, mode: u8, qty: u64, with_flat: bool) -> String {
    let mut sib: Vec<_> = legs(e, &pfl).into_iter().filter(|l| l.1 != target).collect();
    sib.sort_by_key(|l| (l.2, l.0));
    let (mut steps, mut deferred, mut blocked) = (vec![], vec![], false);
    for (_, m, _, _) in &sib {
        let ix = ix_refresh_leg_flag(e.prog_id, e.dex, *m, pfl, 0);
        if send(e, ix, &[]).is_ok() { steps.push((*m, 0)); } else { deferred.push(*m); }
    }
    for m in deferred {
        let ix = ix_refresh_leg_flag(e.prog_id, e.dex, m, pfl, 2);
        if send(e, ix, &[]).is_ok() { steps.push((m, 2)); continue; }
        let ix = ix_refresh_leg_flag(e.prog_id, e.dex, m, pfl, 0);
        if send(e, ix, &[]).is_ok() { steps.push((m, 0)); } else { blocked = true; }
    }
    let mut trail: Vec<Address> = sib.iter().map(|l| l.1).collect();
    if with_flat { trail.extend(flat_gains(e, &pfl)); }
    let ix = with_trailing_markets(
        ix_liquidate_ext(e.prog_id, e.dex, target, pfl, liq.tok, e.mint, e.dex_vault, TOKEN_PROGRAM_ID, mode, qty, if mode == 1 { Some((liq.pfl, liq.kp.pubkey())) } else { None }),
        &trail,
    );
    let lk = liq.kp.insecure_clone();
    let r = if mode == 1 { send(e, ix, &[&lk]) } else { send(e, ix, &[]) };
    let st: Vec<String> = steps.iter().map(|(m, f)| format!("[{},{}]", idx(e, m), f)).collect();
    let post = if r.is_ok() { format!(",\"postPfl\":\"{}\",\"postMkt\":\"{}\"", hex(&data(e, &pfl)), hex(&data(e, &target))) } else { String::new() };
    format!("{{\"market\":{},\"mode\":{mode},\"qty\":\"{qty}\",\"flat\":{with_flat},\"steps\":[{}],\"blocked\":{blocked},\"err\":{}{post}}}", idx(e, &target), st.join(","), r.err().unwrap_or(0))
}

fn case(rec: &mut Rec, e: &mut BoringEnv, liq: &Trader, name: &str, story: &str, ps: &[P], quarter: bool) {
    let s = snap(e, &[liq.tok]);
    let mut atts = vec![];
    for (pi, p) in ps.iter().enumerate() {
        let pfl = p.t.pfl;
        for (_, m, _, raw) in legs(e, &pfl) {
            let mut variants = vec![(0u8, 0u64, true), (1, 0, true), (1, raw / 2, true), (0, raw / 2, true)];
            if quarter { variants.extend([(1, raw / 10, true), (1, raw - 1, true)]); }
            if !flat_gains(e, &pfl).is_empty() { variants.extend([(0, 0, false), (1, 0, false)]); }
            for (mode, qty, wf) in variants {
                let a = attempt(e, liq, pfl, m, mode, qty, wf);
                rec.tried += 1; if a.contains("\"err\":0") { rec.ok += 1; }
                atts.push(format!("{{\"pfl\":{pi},{}", &a[1..]));
                restore(e, &s);
            }
        }
    }
    let mk: Vec<String> = e.markets.iter().map(|m| format!("{{\"key\":\"{m}\",\"data\":\"{}\"}}", hex(&data(e, m)))).collect();
    let pf: Vec<String> = ps.iter().map(|p| format!("{{\"name\":\"{}\",\"key\":\"{}\",\"data\":\"{}\"}}", p.name, p.t.pfl, hex(&data(e, &p.t.pfl)))).collect();
    rec.cases.push(format!("{{\"name\":\"{name}\",\"story\":\"{story}\",\"slot\":{},\"markets\":[{}],\"portfolios\":[{}],\"liq\":{{\"key\":\"{}\",\"data\":\"{}\"}},\"attempts\":[{}]}}",
        e.slot, mk.join(","), pf.join(","), liq.pfl, hex(&data(e, &liq.pfl)), atts.join(",")));
}

fn mk(e: &mut BoringEnv, front: Option<u16>) -> Address { e.create_market_with_ins_auth(100 * USD, 50, 500, 250, 50, 0, 100, front, None) }
fn env() -> BoringEnv { crate::det_reset(); BoringEnv::new(&elf()) }
fn rich(e: &mut BoringEnv) -> Trader { e.create_trader(1_000_000 * USD, 1_000_000 * USD) }
fn thin(e: &mut BoringEnv, atoms: u64) -> Trader { e.create_trader(atoms, atoms) }
fn write(rec: Rec, out: &str) {
    std::fs::write(std::env::var(out).expect(out), format!("{{\"cases\":[\n{}\n]}}\n", rec.cases.join(",\n"))).unwrap();
    eprintln!("cases {} attempts {} accepted {}", rec.cases.len(), rec.tried, rec.ok);
}

#[test]
fn golden_portfolio_cases() {
    let mut rec = Rec { cases: vec![], tried: 0, ok: 0 };
    // one leg, equity one atom around its MM: loss 20, MM 4.5 at 90
    for (d, n) in [(-1i64, "below"), (0, "at"), (1, "above")] {
        let mut e = env(); let mb = mk(&mut e, Some(5000)); let lp = rich(&mut e); let liq = rich(&mut e);
        let v = thin(&mut e, (24_500_000 + d) as u64);
        e.trade(mb, &v, &lp, 0, 2 * USD); e.update_oracle(mb, 90 * USD, 0, 0);
        case(&mut rec, &mut e, &liq, &format!("single-{n}-mm"), "one long leg, equity one atom around its MM", &[P { name: "victim", t: &v }], d < 0);
    }
    // hedge: long MB, short ME; the MB leg's own equity one atom around floor(MM / 2), the odd MM 4500001 has no exact half
    for (d, n) in [(-1i64, "below"), (0, "at"), (1, "above")] {
        let mut e = env(); let mb = mk(&mut e, Some(5000)); let me = mk(&mut e, Some(5000)); let lp = rich(&mut e); let liq = rich(&mut e);
        let v = thin(&mut e, (19_999_960 + 4_500_001 + 2_250_000 + d) as u64);
        e.trade(mb, &v, &lp, 0, 2 * USD); e.trade(me, &lp, &v, 0, 2 * USD);
        // pay for ME's gains is missing: an outsider's gain keeps P+ above R, so the victim's ME gain stays unpaid
        let (w, l) = (rich(&mut e), rich(&mut e)); e.trade(me, &l, &w, 0, 100 * USD);
        e.update_oracle(mb, 90_000_020, 0, 0); e.update_oracle(me, 90_000_020, 0, 0); e.touch_oracle(mb); e.touch_oracle(me);
        e.refresh(me, &w); e.refresh(me, &v);
        case(&mut rec, &mut e, &liq, &format!("hedge-{n}-half-mm"), "hedged long + short, portfolio healthy, one leg's own equity around half its MM", &[P { name: "victim", t: &v }], false);
    }
    // hedge at 91: refused on portfolio-v1, taken over on leg-v1
    {
        let mut e = env(); let mb = mk(&mut e, Some(5000)); let me = mk(&mut e, Some(5000)); let lp = rich(&mut e); let liq = rich(&mut e);
        let v = thin(&mut e, 25 * USD); let (w, l) = (rich(&mut e), rich(&mut e));
        e.trade(mb, &v, &lp, 0, 2 * USD); e.trade(me, &lp, &v, 0, 2 * USD); e.trade(me, &l, &w, 0, 100 * USD);
        e.update_oracle(mb, 91 * USD, 0, 0); e.update_oracle(me, 91 * USD, 0, 0); e.touch_oracle(mb); e.touch_oracle(me);
        e.refresh(me, &w); e.refresh(me, &v);
        case(&mut rec, &mut e, &liq, "hedge-unpaid-gain-healthy", "the losing leg is under its MM, the unpaid gain of the other keeps the portfolio healthy; the losers can pay", &[P { name: "victim", t: &v }, P { name: "loser", t: &l }], false);
        e.refresh(me, &l);
        case(&mut rec, &mut e, &liq, "hedge-gain-backed-by-refresh", "the same after the solvent loser was refreshed: the gain can be paid, the portfolio is healthy for good", &[P { name: "victim", t: &v }], false);
        // stale sibling: ME's last update 50 and 51 slots old (maxStaleness 50) in the attempt's slot
        let s = snap(&e, &[liq.tok]); let slot = e.slot;
        for (age, n) in [(50u64, "at"), (51, "past")] {
            restore(&mut e, &s); e.slot = slot; e.advance_slot(0);
            let lo = read_u64(&e.svm, &me, MKT_LAST_ORACLE_SLOT); while e.slot < lo + age - 1 { e.advance_slot(1); } e.touch_oracle(mb);
            case(&mut rec, &mut e, &liq, &format!("backed-sibling-{n}-staleness"), "ME's oracle at / past maxStaleness, its gain can be paid from the pool", &[P { name: "victim", t: &v }], false);
        }
    }
    for (age, n) in [(50u64, "at"), (51, "past")] {
        let mut e = env(); let mb = mk(&mut e, Some(5000)); let me = mk(&mut e, Some(5000)); let lp = rich(&mut e); let liq = rich(&mut e);
        let v = thin(&mut e, 25 * USD); let (w, l) = (rich(&mut e), rich(&mut e));
        e.trade(mb, &v, &lp, 0, 2 * USD); e.trade(me, &lp, &v, 0, 2 * USD); e.trade(me, &l, &w, 0, 100 * USD);
        e.update_oracle(mb, 91 * USD, 0, 0); e.update_oracle(me, 91 * USD, 0, 0); e.refresh(me, &w); e.refresh(me, &v);
        let lo = read_u64(&e.svm, &me, MKT_LAST_ORACLE_SLOT); while e.slot < lo + age - 1 { e.advance_slot(1); } e.touch_oracle(mb);
        case(&mut rec, &mut e, &liq, &format!("stale-sibling-gain-{n}-staleness"), "an unpaid sibling gain counts until its market's oracle is older than maxStaleness", &[P { name: "victim", t: &v }], false);
    }
    // #338: the hedge leg is fine on its own, the other is under its MM
    {
        let mut e = env(); let mb = mk(&mut e, Some(5000)); let me = mk(&mut e, Some(5000)); let lp = rich(&mut e); let liq = rich(&mut e);
        let v = thin(&mut e, 20 * USD);
        e.trade(mb, &v, &lp, 0, 2 * USD); e.trade(me, &lp, &v, 0, 2 * USD);
        e.update_oracle(me, 106_500_000, 0, 0); e.touch_oracle(mb); e.touch_oracle(me);
        case(&mut rec, &mut e, &liq, "sibling-under-its-mm", "portfolio under water: only the leg under its own MM may be taken", &[P { name: "victim", t: &v }], true);
    }
    // a refresh locks margin again from the shared capital, so one leg carries what the whole portfolio is short of
    {
        let mut e = env(); let mb = mk(&mut e, Some(5000)); let me = mk(&mut e, Some(5000)); let mj = mk(&mut e, Some(5000)); let lp = rich(&mut e); let liq = rich(&mut e);
        let v = thin(&mut e, 30 * USD);
        for m in [mb, me, mj] { e.trade(m, &v, &lp, 0, 2 * USD); }
        e.update_oracle(mb, 94 * USD, 0, 0); e.update_oracle(me, 97 * USD, 0, 0); e.touch_oracle(mj); e.touch_oracle(mb); e.touch_oracle(me); e.refresh(mb, &v); e.refresh(me, &v); e.refresh(mj, &v);
        case(&mut rec, &mut e, &liq, "three-legs-shared-capital", "three long legs, the portfolio under its total MM: only the leg that is short of its own MM goes", &[P { name: "victim", t: &v }], true);
    }
    // unpaid gain, 116; the loser is bankrupt; Mode 0 empties the buffer (none), ME winds down, the credit ends: accepted
    for (buf, n) in [(0u64, "no-buffer"), (100_000 * USD, "buffer-pays")] {
        let mut e = env(); let mb = mk(&mut e, Some(5000)); let me = mk(&mut e, Some(5000)); let lp = rich(&mut e); let liq = rich(&mut e);
        let v = thin(&mut e, 25 * USD); let w = rich(&mut e); let l = thin(&mut e, 600 * USD);
        if buf > 0 { e.deposit_buffer(me, buf); }
        e.trade(mb, &v, &lp, 0, 2 * USD); e.trade(me, &lp, &v, 0, 2 * USD); e.trade(me, &l, &w, 0, 100 * USD);
        e.update_oracle(mb, 91 * USD, 0, 0); e.update_oracle(me, 91 * USD, 0, 0); e.touch_oracle(mb); e.touch_oracle(me);
        e.refresh(me, &w); e.refresh(me, &v);
        case(&mut rec, &mut e, &liq, &format!("unpaid-gain-bankrupt-loser-{n}"), "116 while the unpaid gain counts; its loser is bankrupt", &[P { name: "victim", t: &v }, P { name: "loser", t: &l }], false);
        let r = attempt(&mut e, &liq, l.pfl, me, 0, 0, true); assert!(r.contains("\"err\":0"), "mode 0 on the bankrupt loser: {r}");
        assert_eq!(read_u8(&e.svm, &me, MKT_STATUS), if buf == 0 { 1 } else { 0 }, "{n}");
        case(&mut rec, &mut e, &liq, &format!("unpaid-gain-after-mode0-{n}"), "the same after Mode 0 on the loser", &[P { name: "victim", t: &v }], true);
    }
    // bankrupt target, bankrupt sibling
    {
        let mut e = env(); let mb = mk(&mut e, Some(5000)); let me = mk(&mut e, Some(5000)); let lp = rich(&mut e); let liq = rich(&mut e);
        let v = thin(&mut e, 25 * USD); let x = thin(&mut e, 25 * USD);
        e.deposit_buffer(mb, 1_000 * USD);
        e.trade(mb, &v, &lp, 0, 2 * USD); e.trade(me, &v, &lp, 0, 2 * USD); e.trade(mb, &x, &lp, 0, 2 * USD);
        e.update_oracle(mb, 85 * USD, 0, 0); e.touch_oracle(me); e.touch_oracle(mb);
        case(&mut rec, &mut e, &liq, "bankrupt-leg", "the MB leg cannot pay its loss; the ME leg is flat and next to a bankrupt (probed) sibling; a second portfolio is bankrupt on one leg", &[P { name: "victim", t: &v }, P { name: "single", t: &x }], true);
        for (px, n) in [(93u64, "above"), (91, "below")] {
            e.update_oracle(me, px * USD, 0, 0); e.touch_oracle(mb);
            case(&mut rec, &mut e, &liq, &format!("bankrupt-leg-sibling-{n}-its-mm"), "one leg is bankrupt and the portfolio under its total MM: the other leg goes only when it is under its own MM", &[P { name: "victim", t: &v }], false);
        }
    }
    // under its own MM next to a bankrupt sibling and an unpaid gain: the bankrupt one's MM still counts, its margin does not
    for (c, n) in [(34u64, "under"), (35, "under-half"), (36, "healthy")] {
        let mut e = env(); let mb = mk(&mut e, Some(5000)); let me = mk(&mut e, Some(5000)); let mj = mk(&mut e, Some(5000)); let lp = rich(&mut e); let liq = rich(&mut e);
        let v = thin(&mut e, c * USD); let (w, l) = (rich(&mut e), rich(&mut e));
        e.trade(mb, &v, &lp, 0, 2 * USD); e.trade(mj, &v, &lp, 0, 2 * USD); e.trade(me, &lp, &v, 0, USD); e.trade(me, &l, &w, 0, 100 * USD);
        e.update_oracle(me, 92 * USD, 0, 0); e.update_oracle(mj, 78 * USD, 0, 0); e.update_oracle(mb, 87 * USD, 0, 0); for m in [mb, me, mj] { e.touch_oracle(m); }
        e.refresh(me, &w); e.refresh(me, &v);
        case(&mut rec, &mut e, &liq, &format!("bankrupt-sibling-unpaid-gain-{n}"), "a leg under its MM next to a bankrupt sibling and an unpaid gain", &[P { name: "victim", t: &v }], false);
    }
    // a closed leg with a pending gain: it counts, and its market must be an account (122 without)
    for (px, n) in [(89u64, "healthy"), (88, "under")] {
        let mut e = env(); let mb = mk(&mut e, Some(5000)); let me = mk(&mut e, Some(5000)); let lp = rich(&mut e); let liq = rich(&mut e);
        let v = thin(&mut e, 25 * USD); let (w, l) = (rich(&mut e), rich(&mut e));
        e.trade(mb, &v, &lp, 0, 2 * USD); e.trade(me, &lp, &v, 0, 2 * USD); e.trade(me, &l, &w, 0, 100 * USD);
        e.update_oracle(me, 91 * USD, 0, 0); e.touch_oracle(mb); e.touch_oracle(me);
        e.refresh(me, &w); e.refresh(me, &v); e.refresh(mb, &v);
        e.trade(me, &v, &w, 4, 2 * USD);
        assert!(!flat_gains(&e, &v.pfl).is_empty(), "the closed ME leg keeps its unpaid gain");
        e.update_oracle(mb, px * USD, 0, 0); e.touch_oracle(me); e.touch_oracle(mb);
        case(&mut rec, &mut e, &liq, &format!("closed-leg-pending-gain-{n}"), "one open leg, under its MM (healthy) or under half of it (under), and a closed one whose gain is not paid yet", &[P { name: "victim", t: &v }], false);
    }
    // a side reduced by an ADL (oi < raw basis)
    {
        let mut e = env(); let mb = mk(&mut e, Some(5000)); let me = mk(&mut e, Some(5000)); let lp = rich(&mut e); let lp2 = rich(&mut e); let liq = rich(&mut e);
        e.deposit_buffer(mb, 500 * USD);
        let small = thin(&mut e, 12 * USD); let v = thin(&mut e, 25 * USD);
        e.trade(mb, &small, &lp, 0, 2 * USD); e.trade(mb, &lp2, &v, 0, 4 * USD); e.trade(me, &v, &lp, 0, USD);
        e.update_oracle(mb, 80 * USD, 0, 0);
        let r = attempt(&mut e, &liq, small.pfl, mb, 0, 0, true); assert!(r.contains("\"err\":0"), "{r}");
        assert!(read_u64(&e.svm, &mb, MKT_OI_SHORT) < read_u64(&e.svm, &mb, MKT_RAW_BASIS_SHORT));
        e.refresh(mb, &v);
        let mut px = 100;
        loop {
            px += 1; assert!(px < 200); e.update_oracle(mb, px * USD, 0, 0); e.touch_oracle(me); e.touch_oracle(mb);
            let s = snap(&e, &[liq.tok]); let ok = attempt(&mut e, &liq, v.pfl, mb, 1, 0, true).contains("\"err\":0"); restore(&mut e, &s); if ok { break; }
        }
        case(&mut rec, &mut e, &liq, "adl-reduced-side", "the target leg's side was cut by an ADL", &[P { name: "victim", t: &v }], true);
    }
    write(rec, "GOLDEN_OUT");
}

struct Rng(u64);
impl Rng {
    fn n(&mut self) -> u64 { self.0 = self.0.wrapping_add(0x9E3779B97F4A7C15); let mut z = self.0; z = (z ^ (z >> 30)).wrapping_mul(0xBF58476D1CE4E5B9); z = (z ^ (z >> 27)).wrapping_mul(0x94D049BB133111EB); z ^ (z >> 31) }
    fn r(&mut self, a: u64, b: u64) -> u64 { a + self.n() % (b - a + 1) }
}
/// moves the mark towards `to`, one clamped update per slot; a market that takes no update any more is left alone
fn try_move(e: &mut BoringEnv, m: Address, to: u64) {
    for _ in 0..12 {
        let cur = read_u64(&e.svm, &m, MKT_MARK_PRICE); let cap = cur * (read_u64(&e.svm, &m, MKT_MAX_MOVE_BPS) / 2).max(1) / 10_000;
        let p = if to > cur { cur + (to - cur).min(cap) } else { cur - (cur - to).min(cap) };
        e.advance_slot(1);
        let ix = ix_update_oracle(e.prog_id, m, e.oracle.pubkey(), p, 0, 0); let o = e.oracle.insecure_clone();
        if send(e, ix, &[&o]).is_err() || p == to { return; }
    }
}
fn try_trade(e: &mut BoringEnv, m: Address, a: &Trader, b: &Trader, q: u64) {
    for t in [a, b] { for (_, k, _, _) in legs(e, &t.pfl) { let ix = ix_refresh_leg_flag(e.prog_id, e.dex, k, t.pfl, 0); let _ = send(e, ix, &[]); } }
    let mut tr = open_leg_markets_for_pfl(&e.svm, &a.pfl, &[m]); tr.extend(open_leg_markets_for_pfl(&e.svm, &b.pfl, &[m]));
    let ix = with_trailing_markets(ix_trade_ext(e.prog_id, e.dex, m, a.pfl, a.kp.pubkey(), b.pfl, b.kp.pubkey(), 4, q, 0), &tr);
    let (x, y) = (a.kp.insecure_clone(), b.kp.insecure_clone()); let _ = send(e, ix, &[&x, &y]);
}

#[test]
fn golden_portfolio_fuzz() {
    // both programs answer from the same accounts: GOLDEN_ELF2 is swapped in for a second pass over every case. Odd seeds let the first one drive the history, even seeds the second.
    let elfs = [elf(), std::fs::read(std::env::var("GOLDEN_ELF2").expect("GOLDEN_ELF2")).unwrap()];
    let seeds: u64 = std::env::var("GOLDEN_SEEDS").ok().and_then(|s| s.parse().ok()).unwrap_or(0);
    let mut rec = [Rec { cases: vec![], tried: 0, ok: 0 }, Rec { cases: vec![], tried: 0, ok: 0 }];
    for seed in 1..=seeds {
        let mut g = Rng(seed.wrapping_mul(0x1234_5678_9abc_def1)); let mut e = env(); let id = e.prog_id; let drv = (seed % 2 == 0) as usize; e.svm.add_program(id, &elfs[drv]).unwrap();
        let ms: Vec<Address> = (0..3).map(|i| { let f = if (seed + i) % 2 == 0 { Some(5000) } else { None }; mk(&mut e, f) }).collect();
        for m in &ms { if g.r(0, 2) == 0 { e.deposit_buffer(*m, g.r(1, 400) * USD / 10); } }
        let lp = rich(&mut e); let liq = rich(&mut e); let liq2 = rich(&mut e); // liq2 takes over what the history closes, so liq stays without legs
        let th: Vec<Trader> = (0..5).map(|_| { let c = g.r(10 * USD, 36 * USD); thin(&mut e, c) }).collect();
        for _ in 0..14 {
            let (i, j) = (g.r(0, 4) as usize, g.r(0, 6) as usize); if i == j { continue; }
            let b = if j < 5 { &th[j] } else { &lp }; let m = ms[g.r(0, 2) as usize]; let q = g.r(USD / 4, 3 * USD);
            if g.r(0, 1) == 0 { try_trade(&mut e, m, &th[i], b, q); } else { try_trade(&mut e, m, b, &th[i], q); }
        }
        let drift: Vec<u64> = ms.iter().map(|_| g.r(955, 1045)).collect();
        for round in 0..7 {
            for (m, d) in ms.iter().zip(&drift) { let c = read_u64(&e.svm, m, MKT_MARK_PRICE); let to = c * g.r(d - 25, d + 25) / 1000; if g.r(0, 3) > 0 { try_move(&mut e, *m, to); } }
            for _ in 0..g.r(0, 4) { let t = &th[g.r(0, 4) as usize]; let l = legs(&e, &t.pfl); if l.is_empty() { continue; } let k = l[g.r(0, l.len() as u64 - 1) as usize]; if k.2 == 0 || g.r(0, 2) == 0 { let ix = ix_refresh_leg_flag(e.prog_id, e.dex, k.1, t.pfl, 0); let _ = send(&mut e, ix, &[]); } }
            if g.r(0, 3) == 0 { let (i, m) = (g.r(0, 4) as usize, ms[g.r(0, 2) as usize]); let q = find_leg(&e, th[i].pfl, m); if q.1 > 0 { if q.0 == 1 { try_trade(&mut e, m, &lp, &th[i], q.1); } else { try_trade(&mut e, m, &th[i], &lp, q.1); } } }
            if g.r(0, 5) == 0 { e.advance_slot(g.r(20, 45)); }
            for m in &ms { if g.r(0, 4) > 0 { let c = read_u64(&e.svm, m, MKT_MARK_PRICE); try_move(&mut e, *m, c); } }
            if round < 2 { continue; }
            let ps: Vec<P> = th.iter().map(|t| P { name: "t", t }).collect();
            for k in [1 - drv, drv] { e.svm.add_program(id, &elfs[k]).unwrap(); case(&mut rec[k], &mut e, &liq, &format!("fuzz-{seed}-{round}"), "random history", &ps, false); }
            // carry on with a random liquidation when it lands, so that wound-down markets and cut sides appear
            for _ in 0..3 { let t = &th[g.r(0, 4) as usize]; let l = legs(&e, &t.pfl); if l.is_empty() { continue; } let k = l[g.r(0, l.len() as u64 - 1) as usize]; let md = g.r(0, 1) as u8; let _ = attempt(&mut e, &liq2, t.pfl, k.1, md, 0, true); }
        }
    }
    let [a, b] = rec; write(a, "GOLDEN_OUT"); write(b, "GOLDEN_OUT2");
}

/// RefreshLeg on a CLOSED leg pays its pending gain once the market holds enough for all recorded gains (settle-path.ts relies on it): not before, and not in part.
#[test]
fn golden_closed_leg_refresh() {
    let mut e = env(); let mb = mk(&mut e, None); let me = mk(&mut e, None); let lp = rich(&mut e);
    let v = thin(&mut e, 25 * USD); let (w, l) = (rich(&mut e), rich(&mut e));
    e.trade(mb, &v, &lp, 0, 2 * USD); e.trade(me, &lp, &v, 0, 2 * USD); e.trade(me, &l, &w, 0, 100 * USD);
    e.update_oracle(me, 91 * USD, 0, 0); e.touch_oracle(mb); e.touch_oracle(me);
    e.refresh(me, &w); e.refresh(me, &v); e.refresh(mb, &v);
    e.trade(me, &v, &w, 4, 2 * USD);
    e.touch_oracle(me); e.touch_oracle(mb);
    let row = |e: &BoringEnv| { let d = data(e, &v.pfl); let i = (0..8usize).map(|i| 144 + i * 104).find(|&b| d[b..b + 1] != [0] && d[b + 16..b + 48] == me.to_bytes()); (i.map(|b| (d[b + 1], at(&d, b + 64))), (0..18usize).map(|k| at(&d, k * 8)).collect::<Vec<_>>()) };
    let (id, dex) = (e.prog_id, e.dex); let a = row(&e);
    let r1 = send(&mut e, ix_refresh_leg_flag(id, dex, me, v.pfl, 0), &[]); let b = row(&e);
    let r2 = send(&mut e, ix_refresh_leg_flag(id, dex, me, l.pfl, 0), &[]); let c = row(&e);
    let r3 = send(&mut e, ix_refresh_leg_flag(id, dex, me, v.pfl, 0), &[]); let h = row(&e);
    let r4 = send(&mut e, ix_refresh_leg_flag(id, dex, me, lp.pfl, 0), &[]);
    let r5 = send(&mut e, ix_refresh_leg_flag(id, dex, me, v.pfl, 0), &[]); let d = row(&e);
    eprintln!("closed leg before {a:?}\nrefresh with both losers unsettled {r1:?} {b:?}\nthe big loser settled {r2:?} {c:?}\nrefresh: 900 of 918 is there {r3:?} {h:?}\nthe other loser settled {r4:?}\nrefresh: 918 of 918 is there {r5:?} {d:?}");
    assert_eq!(a.0.map(|x| x.0), Some(0), "the leg is closed"); assert!(a.0.unwrap().1 > 0, "with a pending gain");
    assert!(r1.is_ok() && r2.is_ok() && r3.is_ok() && r4.is_ok() && r5.is_ok()); assert_eq!(c.0, b.0, "settling the loser alone does not pay it"); assert_eq!(h, c, "nothing is paid while the market holds less than all gains");
    assert!(d.0.map_or(0, |x| x.1) < c.0.unwrap().1, "the refresh of the closed leg pays the gain");
    assert!(d.1.iter().zip(&c.1).any(|(x, y)| x > y), "into the header");
}
