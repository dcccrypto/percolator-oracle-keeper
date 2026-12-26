/** node bench/.out/row.mjs SIZE RATE [slow]: one row of the table, with what each second was used for */
import { run, start } from "./run.js"; import { seats } from "./crowds.js";
const [size, rate, slow] = process.argv.slice(2); let k: any; const lines: string[] = [];
const r = await run(seats(size as any, Number(rate), { slow: !!slow }), { trace: (l) => lines.push(l), start: (st, o) => { const x = start(st, o); k = x.keeper; return x; } });
console.log(lines.map((l) => l.replace(/ \| .*/, "")).join("\n")); console.log(JSON.stringify({ loss: r.loss, plan: r.plan, wait: r.longest, requests: r.requests, seconds: r.seconds, refused: r.refused429, facts: k.facts() }));
