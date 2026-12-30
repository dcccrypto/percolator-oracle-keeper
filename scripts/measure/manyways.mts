import { pathToFileURL } from "node:url";
const [,, root, a, b] = process.argv; const { drawnWays } = await import(pathToFileURL(`${root}/src/lean/price/corpus/ways.ts`).href); let n = 0, red = 0;
for (let s = Number(a); s <= Number(b); s++) { n++; const x = drawnWays(s); if (x.bad.length) { red++; if (red < 9) console.log(s, x.what, "->", x.bad.join(", ")); } } console.log(`${red} red of ${n} (${a} to ${b})`);
