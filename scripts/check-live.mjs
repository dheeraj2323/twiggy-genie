// Read-only MCP walkthrough after issuing a fresh, isolated evaluation profile.
// Only the evaluation account is created. No cart, order or model calls that incur charges.
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const origin = "https://twiggy-genie-staging-yy8t.onrender.com";
const profile = { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 };
const client = new Client({ name: "twiggy-review", version: "1.0.0" });

let step = "create evaluation profile";
try {
  const response = await fetch(origin + "/api/eval/token", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(100_000),
    headers: { "content-type": "application/json" }, body: JSON.stringify(profile),
  });
  assert.equal(response.status, 200);
  const { token } = await response.json();
  assert.ok(typeof token === "string" && token.length);
  step = "connect over Streamable HTTP";
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", origin), {
    requestInit: { headers: { Authorization: "Bearer " + token }, redirect: "error" },
  }));
  step = "check tool contracts";
  const { tools } = await client.listTools();
  const names = tools.map(t => t.name).sort();
  assert.deepEqual(names, ["add_to_cart", "cancel_order", "get_menu", "place_order",
    "preview_order", "search_restaurants", "track_order", "view_cart"]);
  assert.ok(tools.every(t => t.inputSchema?.type === "object" && t.outputSchema?.type === "object"));
  console.log("Verified eight typed tools", names.join(", "));
  async function call(name, args = {}) {
    step = name;
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError && result.structuredContent);
    return result.structuredContent;
  }
  const search = await call("search_restaurants", { max_price: 300, limit: 5 });
  assert.equal(search.city, profile.city);
  for (const r of search.restaurants) {
    for (const d of r.dishes) {
      assert.ok(d.veg_type === "veg" && d.price <= 300 && !d.allergens?.includes("peanut"));
    }
  }
  console.log("Matches returned at current opening hours", search.restaurants.length);
  const menu = await call("get_menu", { restaurant_id: search.restaurants[0]?.restaurant_id ?? "R001" });
  assert.equal(menu.dishes.length, 25);
  assert.equal((await call("view_cart")).item_count, 0);
  console.log("Menu and fresh empty cart verified. No order placed.");
} catch {
  console.error("Live MCP check failed during step", step);
  process.exitCode = 1;
} finally {
  await client.close();
}
