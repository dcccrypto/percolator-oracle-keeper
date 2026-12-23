#!/usr/bin/env python3
"""Mutants of src/lean/liquidation.ts (and of keepalive-fetch.ts and rpc-failover.ts where a fourth field names the file): every rule is broken once, the named tests must notice. Works on a COPY of the tree (argv[1] = an empty directory), never on this checkout.
   python3 src/lean/sim/mutants.py /tmp/liq-mutants [M3 M7 ...]"""
import os, re, shutil, subprocess, sys
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '../../..'))
OUT = os.path.abspath(sys.argv[1])
LIQ, KA, FO, RPC = 'src/lean/liquidation.ts', 'src/lean/keepalive-fetch.ts', 'src/rpc-failover.ts', 'src/lean/rpc.ts'
SRCS = {f: open(f'{ROOT}/{f}').read() for f in (LIQ, KA, FO, RPC)}
TESTS = ['src/lean/liquidation-overlay.test.ts', 'src/lean/keepalive-fetch.test.ts', 'src/lean/lean-keeper.test.ts', 'src/lean/keeper-stack-r3.test.ts', 'src/lean/keeper-stack-r3-fix.test.ts']
M = [
    ('M1 a victim with an open transaction is planned again', 'if (open || ahead(r.victim)) hold.set', 'if (!open && ahead(r.victim)) hold.set'),
    ('M2 a landed liquidation the read does not show is planned again', 'if (open || ahead(r.victim)) hold.set', 'if (open) hold.set'),
    ('M3 our own unseen slices are not credited', 'const p = r.liqPfl && ahead(r.liqPfl) ? T.get(r.liqPfl) : undefined', 'const p = r.liqPfl && ahead(r.liqPfl) && false ? T.get(r.liqPfl) : undefined'),
    ('M4 a portfolio with an open transaction takes another market or side', 'const shut = b !== undefined && b !== mine && !(b === HELD && hasLeg(p, e.market));', 'const shut = b === "never";'),
    ('M43 a new leg is taken while a transaction on a held one is open', 'pend.get(p.key) ?? (had ? HELD : `${r.market}:${r.side}`)', '(had ? "" : `${r.market}:${r.side}`) || (undefined as any)'),
    ('M44 a held market waits for every open transaction', '&& !(b === HELD && hasLeg(p, e.market))', ''),
    ('M5 a refusal from an older bank counts', 'return !current ? null : { ok: false,', 'return { ok: false,'),
    ('M6 the plan does not see its own earlier plans', 'if (best) {\n        this.turns.delete', 'if (best && this.nonce < 0) {\n        this.turns.delete'),
    ('M7 effects end by a timer, not by a read', 'ahead = (k: string | null) => r.slot === null || r.slot > at(k);', 'ahead = (k: string | null) => r.slot === null || (void k, this.now() - r.sinceMs < 60_000);'),
    ('M8 a refused leg stays first', 'tries(a.e) - tries(b.e) || ', ''),
    ('M9 unservable legs take a slot', 'if (liqs.length >= Math.max(0, this.policy.maxLiquidationsPerTick))', 'if (liqs.length + this.stats.unserved >= Math.max(0, this.policy.maxLiquidationsPerTick))'),
    ('M10 no probe limit', 'if (probe && probes)', 'if (false && probe && probes)'),
    ('M11 a probe keeps the loop hot', 'if (probe) probes++; else fresh++;', 'if (probe) probes++; fresh++;'),
    ('M12 the cap is not kept', 'if (liqs.length >= Math.max(0, this.policy.maxLiquidationsPerTick))', 'if (liqs.length >= 99)'),
    ('M13 two legs of one victim in one tick', 'if (used.has(e.portfolio)) {', 'if (false) {'),
    ('M14 a slice beats a whole leg', '(plan.full ? 0 : 10)', '(plan.full ? 10 : 0)'),
    ('M15 the side tag is ignored', 'if (role && role !== want)', 'if (role && role !== want && false)'),
    ('M16 portfolios of another key or dex are used', 'filter((p) => p.owner === me && p.dex === dex.toBase58())', 'filter(() => me !== "")'),
    ('M17 a credit that does not fit is ignored', 'pend.set(p.key, "unknown");\n      else', 'void 0;\n      else'),
    ('M18 processed counts as landed', '(st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")', 'st.confirmationStatus !== undefined'),
    ('M19 a failure is final before it is finalized', 'if (st.confirmationStatus !== "finalized" && !expired) return false;', ''),
    ('M20 expiry without the margin and the history proof', 'return a && a.slot >= now!.bank ? a : null;', 'return a;'),
    ('M21 dropped sends are not sent again', 'await Promise.all(due.filter((x) => isOpen(x) && !x.err', 'await Promise.all(due.filter((x) => false && !x.err'),
    ('M22 sent before it is journaled', 'if (!this.writeJournal()) { this.recs', 'if (false) { this.recs'),
    ('M23 landed records are not kept over a restart', 'entries: this.recs.map(', 'entries: this.recs.filter((r) => r.slot === null).map('),
    ('M24 a restored record forgets side and quantity', "side: typeof e.side === \"number\" ? e.side : null", 'side: null'),
    ('M25 a read from before a dropped record is planned on', 'if (s.slot < this.dropped) throw', 'if (false) throw'),
    ('M46 one read that claims a far slot stops the keeper', 'if (s.slot < this.dropped) throw', 'if (s.slot + KEEP_SLOTS < (this.dropped = Math.max(this.dropped, s.slot))) throw'),
    ('M26 the discovery read is used up by a failed or old read', 'if (full && s.slot >= this.fullUntil) this.activeKeys', 'if (full) this.activeKeys'),
    ('M27 every account is taken to be as new as the newest answer', 's.at.set(k.toBase58(), slot);', 's.at.set(k.toBase58(), this.heard.slot);'),
    ('M28 no at-risk alarm', '.filter((y) => t - y.sinceMs > AT_RISK_ALARM_MS)', '.filter(() => false)'),
    ('M29 no alarm when reads stand still', 'if (still > AT_RISK_ALARM_MS)', 'if (false)'),
    ('M30 no failed-sends alarm', 'if (bad >= FAIL_MIN', 'if (false && bad >= FAIL_MIN'),
    ('M31 one failed send is an alarm', 'if (bad >= FAIL_MIN && bad >= FAIL_RATE * this.results.length)', 'if (bad >= 1)'),
    ('M32 sends without a verdict are not counted', 'if (r.unjudged) this.stats.liqUnjudged++;', ''),
    ('M33 no answer from a simulation stops the liquidation', 'if (!v && !liq) return;', 'if (!v) return;'),
    ('M34 a refresh is sent without a verdict', 'if (!v && !liq) return;', ''),
    ('M35 a victim being liquidated is refreshed', '!hold.has(e.portfolio) && !used.has(e.portfolio) && !flying', '!flying'),
    ('M36 no margin step after a refusal', '(this.refused.get(legKey(e)) ?? 0) + (this.lagSlots', '0 + (this.lagSlots'),
    ('M37 no margin step for an old read', '(this.lagSlots >= LeanLiquidator.OLD_READ_SLOTS ? 1 : 0)', '0'),
    ('M38 the margin can cost a takeover', 'i >= 0; i--) {\n      let best', 'i >= 0; i = -1) {\n      let best'),
    ('M39 no warning at zero capital', 's.freeTakeover[k] === "0"', 'false'),
    ('M40 a tick waits for its transactions', 'await this.push(r);\n    } catch', 'await this.push(r); await new Promise<void>((z) => setTimeout(z, 3_000));\n    } catch'),
    ('M41 the refusal count is never cleared', 'for (const k of [...this.refused.keys()]) if (!live.has(k)) this.refused.delete(k);', ''),
    ('M45 an open refresh speeds the loop up', 'if (this.open().some((r) => r.kind === "liq")) this.hot = true;', 'if (this.open().length) this.hot = true;'),
    ('M47 the clock may run backwards', 'if (t < last) { ahead += last - t; return last; }', 'if (t < last && this.nonce < 0) { ahead += last - t; return last; }'),
    ('M48 one short scan forgets known legs', '&& !legs?.has(k)', ''),
    ('M42 a simulation OK from an older bank passes as current', 'unjudged: !v?.current', 'unjudged: !v'),
    # council round 1 of #576
    ('M49 a leg shut out by our own transactions gets no turn', 'else if (has === undefined && !this.turns.has(x.wait) &&', 'else if (has === undefined && !this.turns.has(x.wait) && this.nonce < 0 &&'),
    ('M76 refused legs take turns without a limit', 'Math.abs(s.slot - this.turnAt[kind]) >= LeanLiquidator.AGAIN_SLOTS &&', '(kind === "again" || Math.abs(s.slot - this.turnAt[kind]) >= LeanLiquidator.AGAIN_SLOTS) &&'),
    ('M77 a leg refused once never gets a turn', '(tries(e) > 0 || big || waited >= LeanLiquidator.TURN_MS)', '(!tries(e) && (big || waited >= LeanLiquidator.TURN_MS))'),
    ('M78 refused legs get one turn, never another', 'this.turnAt[kind] = s.slot;', 'this.turnAt[kind] = kind === "again" ? NaN : s.slot;'),
    ('M79 one far slot ends the turns of refused legs', 'Math.abs(s.slot - this.turnAt[kind])', '(s.slot - this.turnAt[kind])'),
    ('M80 a refresh gets no more time for its verdict than a liquidation', 'static REFRESH_SIM_MS = 8_000;', 'static REFRESH_SIM_MS = 1_500;'),
    ('M81 a refresh is asked about again while the first question is open', '!this.asking.has(refKey(e)) && ', ''),
    ('M82 the tick waits for every refresh', 'within(LeanLiquidator.SIM_MS, Promise.all(refs.map(refresh1)))', 'within(1e9, Promise.all(refs.map(refresh1)))'),
    ('M83 a refresh is sent although a liquidation of that portfolio has begun', 'if (!liq && j.keys.some((k) => this.open()', 'if (!liq && !live && j.keys.some((k) => this.open()'),
    ('M50 a turn is not respected', '(turn !== undefined && turn !== mine)', '(turn === "never")'),
    ('M51 a turn outlives the leg it was given to', 'if (!kept.has(k)) this.turns.delete(k);', 'void k;'),
    ('M52 an open transaction shuts its portfolio until its blockhash is dead', 'if (s.slot - r.atSlot >= LeanLiquidator.LOST_SLOTS) lost.add(r);', ''),
    ('M53 a transaction that counts as lost frees its victim too', 'if (open || ahead(r.victim)) hold.set', 'if (open ? s.slot - (r.atSlot ?? s.slot) < LeanLiquidator.LOST_SLOTS : ahead(r.victim)) hold.set'),
    ('M72 a restored transaction never counts as lost', 'if (r.atSlot === null || r.atSlot > s.slot + LIFE_SLOTS) r.atSlot = s.slot;', 'if (r.atSlot === null) continue; if (r.atSlot > s.slot + LIFE_SLOTS) r.atSlot = s.slot;'),
    ('M54 an error on the way to a node refuses a liquidation', 'if (!liq && !outage) return', 'if (!outage) return'),
    ('M55 a simulation is waited for without limit', 'static SIM_MS = 1_500;', 'static SIM_MS = 1e9;'),
    ('M56 the tick waits for a hand-over without limit', 'static HAND_MS = 500;', 'static HAND_MS = 1e9;'),
    ('M57 every discovery is waited for', 'this.known.size ? within(SCAN_WAIT_MS, x.end).catch(() => {}) : x.end', 'x.end'),
    ('M58 a failing discovery fails the tick', 'if (!this.known.size) throw r;', 'throw r;'),
    ('M59 a failing discovery is not in health', 'if (scan && t - scan.sinceMs', 'if (scan && false && t - scan.sinceMs'),
    ('M60 health names no leg while the ticks fail', 'last ok ${sinceOk}s ago: ${this.lastError}`, ...late]', 'last ok ${sinceOk}s ago: ${this.lastError}`]'),
    ('M61 health names one leg per reason', 'if (g) g.names.push(x.text);', 'if (g) void 0;'),
    ('M62 a slot once heard is never forgotten', 'if (t - this.from >= NEWEST_MS)', 'if (this.from === -Infinity)'),
    ('M63 no old-read alarm', 'if (this.lagSlots > LAG_ALARM_SLOTS)', 'if (false)'),
    ('M64 no unknown-fate alarm', 't - r.sinceMs > INFLIGHT_ALARM_MS', 'false'),
    ('M65 the failed-sends alarm ignores the rate', 'FAIL_RATE = 0.4', 'FAIL_RATE = 0'),
    ('M66 records are dropped after 5 slots', 'const KEEP_SLOTS = 512;', 'const KEEP_SLOTS = 5;'),
    ('M67 bankrupt legs do not go first', 'Number(b.d.bankrupt) - Number(a.d.bankrupt) || ', ''),
    ('M68 the bytes are sent again in every tick', 'const RESEND_MS = 2_000;', 'const RESEND_MS = 0;'),
    ('M69 a failure that is not final is looked up in every tick', 'if (x.err) x.sentMs = t;', 'void x;'),
    ('M73 takeovers pile up in one portfolio', '(plan.rawClose === best.plan.rawClose && free > best.free)', 'false'),
    ('M74 the last flat untagged portfolio is used like the others', 'flats > 1 ? 1 : 2', '1'),
    ('M75 untagged flat portfolios stay idle', 'flats > 1 ? 1 : 2', '2'),
    # council round 2 of #576
    ('M84 a leg gets its turn at once', 'waited >= LeanLiquidator.TURN_MS)', 'waited >= 0)'),
    ('M85 legs never refused take turns back to back', 'Math.abs(s.slot - this.turnAt[kind]) >= LeanLiquidator.AGAIN_SLOTS &&', '(kind === "first" || Math.abs(s.slot - this.turnAt[kind]) >= LeanLiquidator.AGAIN_SLOTS) &&'),
    ('M86 a lost transaction gives way to a leg of any size', 'static YIELD_TO = 2n;', 'static YIELD_TO = 1_000_000n;'),
    ('M87 several lost transactions of one portfolio all give way', 'x !== r && x.liqPfl !== null && x.liqPfl === r.liqPfl', 'x !== r && x.liqPfl === "never"'),
    ('M88 a transaction signed at a bogus slot never counts as lost', ' || r.atSlot > s.slot + LIFE_SLOTS', ''),
    ('M102 a read from a node behind makes a fresh transaction count as lost', 'r.atSlot > s.slot + LIFE_SLOTS)', 'r.atSlot > s.slot + LeanLiquidator.LOST_SLOTS)'),
    ('M89 bytes that are being handed over are handed over again', 't - (this.handing.get(x.sig) ?? -Infinity) >= PUSH_MS', 'true'),
    ('M90 the tick waits for a hand-over as long as for a simulation', 'static HAND_MS = 500;', 'static HAND_MS = 1_500;'),
    ('M104 more hand-overs at once than there are sockets', 'static HANDS = 12;', 'static HANDS = 1_000_000;'),
    ('M105 no hand is kept for liquidations', '(first ? LeanLiquidator.HANDS : LeanLiquidator.HANDS / 2)', 'LeanLiquidator.HANDS'),
    ('M106 refreshes are signed while sends are slow', 'if (!liq && this.free(false) <= 0) return;', ''),
    ('M107 a liquidation is signed although no hand is free', 'if (liqs.length >= this.free(true)) {', 'if (false) {'),
    ('M108 a stuck hand-over is not repeated', '>= PUSH_MS)', '>= 1e12)'),
    ('M109 a request that never ends keeps its hand', 'within(DROP_MS, this.o.conn.sendRawTransaction(x.raw, { skipPreflight: true, maxRetries: 0 }))', 'this.o.conn.sendRawTransaction(x.raw, { skipPreflight: true, maxRetries: 0 })'),
    ('M91 the newest slot is remembered for one window only', 'this.prev = this.cur; this.cur = 0;', 'this.prev = 0; this.cur = 0;'),
    ('M92 the first scan may fail without failing the tick', 'if (!this.known.size) throw r;', ''),
    ('M93 the discovery alarm outlives the outage', 'this.scanBad = null; this.activeKeys = null;', 'this.activeKeys = null;'),
    ('M94 a failed scan is repeated in every tick', ' || t - this.scanFailMs < SCAN_RETRY_MS) return;', ') return;'),
    ('M95 simulations share the sockets of everything else', 'simulateTransaction: { name: "simulate"', 'simulateTransactionX: { name: "simulate"', KA),
    ('M96 sends share the sockets of everything else', 'sendTransaction: { name: "send"', 'sendTransactionX: { name: "send"', KA),
    ('M97 scans share the sockets of everything else', 'getProgramAccounts: { name: "scan"', 'getProgramAccountsX: { name: "scan"', KA),
    ('M98 a hung simulation keeps its socket', 'sockets: 4, deadlineMs: 8_000', 'sockets: 4, deadlineMs: null', KA),
    ('M99 the start-up scan has two sockets', 'name: "scan", sockets: 6', 'name: "scan", sockets: 2', KA),
    ('M103 the keeper does not ask for sockets of their own', '?? 3), laneOf,', '?? 3),', RPC),
    ('M100 a request that waits for a socket is not ended at its deadline', 'reject(e); req.destroy(e);', 'req.destroy(e);', KA),
    ('M101 requests that fail together double the pause of the endpoint', "if (ep.downs !== downs) return;", 'void downs;', FO),
    ('M70 an outage of our RPC layer backs a refresh off', 'isTransientInfraError(e) || isTransientRpcError(e)', 'isTransientInfraError(e)'),
    ('M110 a large leg waits for its turn like any other', '(tries(e) > 0 || big || waited', '(tries(e) > 0 || waited'),
    ('M111 a leg on a market the portfolio holds also waits for a larger lost send', 'if (!shut && !hasLeg(p, e.market) && (yields', 'if (!shut && (yields'),
    ('M112 every lane has as many sockets as the main one', 'const n = lane === MAIN_LANE ? o.maxSockets ?? lane.sockets : lane.sockets;', 'const n = o.maxSockets ?? lane.sockets;', KA),
    ('M113 a burst of 5xx answers doubles the pause of the endpoint', 'if (ep.downs !== downs) continue; // as in', '// as in', FO),
    ('M114 the tick waits for a question as long as it stays open', 'Math.min(until, x.sinceMs + LeanLiquidator.LOOK_MS) - t;', 'ASK_MS;'),
    ('M115 a late answer is thrown away', "if (x.out === undefined) return null;", "if (x.out === undefined) { this.asks.delete(kind); return null; }"),
    ('M116 a status lookup shares the sockets of the reads', "getSignatureStatuses: ", "getSignatureStatusesX: ", KA),
    ('M117 the block height shares the sockets of the reads', "getEpochInfo: ", "getEpochInfoX: ", KA),
    ('M118 a tick that hangs is reported only by the next read', 'still = quiet - pollMs > AT_RISK_ALARM_MS ? quiet : this.stillMs;', 'still = this.stillMs;'),
]
if len(sys.argv) > 2: M = [m for m in M if m[0].split()[0] in sys.argv[2:]]

def run(m):
    name, a, b = m[:3]; mid = name.split()[0]; file = m[3] if len(m) > 3 else LIQ; src = SRCS[file]
    if a and src.count(a) != 1: return f'PATTERN  {name}: x{src.count(a)}'
    d = f'{OUT}/{mid}'; shutil.copytree(ROOT, d, ignore=shutil.ignore_patterns('node_modules', '.git')); os.symlink(os.path.realpath(f'{ROOT}/node_modules'), f'{d}/node_modules')
    open(f'{d}/{file}', 'w').write(src.replace(a, b) if a else src)
    try: r = subprocess.run(['node', '--import', 'tsx/esm', '--test', *TESTS], cwd=d, capture_output=True, text=True, timeout=900).stdout
    except subprocess.TimeoutExpired: return f'TIMEOUT  {name}: no verdict'
    tail = r.split('failing tests:')[-1] if 'failing tests:' in r else ''
    if not re.search(r'^ℹ pass \d+', r, re.M): return f'NO RUN   {name}'
    f = re.findall(r'^✖ (.*?) \([\d.]+ms\)', tail, re.M)
    return f"{'KILLED  ' if f else 'SURVIVED'} {name}: {len(f)} test(s){' e.g. ' + f[0][:100] if f else ''}"

os.makedirs(OUT)
control = run(('M0 control: the unchanged file', '', ''))
print(control, flush=True)
if not control.startswith('SURVIVED'): sys.exit('the control is not green: no mutant can be scored')
with ThreadPoolExecutor(5) as ex:
    res = []
    for x in ex.map(run, M): print(x, flush=True); res.append(x)
print(f"{sum(x.startswith('KILLED') for x in res)} of {len(res)} killed")
sys.exit(0 if all(x.startswith('KILLED') for x in res) else 1)
