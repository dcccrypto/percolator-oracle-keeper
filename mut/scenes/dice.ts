/** One random world with other throws of the dice. dice.ts <seed> <none|SHIFT|EVERY> <n>: one more throw at the n-th request, or at each n-th */
import { spawnSync } from "node:child_process"; const [seed, how, n] = process.argv.slice(2);
const r = spawnSync(process.execPath, ["--import", "tsx/esm", "src/lean/saver/e2e/machine.ts"], { env: { ...process.env, SEEDS: `${seed}-${seed}`, ...(how === "none" ? {} : { [how]: n }) }, encoding: "utf8" });
const l = r.stdout.split("\n").find((x) => x.trim().startsWith(seed)) ?? r.stderr.slice(-200); console.log(l.replace(/ \| .*?(?= OUTSIDER| <- |$)/, " ").slice(0, 400));
