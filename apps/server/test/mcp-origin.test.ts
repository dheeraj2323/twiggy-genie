import { request } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readConfig } from "../src/config.ts";
import { buildApp } from "../src/http.ts";
import { registerMcp } from "../src/mcp.ts";
import { setup } from "./helpers.ts";

const { s, pool } = setup();
const web = "http://localhost:3001", trusted = "https://console.example", second = "https://client.example:8443";
const foreign = "https://untrusted.invalid";
let token: string, address: string, app: FastifyInstance, restricted: FastifyInstance;
let authentications = 0;
const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
const accept = "application/json, text/event-stream";
async function server(env: Record<string, string> = {}) {
  const services = {
    ...s, cfg: readConfig({ RATE_LIMITS: "off", ...env }),
    auth: { ...s.auth, async authenticate(t?: string) { authentications++; return s.auth.authenticate(t); } },
  };
  return buildApp(services, { extend: a => registerMcp(a, services) });
}
beforeAll(async () => {
  token = await s.auth.evalToken({ city: "Bengaluru", diet: "veg", allergens: [] });
  app = await server();
  restricted = await server({ MCP_ALLOWED_ORIGINS: trusted + ", " + second });
  address = await app.listen({ host: "127.0.0.1", port: 0 });
});
afterAll(async () => { await app?.close(); await restricted?.close(); await pool.end(); });

function post(a: FastifyInstance, origin?: string, authorization = "Bearer " + token) {
  return a.inject({ method: "POST", url: "/mcp", payload: list, headers: {
    accept, ...(origin === undefined ? {} : { origin }), ...(authorization ? { authorization } : {}),
  } });
}

describe("P1-04 remote MCP origin boundary", () => {
  it.each([foreign, "", "null", "*", "https://localhost:3001", "http://localhost", "http://localhost:3002",
    "http://127.0.0.1:3001", "http://localhost.invalid:3001", "http://name@localhost:3001", web + "/",
    web + "/path", web + "?unsafe", web + "#fragment", web + ", " + foreign, web + " " + foreign, "file:///tmp"])(
    "rejects %j before authentication even with a valid bearer", async origin => {
      const before = authentications, r = await post(app, origin);
      expect(r.statusCode).toBe(403);
      expect(authentications).toBe(before);
      expect(r.headers["www-authenticate"]).toBeUndefined();
      expect(r.headers["access-control-allow-origin"]).toBeUndefined();
      expect(r.json()).toEqual({ jsonrpc: "2.0", error: { code: -32000, message: "Forbidden origin" } });
    });
  it.each(["GET", "HEAD", "DELETE", "OPTIONS", "PATCH", "PUT", "TRACE"] as const)(
    "rejects disallowed origins on %s before method handling", async method => {
      const r = await app.inject({ method, url: "/mcp?client=test", headers: { origin: foreign } });
      expect(r.statusCode).toBe(403);
    });
  it.each(["GET", "HEAD", "DELETE"] as const)("preserves the stateless %s response", async method => {
    for (const headers of [{}, { origin: web }]) {
      const r = await app.inject({ method, url: "/mcp", headers });
      expect(r.statusCode).toBe(405);
      expect(r.headers.allow).toBe("POST");
    }
  });
  it("keeps the unsupported-method response for ordinary preflight requests", async () => {
    expect((await app.inject({ method: "OPTIONS", url: "/mcp", headers: { origin: web } })).statusCode).toBe(404);
  });
  it("rejects an invalid origin before JSON parsing and never echoes request values", async () => {
    const before = authentications;
    const r = await app.inject({ method: "POST", url: "/mcp?marker=query-private", payload: "{bad-private",
      headers: { "content-type": "application/json", origin: foreign, authorization: "Bearer header-private" } });
    expect(r.statusCode).toBe(403);
    expect(authentications).toBe(before);
    expect(r.body).not.toMatch(/private|untrusted/);
  });
  it("does not infer trust from host or forwarding headers", async () => {
    const r = await app.inject({ method: "POST", url: "/mcp", payload: list, headers: {
      origin: foreign, host: "untrusted.invalid", "x-forwarded-host": "untrusted.invalid", "x-forwarded-proto": "https",
      accept, authorization: "Bearer " + token,
    } });
    expect(r.statusCode).toBe(403);
  });
  it("keeps bearer authentication mandatory for trusted and non-browser clients", async () => {
    for (const origin of [undefined, web]) {
      for (const value of ["", "Bearer invalid"]) {
        const r = await post(app, origin, value);
        expect(r.statusCode).toBe(401);
        expect(r.headers["www-authenticate"]).toContain("Bearer");
      }
      const r = await post(app, origin);
      expect(r.statusCode).toBe(200);
      expect(r.json().result.tools).toHaveLength(8);
    }
    expect((await post(app, foreign, "")).statusCode).toBe(403);
  });
  it("honors the configured web origin without silently adding localhost", async () => {
    const custom = await server({ WEB_ORIGIN: trusted });
    try {
      expect((await post(custom, trusted)).statusCode).toBe(200);
      expect((await post(custom, web)).statusCode).toBe(403);
    } finally { await custom.close(); }
  });
  it("uses an explicit override only for MCP, including the port", async () => {
    for (const origin of [trusted, second, undefined]) expect((await post(restricted, origin)).statusCode).toBe(200);
    for (const origin of [web, "https://client.example", trusted + ".invalid"]) expect((await post(restricted, origin)).statusCode).toBe(403);
    const profile = { city: "Bengaluru", diet: "veg", allergens: [] };
    const guest = (origin: string) => restricted.inject({ method: "POST", url: "/api/auth/guest", headers: { origin }, payload: profile });
    expect((await guest(trusted)).statusCode).toBe(403);
    expect((await guest(web)).statusCode).toBe(201);
  });
  it("rejects duplicate Origin fields over real HTTP, including identical values", async () => {
    for (const origin of [[web, web], [web, foreign], [foreign, web], ["", web], [web, ""]]) {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const req = request(address + "/mcp", { method: "POST", headers: {
          Origin: origin, accept, authorization: "Bearer " + token, "content-type": "application/json",
        } }, res => { res.resume(); resolve(res.statusCode); });
        req.on("error", reject);
        req.end(JSON.stringify(list));
      });
      expect(status).toBe(403);
    }
  });
  it("blocks writes before dispatch and leaves the user's cart empty", async () => {
    const uid = await s.auth.authenticate(token);
    const r = await app.inject({ method: "POST", url: "/mcp", headers: { origin: foreign, accept, authorization: "Bearer " + token },
      payload: { ...list, method: "tools/call", params: { name: "add_to_cart", arguments: { dish_id: "D0001" } } } });
    expect(r.statusCode).toBe(403);
    expect((await s.orders.viewCart(uid)).items).toEqual([]);
  });
  it("supports the official Streamable HTTP client with a trusted browser origin", async () => {
    const client = new Client({ name: "origin-test", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(address + "/mcp"), {
      requestInit: { headers: { authorization: "Bearer " + token, origin: web } },
    });
    try {
      await client.connect(transport as any);
      expect((await client.listTools()).tools).toHaveLength(8);
      expect((await client.callTool({ name: "view_cart", arguments: {} })).isError).toBeFalsy();
    } finally { await client.close(); }
  });
  it("fails closed for an invalid fallback and preserves requests without an Origin", async () => {
    const invalid = await server({ WEB_ORIGIN: "null" });
    try {
      for (const origin of ["null", web, foreign]) expect((await post(invalid, origin)).statusCode).toBe(403);
      expect((await post(invalid)).statusCode).toBe(200);
    } finally { await invalid.close(); }
  });
  it("allows only the exact configured IPv6 origin and explicit non-default port", async () => {
    const ipv6 = await server({ MCP_ALLOWED_ORIGINS: "http://[::1]:3001" });
    try {
      expect((await post(ipv6, "http://[::1]:3001")).statusCode).toBe(200);
      expect((await post(ipv6, "http://[::1]:3002")).statusCode).toBe(403);
      expect((await post(ipv6, web)).statusCode).toBe(403);
    } finally { await ipv6.close(); }
  });
  it("never reflects the supplied configuration value in diagnostics", () => {
    const config = () => readConfig({ MCP_ALLOWED_ORIGINS: "https://invalid:private-marker@example.com" });
    expect(config).toThrow(/MCP_ALLOWED_ORIGINS/);
    expect(config).not.toThrow(/private-marker/);
  });
  it.each(["", "  ", "*", "null", "https://console.example:443", "file:///tmp", "https://*.example", "https://user:secret@example.com", trusted + "/", trusted + "?x", trusted + ",", trusted + ",," + second])(
    "rejects unsafe configured list %j", value => {
      expect(() => readConfig({ MCP_ALLOWED_ORIGINS: value })).toThrow(/MCP_ALLOWED_ORIGINS/);
    });
});
