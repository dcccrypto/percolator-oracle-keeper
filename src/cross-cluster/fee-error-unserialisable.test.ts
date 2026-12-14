import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { describeProgramError, errorText, programErrorCode } from "./fee-error.ts";

// errorText runs inside catch blocks (describeProgramError in lp-fee-cranker / stake-fee-pusher): it must not throw itself.
describe("errorText", () => {
  it("never throws on a thrown value JSON cannot serialise (circular, BigInt): the error path must not itself throw", () => {
    const circ: Record<string, unknown> = { message: "rpc down" };
    circ.self = circ;
    assert.doesNotThrow(() => errorText(circ));
    assert.doesNotThrow(() => errorText({ slot: 1n }));
    assert.equal(typeof errorText(circ), "string");
    assert.match(errorText(circ), /rpc down/);
    assert.equal(programErrorCode({ InstructionError: [1, { Custom: 27 }], slot: 1n }), 27);
    assert.equal(describeProgramError("w", { InstructionError: [1, { Custom: 27 }], slot: 1n }).startsWith("w OracleStale(27)"), true);
  });
  it("a value whose toJSON and toString both throw yields a placeholder, not a throw", () => {
    const evil = { toJSON() { throw new Error("j"); }, toString() { throw new Error("s"); } };
    assert.equal(errorText(evil), "[unprintable error]");
  });
  it("describeProgramError survives an unserialisable error object", () => {
    const circ: Record<string, unknown> = {};
    circ.self = circ;
    assert.doesNotThrow(() => describeProgramError("job", circ));
    assert.match(describeProgramError("job", { slot: 1n }), /^job: .*"slot":"1"/);
  });
});
