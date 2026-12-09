/**
 * J12: commit-lag / engine-clock-lag / liquidation-target-stale are ops-channel alerts (the [ALERT] log line + /health).
 * With a webhook AND Telegram configured they must NOT be posted, unless KEEPER_J12_ALERTS_EXTERNAL=on; every other kind
 * still posts (negative control), and the log line is always written.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { AlertSink, DEFAULT_THRESHOLDS, OPS_ONLY_ALERT_KINDS } from "./alerting.ts";
import type { Alert } from "./alerting.ts";

function sinkWith() {
  const posts: { url: string; body: string }[] = [];
  const logs: string[] = [];
  const sink = new AlertSink({
    thresholds: DEFAULT_THRESHOLDS,
    webhookUrl: "https://hooks.example.com/x",
    telegram: { botToken: "123456789:AAH-secret_TOKEN_value", chatId: "-100123" },
    post: async (url, body) => void posts.push({ url, body }),
    now: () => 1_000_000,
    log: (l) => logs.push(l),
    logError: (l) => logs.push(l),
  });
  return { sink, posts, logs };
}
const mk = (kind: Alert["kind"]): Alert => ({ kind, severity: "critical", subject: "J12A", message: `${kind} test` });
const J12_KINDS: Alert["kind"][] = ["commit-lag", "engine-clock-lag", "liquidation-target-stale", "clock-keeper-stalled"];

afterEach(() => {
  delete process.env.KEEPER_J12_ALERTS_EXTERNAL;
});

describe("J12 ops-only alerts", () => {
  it("the ops-only set is exactly the four J12 kinds (round 3 adds clock-keeper-stalled)", () => {
    assert.deepEqual([...OPS_ONLY_ALERT_KINDS].sort(), [...J12_KINDS].sort());
  });

  for (const kind of J12_KINDS) {
    it(`${kind}: logged, NOT posted to webhook or Telegram by default`, async () => {
      const { sink, posts, logs } = sinkWith();
      await sink.reconcile("j12", [mk(kind)]);
      await sink.flush();
      assert.equal(posts.length, 0, "no outside message");
      assert.ok(logs.some((l) => l.startsWith("[ALERT]") && l.includes(kind)), "the ops-channel log line is written");
    });

    it(`${kind}: posted (webhook + Telegram) once KEEPER_J12_ALERTS_EXTERNAL=on`, async () => {
      process.env.KEEPER_J12_ALERTS_EXTERNAL = "on";
      const { sink, posts } = sinkWith();
      await sink.reconcile("j12", [mk(kind)]);
      await sink.flush();
      assert.equal(posts.length, 2, "webhook + Telegram");
    });
  }

  it("negative control: an ordinary critical alert (market-no-push) still posts to both", async () => {
    const { sink, posts } = sinkWith();
    await sink.reconcile("push", [mk("market-no-push")]);
    await sink.flush();
    assert.equal(posts.length, 2);
  });

  it("the RESOLVED line of an ops-only alert is not posted either", async () => {
    const { sink, posts } = sinkWith();
    await sink.reconcile("j12", [mk("commit-lag")]);
    await sink.reconcile("j12", []);
    await sink.flush();
    assert.equal(posts.length, 0);
  });
});
