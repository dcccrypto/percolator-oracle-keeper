import assert from "node:assert/strict";
import { test } from "node:test";
import { safeLoad } from "./launch.js";

test("what a keeper can close in time: the measured points, straight lines between them, nothing more above the last", () => { assert.deepEqual([10, 60, 90, 120, 240, 600, 1_500, 6_000].map(safeLoad), [5, 30, 37, 45, 60, 150, 300, 300]); });
