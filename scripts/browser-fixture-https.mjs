import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import httpProxy from "next/dist/compiled/http-proxy/index.js";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const [keyPath, certPath] = process.argv.slice(2);
const tls = { key: readFileSync(keyPath), cert: readFileSync(certPath) };

for (const [port, upstreamPort] of [[3443, 3001], [54443, 54321]]) {
  const proxy = httpProxy.createProxyServer({
    target: `http://127.0.0.1:${upstreamPort}`,
    xfwd: true,
  });
  proxy.on("error", (_error, _request, response) => {
    if (typeof response.writeHead === "function") {
      response.writeHead(502).end();
    } else {
      response.destroy();
    }
  });
  const server = createServer(tls, (request, response) => proxy.web(request, response));
  server.on("upgrade", (request, socket, head) => proxy.ws(request, socket, head));
  server.listen(port, "127.0.0.1");
}
