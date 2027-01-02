/** The helper that is started is the one that pays a market that has ended in the form that it takes (payend.ts; the payouts themselves: e2e/payend.test.ts) */
import assert from "node:assert/strict";
import test from "node:test";
import { workerOf } from "./main.js";
import { HelperAtEnd } from "./payend.js";
import { Saver } from "./saver.js";

test("each process starts its worker", () => { assert.equal(workerOf("helper"), HelperAtEnd); assert.equal(workerOf("saver"), Saver); });
