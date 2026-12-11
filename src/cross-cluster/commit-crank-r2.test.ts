/**
 * J12 council r1 (6811fec): commit-crank.ts refusal cooldown ladder and ClockKeeper "stalled" health. No network.
 *  4. noteCommitCrankRefused: 15 s, 30 s, 60 s ... capped at commitCooldownMs; noteCommitCrankOk resets; warn line carries logs
 *  8. ClockKeeper.health(): "stalled" when no tick started for > max(10 s, 5 x tickMs), "ok" just under
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { ClockKeeper, commitPortfolioFor, noteCommitCrankOk, noteCommitCrankRefused, resetCommitCrankState, setCommitCrankConfig } from "./commit-crank.ts";
import type { CommitCrankConfig } from "./commit-crank.ts";

const pk = (): PublicKey => Keypair.generate().publicKey;
const cfgOf = (over: Partial<CommitCrankConfig> = {}): CommitCrankConfig => ({
  commitOnPush: true,
  clockKeeper: true,
  anchors: new Map(),
  tickMs: 2000,
  catchupSlots: 60n,
  commitLagAlertSlots: 25n,
  clockLagAlertSlots: 150n,
  commitCooldownMs: 300_000,
  dryRun: false,
  ...over,
});

/** Length of the cooldown just set at `t0`, found by probing commitPortfolioFor around the boundary (ms). */
function cooldownMs(m: string, t0: number, expectMs: number): void {
  assert.equal(commitPortfolioFor(m, 0, t0 + expectMs - 1), null, `still cooled at ${expectMs - 1} ms`);
  assert.ok(commitPortfolioFor(m, 0, t0 + expectMs + 1), `released just after ${expectMs} ms`);
}

describe("J12 r1: noteCommitCrankRefused cooldown ladder", () => {
  beforeEach(() => resetCommitCrankState());
  const T0 = 1_700_000_000_000;

  const withWarn = (fn: (lines: string[]) => void): void => {
    const lines: string[] = [];
    const w = console.warn;
    console.warn = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
    try {
      fn(lines);
    } finally {
      console.warn = w;
    }
  };

  it("15 s, 30 s, 60 s, 120 s, 240 s, then capped at the default 300 s", () => {
    const m = pk().toBase58();
    setCommitCrankConfig(cfgOf({ anchors: new Map([[m, pk()]]) }));
    withWarn(() => {
      // each refusal happens after the previous cooldown ended (the crank was tried again and refused again)
      let t = T0;
      for (const want of [15_000, 30_000, 60_000, 120_000, 240_000, 300_000, 300_000]) {
        noteCommitCrankRefused(m, { InstructionError: [2, { Custom: 14 }] }, t);
        cooldownMs(m, t, want);
        t += want + 10;
      }
    });
  });

  it("the cap is config commitCooldownMs (45 s here), not a constant", () => {
    const m = pk().toBase58();
    setCommitCrankConfig(cfgOf({ anchors: new Map([[m, pk()]]), commitCooldownMs: 45_000 }));
    withWarn(() => {
      let t = T0;
      for (const want of [15_000, 30_000, 45_000, 45_000]) {
        noteCommitCrankRefused(m, "x", t);
        cooldownMs(m, t, want);
        t += want + 10;
      }
    });
  });

  it("a cap below the first rung (10 s) wins over 15 s", () => {
    const m = pk().toBase58();
    setCommitCrankConfig(cfgOf({ anchors: new Map([[m, pk()]]), commitCooldownMs: 10_000 }));
    withWarn(() => {
      noteCommitCrankRefused(m, "x", T0);
      cooldownMs(m, T0, 10_000);
    });
  });

  it("noteCommitCrankOk resets the ladder to 15 s; other markets are independent", () => {
    const [m, other] = [pk().toBase58(), pk().toBase58()];
    setCommitCrankConfig(cfgOf({ anchors: new Map([[m, pk()], [other, pk()]]) }));
    withWarn(() => {
      let t = T0;
      for (const want of [15_000, 30_000, 60_000]) {
        noteCommitCrankRefused(m, "x", t);
        cooldownMs(m, t, want);
        t += want + 10;
      }
      noteCommitCrankRefused(other, "x", t);
      cooldownMs(other, t, 15_000);
      t += 15_010;
      noteCommitCrankOk(m);
      noteCommitCrankRefused(m, "x", t);
      cooldownMs(m, t, 15_000);
      t += 15_010;
      noteCommitCrankRefused(m, "x", t);
      cooldownMs(m, t, 30_000);
    });
  });

  it("the warn line carries the provided logs tail (invoke/success/consumed lines filtered, last 4), and none when absent", () => {
    const m = pk().toBase58();
    setCommitCrankConfig(cfgOf({ anchors: new Map([[m, pk()]]) }));
    withWarn((lines) => {
      noteCommitCrankRefused(m, { InstructionError: [2, { Custom: 14 }] }, T0, [
        "Program X invoke [1]",
        "Program log: first",
        "Program log: second",
        "Program log: third",
        "Program log: fourth",
        "Program log: fifth-OverCollateralised",
        "Program X consumed 1000 of 2000 compute units",
        "Program X failed: custom program error: 0xe",
      ]);
      assert.equal(lines.length, 1);
      assert.match(lines[0], /logs: /);
      assert.match(lines[0], /fifth-OverCollateralised/);
      assert.match(lines[0], /custom program error: 0xe/);
      assert.ok(!/first/.test(lines[0]), "only the last 4 non-noise lines");
      assert.ok(!/invoke \[1\]/.test(lines[0]));
      assert.match(lines[0], /15 s/);
      assert.match(lines[0], /strike 1/);
      noteCommitCrankRefused(m, "y", T0 + 20_000);
      assert.ok(!/logs: /.test(lines[1]), "no logs -> no logs suffix");
      assert.match(lines[1], /30 s/);
    });
  });
});

describe("J12 r1: ClockKeeper.health() stalled", () => {
  beforeEach(() => resetCommitCrankState());
  const mk = (tickMs: number) => {
    const clock = { t: 1_700_000_000_000 };
    const ck = new ClockKeeper(
      {
        conn: {} as never,
        keeper: Keypair.generate(),
        programId: pk(),
        markets: () => [],
        now: () => clock.t,
        sleep: async () => {},
        log: () => {},
        sink: null,
      },
      cfgOf({ tickMs }),
    );
    return { ck, clock };
  };
  const status = (ck: ClockKeeper) => (ck.health() as { status: string }).status;

  it("no tick yet = starting (never stalled)", () => {
    const { ck, clock } = mk(2000);
    clock.t += 1_000_000;
    assert.equal(status(ck), "starting");
  });

  it("tickMs 2000: ok at 10 s since the tick started, stalled just past 10 s", async () => {
    const { ck, clock } = mk(2000);
    await ck.tick();
    assert.equal(status(ck), "ok");
    clock.t += 9_999;
    assert.equal(status(ck), "ok");
    clock.t += 1;
    assert.equal(status(ck), "ok", "exactly 10 s is not yet stalled");
    clock.t += 1;
    assert.equal(status(ck), "stalled");
  });

  it("tickMs 5000: threshold is 5 x tickMs = 25 s", async () => {
    const { ck, clock } = mk(5000);
    await ck.tick();
    clock.t += 24_999;
    assert.equal(status(ck), "ok");
    clock.t += 2;
    assert.equal(status(ck), "stalled");
  });

  it("a new tick start clears the stall", async () => {
    const { ck, clock } = mk(2000);
    await ck.tick();
    clock.t += 60_000;
    assert.equal(status(ck), "stalled");
    await ck.tick();
    assert.equal(status(ck), "ok");
  });
});
