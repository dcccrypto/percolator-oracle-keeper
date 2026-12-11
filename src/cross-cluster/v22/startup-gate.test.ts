/**
 * RC14 2 (engine percolator#431 S1(a), council rc-port74d-r3 note 2): a sending v2.2 keeper refuses to start unless
 * KEEPER_V22_LIQUIDATE_MATCH_VAULT_LP is on. Dry runs and a keeper with the v2.2 layer off are exempt.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { assertV22StartupGates, v22FlagsFromEnv, V22StartupGateError } from "./flags.ts";

test("KEEPER_V22=on without the vault-LP match refuses to start", () => {
  const f = v22FlagsFromEnv({ KEEPER_V22: "on", KEEPER_V22_SWEEP: "on", KEEPER_V22_LIQUIDATE: "on" });
  assert.throws(() => assertV22StartupGates(f, false), V22StartupGateError);
  const off = v22FlagsFromEnv({ KEEPER_V22: "on", KEEPER_V22_LIQUIDATE_MATCH_VAULT_LP: "off" });
  assert.throws(() => assertV22StartupGates(off, false), V22StartupGateError);
});

test("KEEPER_V22=on with the vault-LP match starts", () => {
  const f = v22FlagsFromEnv({
    KEEPER_V22: "on",
    KEEPER_V22_SWEEP: "on",
    KEEPER_V22_LIQUIDATE: "on",
    KEEPER_V22_LIQUIDATE_MATCH_VAULT_LP: "on",
  });
  assert.doesNotThrow(() => assertV22StartupGates(f, false));
});

test("the v2.2 layer off, or a dry run, is exempt", () => {
  assert.doesNotThrow(() => assertV22StartupGates(v22FlagsFromEnv({}), false));
  assert.doesNotThrow(() => assertV22StartupGates(v22FlagsFromEnv({ KEEPER_V22: "off" }), false));
  const dry = v22FlagsFromEnv({ KEEPER_V22: "on", KEEPER_V22_DRY_RUN: "on" });
  assert.doesNotThrow(() => assertV22StartupGates(dry, false));
  const on = v22FlagsFromEnv({ KEEPER_V22: "on" });
  assert.doesNotThrow(() => assertV22StartupGates(on, true));
});
