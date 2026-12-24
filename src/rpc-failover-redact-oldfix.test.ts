import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { redactText } from "./rpc-failover.ts";

// #498: JSON bodies, util.inspect headers and `name: value` / `key = value` forms leaked through the old `name=value`-only rule.
const K = "SECRETKEY1234567890abcdef";

describe("redactText: quoted / colon / spaced credential forms", () => {
  const forms: Array<[string, string]> = [
    ["JSON header", `{"headers":{"x-api-key":"${K}"}}`],
    ["util.inspect header", `{ headers: { 'x-api-key': '${K}' } }`],
    ["JSON api_key", `{"api_key":"${K}"}`],
    ["inspect apiKey", `{ apiKey: '${K}' }`],
    ["token colon", `token: ${K}`],
    ["password colon", `password: ${K}`],
    ["spaced equals", `key = ${K}`],
    ["bare JSON x-api-key", `{"x-api-key":"SECRET123"}`],
  ];
  for (const [name, s] of forms) {
    it(`redacts ${name}`, () => {
      const out = redactText(s);
      assert.ok(!out.includes(K) && !out.includes("SECRET123"), `leaked: ${out}`);
    });
  }
  it("the existing forms and surrounding text are unchanged", () => {
    assert.equal(redactText("fetch failed https://api.devnet.solana.com/ twice"), "fetch failed https://api.devnet.solana.com twice");
    assert.ok(!redactText(`x api-key=${K} y`).includes(K));
    assert.equal(redactText("Bearer abc.def"), "Bearer ***");
    assert.match(redactText("slot 5 behind"), /slot 5 behind/);
  });
});
