import http from "node:http";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { handleRequest } from "./openai-proxy.js";

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";

function toWebRequest(req) {
  const origin = `http://${req.headers.host || "127.0.0.1"}`;
  const url = new URL(req.url || "/", origin);
  const init = {
    method: req.method,
    headers: req.headers,
  };

  if (req.method !== "GET" && req.method !== "HEAD") {
    init.body = Readable.toWeb(req);
    init.duplex = "half";
  }

  return new Request(url, init);
}

async function writeWebResponse(webResponse, res) {
  res.statusCode = webResponse.status;

  for (const [name, value] of webResponse.headers) {
    res.setHeader(name, value);
  }

  if (!webResponse.body) {
    res.end();
    return;
  }

  Readable.fromWeb(webResponse.body).pipe(res);
}

export async function requestListener(req, res) {
  const webRequest = toWebRequest(req);
  const webResponse = await handleRequest(webRequest);
  await writeWebResponse(webResponse, res);
}

export function createServer() {
  return http.createServer(requestListener);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const server = createServer();
  server.listen(PORT, HOST, () => {
    console.log(`jimmy-openai-proxy listening on http://${HOST}:${PORT}`);
  });
}
