import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_LISTEN_PORT, DEFAULT_UPSTREAM, createForwarder, startForwarder, upstreamHeaders } from "./ollama-host-proxy.mjs";

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(null)))));
});

function listen(server: http.Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function get(port: number, headers: Record<string, string>, path = "/v1/models"): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("ollama host forwarder", () => {
  it("uses the documented ports", () => {
    expect(DEFAULT_LISTEN_PORT).toBe(11435);
    expect(DEFAULT_UPSTREAM).toEqual({ host: "127.0.0.1", port: 11434 });
  });

  it("rewrites Host to localhost and drops Origin, keeping the other headers", () => {
    const out = upstreamHeaders({ host: "machine.tailnet.ts.net", origin: "https://x.example", "content-type": "application/json" }, 11434);
    expect(out.host).toBe("localhost:11434");
    expect(out.origin).toBeUndefined();
    expect(out["content-type"]).toBe("application/json");
  });

  it("passes a request through with the rewritten Host and the upstream's answer", async () => {
    let seen: http.IncomingHttpHeaders = {};
    const upstream = http.createServer((req, res) => {
      seen = req.headers;
      res.writeHead(req.headers.host?.startsWith("localhost") ? 200 : 403, { "content-type": "text/plain" });
      res.end("ok");
    });
    const upPort = await listen(upstream);
    const fwdPort = await listen(createForwarder({ host: "127.0.0.1", port: upPort }));
    const res = await get(fwdPort, { host: "machine.tailnet.ts.net", origin: "https://x.example" });
    expect(res).toEqual({ status: 200, body: "ok" });
    expect(seen.host).toBe(`localhost:${upPort}`);
    expect(seen.origin).toBeUndefined();
  });

  it("answers 502 with a fixed text, and nothing else, when Ollama is not running", async () => {
    const dead = http.createServer();
    const deadPort = await listen(dead);
    await new Promise((r) => dead.close(() => r(null)));
    const fwdPort = await listen(createForwarder({ host: "127.0.0.1", port: deadPort }));
    expect(await get(fwdPort, { host: "x.ts.net" })).toEqual({ status: 502, body: "upstream unavailable" });
  });

  it("listens on loopback only", async () => {
    const server = startForwarder(0);
    servers.push(server);
    await new Promise<void>((r) => server.on("listening", () => r()));
    expect((server.address() as AddressInfo).address).toBe("127.0.0.1");
  });
});
