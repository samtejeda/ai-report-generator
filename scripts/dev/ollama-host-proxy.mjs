// Dev helper for a laptop that serves its own Ollama to the app through Tailscale.
//
// Why: Ollama answers 403 to any request whose Host header is not localhost-like, and
// `tailscale serve` forwards the *.ts.net name as the Host. This forwarder listens on loopback
// ONLY (127.0.0.1, never the network), rewrites Host to localhost, drops Origin, and passes
// everything (streaming included) to Ollama on 127.0.0.1:11434.
//
//   npm run model:forward
//   tailscale serve --bg --https=443 http://127.0.0.1:11435     (tailnet only, never Funnel)
//
// It prints nothing about requests and never reads or logs a body. No dependency, no process.env.
import http from "node:http";
import { pathToFileURL } from "node:url";

export const DEFAULT_LISTEN_PORT = 11435;
export const DEFAULT_UPSTREAM = { host: "127.0.0.1", port: 11434 };

/** The headers sent to Ollama: the caller's, with Host made localhost-like and Origin removed. */
export function upstreamHeaders(headers, upstreamPort) {
  const out = { ...headers, host: `localhost:${upstreamPort}` };
  delete out.origin;
  return out;
}

/** Returns a not-yet-listening http server that forwards to `upstream`. */
export function createForwarder(upstream = DEFAULT_UPSTREAM) {
  return http.createServer((req, res) => {
    const proxied = http.request(
      { ...upstream, method: req.method, path: req.url, headers: upstreamHeaders(req.headers, upstream.port) },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    proxied.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end("upstream unavailable");
    });
    res.on("close", () => proxied.destroy());
    req.pipe(proxied);
  });
}

/** Creates the forwarder and listens on loopback only (127.0.0.1), never on the network. */
export function startForwarder(port = DEFAULT_LISTEN_PORT, upstream = DEFAULT_UPSTREAM, onListening = () => {}) {
  const server = createForwarder(upstream);
  server.listen(port, "127.0.0.1", onListening);
  return server;
}

function main() {
  const server = startForwarder(DEFAULT_LISTEN_PORT, DEFAULT_UPSTREAM, () => {
    console.log(`forwarding 127.0.0.1:${DEFAULT_LISTEN_PORT} -> Ollama ${DEFAULT_UPSTREAM.host}:${DEFAULT_UPSTREAM.port} (Host rewritten to localhost). Leave this window open.`);
  });
  server.on("error", (err) => {
    console.error(err && err.code === "EADDRINUSE" ? `port ${DEFAULT_LISTEN_PORT} is already in use (is the forwarder already running?)` : "the forwarder could not start");
    process.exit(1);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
