import { pathToFileURL } from "node:url";
const [,, root, a, b, two] = process.argv; const { drawn } = await import(pathToFileURL(`${root}/src/lean/price/corpus/stops.ts`).href); let n = 0, red = 0; const t = Date.now();
for (let s = Number(a); s <= Number(b); s++) { n++; const x = await drawn(s, !!two); if (x.bad.length) { red++; if (red < 6) console.log(s, x.what, "->", x.bad.slice(0, 3).join(", ")); } } console.log(`${red} red of ${n} (${a} to ${b}${two ? ", two wrong" : ""})`);
