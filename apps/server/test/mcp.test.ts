// Uses the official MCP client over real HTTP.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/http.ts";
import { registerMcp } from "../src/mcp.ts";
import { DINNER, setup } from "./helpers.ts";
const { pool, clock, s } = setup(); let app: FastifyInstance, url: string; const open: Client[] = [];
beforeAll(async () => { app = await buildApp(s, { extend: (a) => registerMcp(a, s) }); url = await app.listen({ port: 0, host: "127.0.0.1" }); });
afterAll(async () => { for (const c of open) await c.close(); await app.close(); await pool.end(); });
async function connect(profile: object = {}) {
  const { token } = await (await fetch(`${url}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", ...profile }) })).json() as any;
  const c = new Client({ name: "test", version: "1" }); await c.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }) as any); open.push(c);
  await c.listTools(); // makes the client validate every result against its output schema
  return { c, call: async (name: string, args: object = {}) => { const r: any = await c.callTool({ name, arguments: args as any }); const body = JSON.parse(r.content[0].text); if (!r.isError) expect(body).toEqual(r.structuredContent); return { err: r.isError ? body.error.code : null, r: body }; } };
}
describe("MCP over Streamable HTTP", () => {
  it("initializes and lists exactly the eight tools with typed schemas", async () => {
    const { c } = await connect(); expect(c.getServerVersion()?.name).toBe("twiggy-genie"); const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order", "search_restaurants", "track_order", "view_cart"]);
    for (const t of tools) { expect(t.inputSchema.type).toBe("object"); expect(t.outputSchema?.type).toBe("object"); }
  });
  it("runs a whole order through the tools", async () => {
    const { call } = await connect(); expect((await call("search_restaurants", { query: "dosa" })).r.restaurants.length).toBeGreaterThan(0); expect((await call("get_menu", { restaurant_id: "R001" })).r.dishes).toHaveLength(25);
    expect((await call("add_to_cart", { dish_id: "D0001" })).r.total).toBe(343); expect((await call("view_cart")).r.item_count).toBe(1);
    const p = (await call("preview_order")).r, o = (await call("place_order", { confirmation_id: p.confirmation_id })).r; expect(o.status).toBe("placed");
    expect((await call("place_order", { confirmation_id: p.confirmation_id })).err).toBe("CONFIRMATION_USED"); expect((await call("track_order")).r.order_id).toBe(o.order_id); expect((await call("cancel_order", { order_id: o.order_id })).r.status).toBe("cancelled");
  });
  it("returns structured errors", async () => {
    const { c, call } = await connect(); expect((await call("add_to_cart", { dish_id: "D0002" })).err).toBe("DIET_BLOCKED"); expect((await call("add_to_cart", { dish_id: "D0001", quantity: 1.5 })).err).toBe("VALIDATION_ERROR"); expect((await call("add_to_cart", { dish_id: "D0001", address: "221B Baker Street" })).err).toBe("VALIDATION_ERROR");
    expect((await call("place_order", { confirmation_id: "conf_fake" })).err).toBe("CONFIRMATION_INVALID"); expect((await call("place_order", {})).err).toBe("VALIDATION_ERROR"); await expect(c.callTool({ name: "nope" })).rejects.toThrow(/Unknown tool/);
    await call("add_to_cart", { dish_id: "D0001" }); const p = (await call("preview_order")).r; clock.advanceMinutes(6); expect((await call("place_order", { confirmation_id: p.confirmation_id })).err).toBe("CONFIRMATION_EXPIRED"); clock.set(DINNER);
  });
  it("rejects missing or bad tokens and isolates users", async () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), h = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    const r = await fetch(`${url}/mcp`, { method: "POST", headers: h, body }); expect(r.status).toBe(401); expect(r.headers.get("www-authenticate")).toContain("Bearer"); expect((await fetch(`${url}/mcp`, { method: "POST", headers: { ...h, authorization: "Bearer nope" }, body })).status).toBe(401); expect((await fetch(`${url}/mcp`)).status).toBe(405);
    const a = await connect(), b = await connect(); await a.call("add_to_cart", { dish_id: "D0001" }); expect((await b.call("view_cart")).r.items).toEqual([]);
  });
});
