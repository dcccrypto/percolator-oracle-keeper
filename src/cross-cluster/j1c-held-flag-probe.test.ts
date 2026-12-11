// Council j1-838-545-r3 MED 2 (rollout safety): with KEEPER_V22_PUSH_HELD_FLAG on against a wrapper without prog#838 D8,
// the 36 B HELD push is refused. The keeper probes by SIMULATION only; refused -> HELD stays off, /health shows it,
// critical alert. Supported -> HELD on.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey, type VersionedTransaction } from "@solana/web3.js";
import {
  classifyHeldProbe, freshHeldProbeState, heldFlagEffective, heldProbeAlerts, heldProbeDue, heldProbeHealth,
  parseHeldProbeMs, probeHeldFlagOnce, runHeldProbe,
} from "./held-flag-probe.ts";

const here = dirname(fileURLToPath(import.meta.url));
const market = new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", "gh172-market-v22-frvp.b64"), "utf8").trim(), "base64"));
const MKT = Keypair.generate().publicKey.toBase58();
const keeper = Keypair.generate();
const IXERR = { InstructionError: [0, "InvalidInstructionData"] };

/** A fake devnet: `wrapper` decides the sim result from the tag-63 data length. Records every call; has no send method. */
function fakeConn(wrapper: "old" | "d8" | "down") {
  const calls: string[] = [];
  const lens: number[] = [];
  const conn = {
    getSlot: async () => { calls.push("getSlot"); return 600_000_000; },
    getAccountInfo: async (_pk: PublicKey) => {
      calls.push("getAccountInfo");
      return { data: Buffer.from(market), owner: PublicKey.default, lamports: 1, executable: false, rentEpoch: 0 };
    },
    simulateTransaction: async (tx: VersionedTransaction, opts: { sigVerify?: boolean; replaceRecentBlockhash?: boolean }) => {
      calls.push("simulateTransaction");
      assert.equal(opts.sigVerify, false);
      assert.equal(opts.replaceRecentBlockhash, true);
      const ix = tx.message.compiledInstructions.at(-1)!;
      assert.equal(ix.data[0], 63);
      lens.push(ix.data.length);
      const err = wrapper === "down" ? { InstructionError: [0, { Custom: 27 }] } : wrapper === "old" && ix.data.length === 36 ? IXERR : null;
      return { context: { slot: 1 }, value: { err, logs: [] } };
    },
  };
  return { conn: conn as never, calls, lens };
}

describe("J1 r3: HELD wrapper probe", () => {
  it("classify: held ok -> supported; held InvalidInstructionData with unheld ok -> refused; both fail -> unknown", () => {
    assert.equal(classifyHeldProbe(null, null), "supported");
    assert.equal(classifyHeldProbe(IXERR, null), "refused");
    assert.equal(classifyHeldProbe(IXERR, IXERR), "unknown");
    assert.equal(classifyHeldProbe({ InstructionError: [0, { Custom: 27 }] }, { InstructionError: [0, { Custom: 27 }] }), "unknown");
  });

  it("old wrapper (74fdf1a4-like): 36 B refused -> refused; simulate only, 35 B twin; never sends", async () => {
    const f = fakeConn("old");
    const r = await probeHeldFlagOnce(f.conn, keeper, MKT, 0);
    assert.equal(r.status, "refused", r.detail);
    assert.deepEqual(f.lens, [36, 35]);
    assert.ok(f.calls.every((c) => c === "getSlot" || c === "getAccountInfo" || c === "simulateTransaction"), f.calls.join(","));
  });

  it("D8 wrapper: supported", async () => {
    const f = fakeConn("d8");
    assert.equal((await probeHeldFlagOnce(f.conn, keeper, MKT, 0)).status, "supported");
  });

  it("refused: HELD stays off, /health shows it, critical alert; supported: HELD on, no alert", async () => {
    const s = freshHeldProbeState();
    assert.equal(heldFlagEffective(true, s), false, "pending = off");
    await runHeldProbe(fakeConn("old").conn, keeper, [{ marketAddress: MKT, assetIndex: 0 }], s, 1_000);
    assert.equal(s.status, "refused");
    assert.equal(heldFlagEffective(true, s), false);
    const h = heldProbeHealth(true, s, 61_000)!;
    assert.equal(h.probe, "refused");
    assert.equal(h.heldActive, "no");
    assert.equal(h.lastProbeAgo, "60s");
    const a = heldProbeAlerts(true, s);
    assert.equal(a.length, 1);
    assert.equal(a[0].kind, "held-flag-unsupported");
    assert.equal(a[0].severity, "critical");
    // the wrapper is upgraded: the next periodic probe turns HELD on and clears the alert
    assert.equal(heldProbeDue(true, s, 1_000 + 599_999, 600_000), false);
    assert.equal(heldProbeDue(true, s, 1_000 + 600_000, 600_000), true);
    await runHeldProbe(fakeConn("d8").conn, keeper, [{ marketAddress: MKT, assetIndex: 0 }], s, 601_000);
    assert.equal(s.status, "supported");
    assert.equal(heldFlagEffective(true, s), true);
    assert.deepEqual(heldProbeAlerts(true, s), []);
    assert.equal(heldProbeHealth(true, s, 601_000)!.heldActive, "yes");
  });

  it("unknown (both sims fail): HELD off, warn; flag off: no probe, no field, no alert", async () => {
    const s = await runHeldProbe(fakeConn("down").conn, keeper, [{ marketAddress: MKT, assetIndex: 0 }], freshHeldProbeState(), 1);
    assert.equal(s.status, "unknown");
    assert.equal(heldFlagEffective(true, s), false);
    assert.equal(heldProbeAlerts(true, s)[0].severity, "warn");
    assert.equal(heldProbeDue(false, freshHeldProbeState(), 0, 600_000), false);
    assert.equal(heldProbeHealth(false, s, 0), null);
    assert.deepEqual(heldProbeAlerts(false, s), []);
  });

  it("KEEPER_V22_HELD_PROBE_MS parse", () => {
    assert.equal(parseHeldProbeMs(undefined), 600_000);
    assert.equal(parseHeldProbeMs("60000"), 60_000);
    assert.throws(() => parseHeldProbeMs("5"));
    assert.throws(() => parseHeldProbeMs("x"));
  });
});
