/** The whole way of a close while the three price servers for orders are away, on the page: open a position, stop the servers, press "Close with your wallet", follow it on the chain and on the page. */
import { expect, test, type Browser, type Page } from "@playwright/test";
import { Keypair } from "@solana/web3.js";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { installWallet, Signer } from "./wallet";
import { held, openClose, order, ticket } from "./trade";

const OUT = process.env.LEAN_E2E_OUT!, STACK = process.env.STACK!, MARKET = process.env.MARKET!, WORK = process.env.WORK!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const scene = async (p: string): Promise<any> => { const r = await fetch(`http://127.0.0.1:9190${p}`), j: any = await r.json(); if (j?.error) throw new Error(j.error); return j; };
const stack = (...a: string[]) => execFileSync("bash", [STACK, ...a], { encoding: "utf8" }).trim();
const listening = (port: number) => new Promise<boolean>((ok) => { const s = net.connect(port, "127.0.0.1", () => { s.destroy(); ok(true); }); s.on("error", () => ok(false)); });
const poster = () => { try { const h = JSON.parse(fs.readFileSync(`${WORK}/run/health-wishes.json`, "utf8")).health; return { mode: h.mode, told: h.told, filled: h.filled, ranOut: h.ranOut, waiting: h.waiting, wsOk: h.wsOk }; } catch { return null; } };
const SERVERS = ["server-0", "server-1", "server-2"], PORTS = [24851, 24852, 24853];
const results: any[] = [];
const save = () => fs.writeFileSync(path.join(OUT, "rows.json"), JSON.stringify(results, null, 1));

/** every change of the words about the position, as the page draws them (figures aside) */
const listen = (page: Page) => page.addInitScript(`(() => {
  const ids = ["seat-ticket", "close-here", "order-toast", "seat-status", "seat-away", "seat-asked", "seat-ask-over", "lean-position-row"], last = {}; window.__said = [];
  setInterval(() => { for (const id of ids) {
    const text = [...document.querySelectorAll('[data-testid="' + id + '"]')].filter((e) => e.getClientRects().length || id === "seat-status").map((e) => (e.innerText || e.textContent || "").replace(/\\s+/g, " ").trim()).join(" | ");
    const k = text.replace(/[0-9.,]+/g, "#"); if (last[id] !== k) { last[id] = k; window.__said.push({ at: Date.now(), id, text }); }
  } const live = ((document.body && document.body.innerText) || "").match(/Live price stopped[^\\n]*/g), t = live ? [...new Set(live)].join(" | ") : "", lk = t.replace(/[0-9]+/g, "#"); if (last.live !== lk) { last.live = lk; window.__said.push({ at: Date.now(), id: "live-price", text: t }); }
  }, 100);
})()`);

/** once the page says the close is asked: is the wallet button there and live, and if so what does a press of it do */
const AGAIN = `(() => {
  const said = [...document.querySelectorAll('[data-testid="seat-status"], [data-testid="order-toast"], [data-testid="seat-asked"]')].map((e) => e.textContent || "").join(" ");
  if (!said.includes("Your close is asked") && !said.includes("Asked. It fills")) return null;
  const b = [...document.querySelectorAll('[data-testid="seat-ask-close"]')].find((e) => e.getClientRects().length);
  const askedShown = !!document.querySelector('[data-testid="seat-asked"]');
  if (!b) return { drawn: false, askedShown };
  const live = !b.disabled && b.getAttribute("aria-disabled") !== "true";
  if (live) b.click();
  return { drawn: true, live, askedShown, label: (b.textContent || "").trim() };
})()`;

async function connect(p: Page) {
  const b = p.getByRole("button", { name: /^connect/i }).first();
  await expect(b).toBeVisible({ timeout: 60_000 }); await b.click(); await p.getByText("Journey Wallet").first().click({ timeout: 30_000 }); await expect(p.getByRole("button", { name: /^connect/i })).toHaveCount(0, { timeout: 30_000 });
}

interface Plan { name: string; /** seconds the position is left standing before the servers go */ stands: number; robot?: boolean; /** press the page's ordinary close button at once, before the page has seen that the servers are gone */ atOnce?: boolean }

async function row(browser: Browser, base: string, plan: Plan) {
  const r: any = { name: plan.name, ok: false }; results.push(r);
  const ctx = await browser.newContext({ baseURL: base, viewport: { width: 1440, height: 900 }, ignoreHTTPSErrors: true, bypassCSP: true }), kp = Keypair.generate(), signer = new Signer(kp), w = kp.publicKey.toBase58(), noise: string[] = [];
  await ctx.route((u) => !["127.0.0.1", "localhost", "devnet.percolator.trade"].includes(u.hostname), (x) => x.abort());
  await installWallet(ctx, signer);
  const page = await ctx.newPage(); page.setDefaultTimeout(45_000); await listen(page);
  page.on("console", (m) => { if (m.type() === "error") noise.push(m.text().slice(0, 200)); });
  page.on("requestfailed", (x) => noise.push(`failed ${new URL(x.url()).host}${new URL(x.url()).pathname.slice(0, 60)}`));
  page.on("response", (x) => { if (x.status() >= 400) noise.push(`${x.status()} ${new URL(x.url()).pathname.slice(0, 80)}`); });
  const tag = plan.name.replace(/\W+/g, "-"), shot = (n: string) => page.screenshot({ path: path.join(OUT, `${tag}-${n}.png`) }).catch(() => {});
  let tKill = 0;
  try {
    for (const p of PORTS) expect(await listening(p), `server on ${p}`).toBe(true);
    await scene(`/fund?wallet=${w}`);
    await page.goto(`/trade/${MARKET}`); await expect(page.getByTestId("lean-market-header").first()).toBeVisible({ timeout: 120_000 }); await connect(page); await ticket(page);
    let tOpen = 0, watching = true; const watch = (async () => { while (watching && !tOpen) { const x = await scene(`/pos?wallet=${w}`).catch(() => null); if (x?.open) { tOpen = Date.now(); r.openSlot = x.slot; } else await sleep(250); } })();
    await sleep(3_000); r.openWords = await order(page, "long", "80"); await watch; watching = false; expect(tOpen, "the position is on the chain").toBeGreaterThan(0);
    await expect(held(page)).toBeVisible({ timeout: 45_000 }); await shot("1-open");
    while (Date.now() - tOpen < plan.stands * 1_000) await sleep(500);
    r.posterBefore = poster();
    const kills = [...SERVERS, ...(plan.robot ? ["robot-0"] : [])]; stack("kill", ...kills); tKill = Date.now(); r.killed = kills;
    r.ageAtKill = (tKill - tOpen) / 1000;
    await sleep(300); for (const p of PORTS) expect(await listening(p), `port ${p} still answers`).toBe(false);
    const box = page.getByTestId("close-here"), wallet = box.getByTestId("seat-ask-close");
    let tPress = 0;
    if (plan.atOnce) {
      await openClose(page); const plain = box.getByTestId("seat-close"); await expect(plain).toBeVisible({ timeout: 10_000 });
      tPress = Date.now(); await plain.click(); r.firstButton = "the ordinary Close button, before the page had noticed";
      await expect(wallet).toBeVisible({ timeout: 90_000 });
      r.walletButtonAfter = (Date.now() - tPress) / 1000;
    } else { await openClose(page); await expect(wallet).toBeVisible({ timeout: 90_000 }); }
    r.pageSawItAfter = (Date.now() - tKill) / 1000; await shot("2-servers-away");
    r.wordsBeforePress = (await box.innerText()).replace(/\s+/g, " ").trim();
    const before = await scene(`/pos?wallet=${w}`); expect(before.open).toBe(true); r.markAgeAtPress = before.markAge;
    const approvals = signer.approvals; const tWallet = Date.now(); if (!tPress) tPress = tWallet;
    await wallet.click(); r.ageAtPress = (tWallet - tOpen) / 1000; r.pressSlot = before.slot; await sleep(400); await shot("3-pressed");
    let tFlat = 0, again = 0;
    for (const end = Date.now() + 120_000; Date.now() < end && !tFlat;) {
      if (!r.again) {
        const g: any = await page.evaluate(AGAIN).catch(() => null);
        if (g) {
          r.again = { ...g, at: (Date.now() - tWallet) / 1000 };
          if (g.live) { await sleep(1_500); await shot("3b-again"); r.again.status = await page.getByTestId("seat-status").allTextContents(); r.again.toast = await page.getByTestId("order-toast").allInnerTexts(); r.again.approvalsSinceFirst = signer.approvals - approvals; }
        }
      }
      const x = await scene(`/pos?wallet=${w}`).catch(() => null);
      if (x && !x.open) { tFlat = Date.now(); r.flatSlot = x.slot; break; }
      const retry = page.getByTestId("seat-ask-again").first();
      if (again < 2 && (await retry.isVisible().catch(() => false))) { await shot("4-ran-out"); (r.ranOutAfter ??= []).push((Date.now() - tWallet) / 1000); await retry.click().catch(() => {}); again++; }
      await sleep(100);
    }
    r.pressedAgain = again; r.approvals = signer.approvals - approvals;
    r.secondsPressToFlat = tFlat ? (tFlat - tPress) / 1000 : null; r.secondsWalletPressToFlat = tFlat ? (tFlat - tWallet) / 1000 : null;
    r.pageFlatAfter = await expect(held(page)).toHaveCount(0, { timeout: 60_000 }).then(() => (Date.now() - tPress) / 1000, () => null);
    await sleep(1_000); await shot("5-after"); await sleep(12_000); await shot("6-later");
    r.wishes = await scene(`/wishes?wallet=${w}&since=${before.slot}`);
    const after = await scene(`/pos?wallet=${w}`); r.after = after; r.posterAfter = poster();
    // the money: the page's own "Send to wallet", the servers still stopped
    for (const p of PORTS) expect(await listening(p), `port ${p} still answers`).toBe(false);
    const send = page.getByTestId("seat-withdraw").first(); await expect(send).toBeVisible({ timeout: 45_000 });
    const had = (await scene(`/bal?wallet=${w}`)).usdc, approvalsBefore = signer.approvals, sendWords = (await send.locator("xpath=..").innerText()).replace(/\s+/g, " ").trim(), tSend = Date.now();
    await send.click(); let now = had;
    while (Date.now() - tSend < 60_000 && now <= had) { await sleep(250); now = (await scene(`/bal?wallet=${w}`)).usdc; }
    r.send = { words: sendWords, usdcBefore: had, usdcAfter: now, seconds: now > had ? (Date.now() - tSend) / 1000 : null, approvals: signer.approvals - approvalsBefore };
    await sleep(3_000); await shot("7-sent"); r.send.toast = await page.getByTestId("order-toast").allInnerTexts(); r.send.stillWaiting = await page.getByTestId("seat-withdraw").count();
    r.wishes = await scene(`/wishes?wallet=${w}&since=${before.slot}`);
    r.ok = !!tFlat && !after.open && now > had;
  } catch (e) { r.error = String((e as Error).message).split("\n").slice(0, 12).join(" ").slice(0, 900); await shot("FAIL"); r.after = await scene(`/pos?wallet=${w}`).catch(() => null); }
  finally {
    const said: { at: number; id: string; text: string }[] = await page.evaluate("window.__said").catch(() => []) as never;
    r.killedAt = tKill; r.words = said.filter((x) => tKill && x.at >= tKill - 1_000 && x.text).map((x) => ({ s: Number(((x.at - tKill) / 1000).toFixed(1)), id: x.id, text: x.text.slice(0, 700) }));
    r.approvalLog = signer.log; r.noise = noise.slice(-40); save();
    console.log(`ROW ${JSON.stringify({ ...r, words: undefined, noise: undefined, approvalLog: undefined })}`);
    for (const x of r.words ?? []) console.log(`  +${x.s}s [${x.id}] ${x.text.slice(0, 420)}`);
    for (const x of noise.slice(-6)) console.log(`  console: ${x}`);
    for (const x of [...new Set(noise.filter((n) => n.startsWith("failed ") || /^[45]/.test(n)))].slice(0, 12)) console.log(`  console: ${x}`);
    await ctx.close();
    stack("start", ...SERVERS.filter((_, i) => tKill && i >= 0), ...(plan.robot && tKill ? ["robot-0"] : []));
    for (let i = 0; i < 60 && !(await Promise.all(PORTS.map(listening))).every(Boolean); i++) await sleep(1_000);
    await sleep(15_000);
  }
}

test("close while the order servers are away", async ({ browser, baseURL }) => {
  test.setTimeout(30 * 60_000); fs.mkdirSync(OUT, { recursive: true });
  const rows: Plan[] = [
    { name: "1 position older than a minute", stands: 90 },
    { name: "2 position opened under 40 s before", stands: 0 },
    { name: "3 servers and one price robot away", stands: 90, robot: true },
    { name: "4 ordinary button pressed at once", stands: 0, atOnce: true },
  ];
  const only = process.env.ROWS?.split(",");
  for (const p of rows.filter((x) => !only || only.includes(x.name[0]!))) { await row(browser, baseURL!, p); if (!results.at(-1)?.killedAt) break; /* it did not get as far as the stop of the servers: the scene, not the row */ }
  expect(results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.error ?? "not flat"}`)).toEqual([]);
});
