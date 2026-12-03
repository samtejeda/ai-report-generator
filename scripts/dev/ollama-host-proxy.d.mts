import type http from "node:http";

export const DEFAULT_LISTEN_PORT: number;
export const DEFAULT_UPSTREAM: { host: string; port: number };
export function upstreamHeaders(headers: http.IncomingHttpHeaders, upstreamPort: number): http.IncomingHttpHeaders;
export function createForwarder(upstream?: { host: string; port: number }): http.Server;
export function startForwarder(port?: number, upstream?: { host: string; port: number }, onListening?: () => void): http.Server;
