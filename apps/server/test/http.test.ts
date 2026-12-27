import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp, COOKIE } from "../src/http.ts";
import { setup } from "./helpers.ts";
const { pool, clock, s } = setup(); let app: FastifyInstance;
beforeAll(async () => { app = await buildApp(s); }); afterAll(async () => { await app.close(); await pool.end(); });
const origin = "http://localhost:3001";
const post = (url: string, payload: any, headers: any = {}) => app.inject({ method: "POST", url, payload, headers });
const profile = { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 };

describe("auth", () => {
  it("eval token follows the documented contract and is usable", async () => {
    const r = await post("/api/eval/token", profile); expect(r.statusCode).toBe(200); expect(Object.keys(r.json())).toEqual(["token"]);
    const p = await app.inject({ url: "/api/profile", headers: { authorization: `Bearer ${r.json().token}` } }); expect(p.json()).toMatchObject(profile);
    expect((await post("/api/eval/token", { ...profile, diet: "eggetarian" })).statusCode).toBe(200);
    expect((await post("/api/eval/token", { ...profile, diet: "vegan" })).json().error.code).toBe("VALIDATION_ERROR"); expect((await post("/api/eval/token", { ...profile, city: "Paris" })).statusCode).toBe(400);
  });
  it("stores only token hashes and expires tokens", async () => {
    const { token } = (await post("/api/eval/token", profile)).json(); expect((await pool.query("select 1 from auth_tokens where token_hash=$1", [token])).rowCount).toBe(0);
    clock.advanceMinutes(24 * 60 + 1); expect((await app.inject({ url: "/api/cart", headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(401); clock.advanceMinutes(-24 * 60 - 1);
  });
  it("registers, logs in, logs out", async () => {
    const email = `t${Date.now()}@example.com`; expect((await post("/api/auth/register", { ...profile, email, password: "correct horse" })).statusCode).toBe(201);
    expect((await post("/api/auth/register", { ...profile, email, password: "correct horse" })).json().error.code).toBe("EMAIL_TAKEN");
    expect((await post("/api/auth/login", { email, password: "wrong" })).statusCode).toBe(401); expect((await post("/api/auth/login", { email: "nobody@example.com", password: "wrong" })).json().error.code).toBe("INVALID_CREDENTIALS");
    const { token } = (await post("/api/auth/login", { email, password: "correct horse" })).json(); const h = { authorization: `Bearer ${token}` };
    expect((await post("/api/auth/logout", {}, h)).statusCode).toBe(200); expect((await app.inject({ url: "/api/cart", headers: h })).statusCode).toBe(401);
  });
  it("requires authentication and rejects cross-site cookie writes", async () => {
    for (const url of ["/api/cart", "/api/restaurants", "/api/orders", "/api/profile"]) expect((await app.inject({ url })).statusCode).toBe(401);
    const g = await post("/api/auth/guest", profile, { origin }); const c = g.cookies.find((x) => x.name === COOKIE)!; expect(c.httpOnly).toBe(true); const cookie = `${COOKIE}=${c.value}`;
    expect((await post("/api/orders/preview", {}, { cookie, origin: "https://evil.example" })).statusCode).toBe(403); expect((await post("/api/orders/preview", {}, { cookie })).statusCode).toBe(403);
    expect((await post("/api/orders/preview", {}, { cookie, origin })).json().error.code).toBe("CART_EMPTY");
  });
});
it("runs the full REST order flow", async () => {
  const headers = { authorization: `Bearer ${(await post("/api/eval/token", profile)).json().token}` };
  const add = await app.inject({ method: "PUT", url: "/api/cart/items/D0001", payload: { quantity: 1 }, headers }); expect(add.json().total).toBe(343);
  const p = (await post("/api/orders/preview", {}, headers)).json(); const o = await post("/api/orders", { confirmation_id: p.confirmation_id }, headers); expect(o.statusCode).toBe(201);
  expect((await app.inject({ url: `/api/orders/${o.json().order_id}`, headers })).json().status).toBe("placed"); expect((await post(`/api/orders/${o.json().order_id}/cancel`, {}, headers)).json().status).toBe("cancelled");
  expect((await app.inject({ url: "/api/orders/not-an-id", headers })).statusCode).toBe(404);
});
