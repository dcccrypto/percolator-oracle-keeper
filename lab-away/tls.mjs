/** tls.mjs : https://…:3443 in front of the page on :3000, with the Host left as it is. A production build refuses its chain proxy to a `localhost` origin, and without https a browser gives a page no key store. */
import fs from "node:fs"; import http from "node:http"; import https from "node:https";
https.createServer({ key: fs.readFileSync(`${process.env.WORK}/tls.key`), cert: fs.readFileSync(`${process.env.WORK}/tls.crt`) }, (q, s) => {
  const r = http.request({ host: "127.0.0.1", port: 3000, method: q.method, path: q.url, headers: q.headers }, (a) => { s.writeHead(a.statusCode, a.headers); a.pipe(s); });
  r.on("error", () => { if (!s.headersSent) s.writeHead(502); s.end(); }); q.pipe(r);
}).listen(3443, "127.0.0.1", () => console.log("tls up"));
