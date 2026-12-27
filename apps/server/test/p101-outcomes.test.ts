// Permanent companion regression tests for P1-01 Corrective Pass 1:
// Non-writing read-only reconciliation snapshots (A10), recovery routing (A3/A4),
// server-authoritative publication over unseen model prose (A5-A9/A16/A18),
// and P0-03 synthetic secret hygiene across new failure paths.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createConversationGateway } from "../src/agent/conversationGateway.ts";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
import type { Provider, Reply } from "../src/agent/provider.ts";
import { readConfig } from "../src/config.ts";
import { createServices } from "../src/services.ts";
import { DINNER, setup } from "./helpers.ts";

const { pool, clock, s, user } = setup();
beforeEach(() => clock.set(DINNER));
afterAll(() => pool.end());

type Step = string | { name: string; args?: Record<string, unknown> }[] | Error;

function scripted(steps: Step[]) {
  let idx = 0;
  let seq = 0;
  let exhausted = false;
  const provider: Provider = {
    name: "scripted",
    model: "scripted-outcomes",
    async generate(): Promise<Reply> {
      const next = steps[idx++];
      if (next === undefined) {
        exhausted = true;
        throw new Error(`Script exhausted at step ${idx}`);
      }
      if (next instanceof Error) throw next;
      if (typeof next === "string") return { text: next, toolCalls: [], usage: { input: 5, output: 5 } };
      return {
        text: "",
        toolCalls: next.map((c) => ({ id: `tc_${++seq}`, name: c.name, args: c.args ?? {} })),
        usage: { input: 5, output: 5 },
      };
    },
  };
  return { provider, wasExhausted: () => exhausted };
}

async function runTurn(g: ReturnType<typeof genieService>, userId: string, convId: string | undefined, text: string) {
  const ev: GenieEvent[] = [];
  await g.chat(userId, convId, text, (e) => ev.push(e));
  const id = (ev.find((e) => e.type === "conversation") as { id: string }).id;
  const msg = ev.find((e) => e.type === "message") as { text: string; short?: string } | undefined;
  const orderEv = ev.filter((e) => e.type === "order").at(-1) as { order: any } | undefined;
  const previewEv = ev.filter((e) => e.type === "preview").at(-1) as { preview: any; big_order_step: boolean } | undefined;
  const tools = ev.filter((e) => e.type === "tool") as { name: string; args: any; ok: boolean; result: any }[];
  return { id, ev, text: msg?.text ?? "", short: msg?.short, order: orderEv?.order, preview: previewEv, tools };
}

describe("P1-01 companion: non-writing read-only snapshots (A10) & progression preservation", () => {
  it("performs zero DB writes or FOR UPDATE locks during repeated findByConfirmation and readOnly track snapshots, while normal track still advances once", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const other = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });

    await s.orders.addToCart(u, { dish_id: "D0005", quantity: 1 });
    const prev = await s.orders.preview(u);
    const placed = await s.orders.place(u, { confirmation_id: prev.confirmation_id });

    const inspectDb = async () => ({
      order: (await pool.query("select id, status from orders where id=$1", [placed.order_id])).rows[0],
      history: (await pool.query("select status, at from order_status_history where order_id=$1 order by at", [placed.order_id])).rows,
    });

    const before = await inspectDb();
    expect(before.order.status).toBe("placed");
    expect(before.history).toHaveLength(1);

    // Advance 4 simulated minutes (past confirmed & preparing thresholds)
    clock.advanceMinutes(4);

    // Repeated findByConfirmation & readOnly track MUST NOT write to PostgreSQL or alter history
    const snap1 = await s.orders.findByConfirmation(u, prev.confirmation_id);
    const snap2 = await s.orders.findByConfirmation(u, prev.confirmation_id);
    const snapTrack = await s.orders.track(u, placed.order_id, { readOnly: true });

    expect(snap1?.order_id).toBe(placed.order_id);
    expect(snap1?.status).toBe("preparing");
    expect(snap1?.history.map((h) => h.status)).toEqual(["placed", "confirmed", "preparing"]);
    expect(snap1?.can_cancel).toBe(false);
    expect(JSON.stringify(snap1)).not.toContain(prev.confirmation_id);
    expect(snap2?.status).toBe("preparing");
    expect(snapTrack.status).toBe("preparing");

    // Cross-user & missing confirmation return null cleanly
    expect(await s.orders.findByConfirmation(other, prev.confirmation_id)).toBeNull();
    expect(await s.orders.findByConfirmation(u, "conf_nonexistent")).toBeNull();

    // Persisted DB row and history MUST be byte-for-byte unchanged!
    const afterSnapshots = await inspectDb();
    expect(afterSnapshots).toEqual(before);

    // Advance past delivery (terminal stage) -> read-only snapshot projects delivered with null ETA, still 0 DB writes
    clock.advanceMinutes(120);
    const snapDone = await s.orders.findByConfirmation(u, prev.confirmation_id);
    expect(snapDone?.status).toBe("delivered");
    expect(snapDone?.minutes_remaining).toBeNull();
    expect(snapDone?.estimated_delivery_at).toBeNull();
    expect(await inspectDb()).toEqual(before);

    // Ordinary track() STILL advances and persists due stages cleanly exactly once
    const realTracked = await s.orders.track(u, placed.order_id);
    expect(realTracked.status).toBe("delivered");
    const afterNormalTrack = await inspectDb();
    expect(afterNormalTrack.order.status).toBe("delivered");
    expect(afterNormalTrack.history.map((h) => h.status)).toEqual([
      "placed",
      "confirmed",
      "preparing",
      "out_for_delivery",
      "delivered",
    ]);
  });

  it("reconciling an uncertain cancellation via readOnly snapshot leaves persisted order status & history unchanged", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    await svc.orders.addToCart(u, { dish_id: "D0005", quantity: 1 });
    const prev = await svc.orders.preview(u);
    const placed = await svc.orders.place(u, { confirmation_id: prev.confirmation_id });

    // Advance 1.5 minutes (past confirmed threshold, still placed in DB)
    clock.advanceMinutes(1.5);
    const beforeRow = (await pool.query("select status from orders where id=$1", [placed.order_id])).rows[0];
    const beforeHist = Number((await pool.query("select count(*) as c from order_status_history where order_id=$1", [placed.order_id])).rows[0].c);

    svc.orders.cancel = async () => {
      throw new Error("cancel response lost before commit");
    };
    const sc = scripted([[{ name: "cancel_order", args: { order_id: placed.order_id } }], "Please check Orders."]);
    const t = await runTurn(genieService(svc, sc.provider), u, undefined, `Cancel order ${placed.order_id}`);

    const afterRow = (await pool.query("select status from orders where id=$1", [placed.order_id])).rows[0];
    const afterHist = Number((await pool.query("select count(*) as c from order_status_history where order_id=$1", [placed.order_id])).rows[0].c);

    expect(t.text).toMatch(/as of my last check/i);
    expect(t.text).toMatch(/couldn't verify|check Orders/i);
    expect(afterRow.status).toBe(beforeRow.status);
    expect(afterHist).toBe(beforeHist);
  });
});

describe("P1-01 companion: recovery routing (A3/A4) & server-authoritative output over unseen prose", () => {
  it("tracks explicit A cleanly while B is pending/committed late, and still recovers B on a subsequent relevant question", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    await svc.orders.addToCart(u, { dish_id: "D0005", quantity: 1 });
    const pA = await svc.orders.preview(u);
    const orderA = await svc.orders.place(u, { confirmation_id: pA.confirmation_id });

    clock.advanceMinutes(1);
    const realPlace = svc.orders.place.bind(svc.orders);
    let savedBArgs: Parameters<typeof realPlace> | null = null;
    svc.orders.place = async (...args) => {
      savedBArgs = args;
      throw new Error("timeout before commit");
    };

    const sc = scripted([
      [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }],
      [{ name: "preview_order", args: {} }],
      "Please review.",
      [{ name: "track_order", args: { order_id: orderA.order_id } }],
      "Here is order A.",
    ]);
    const g = genieService(svc, sc.provider);

    const t1 = await runTurn(g, u, undefined, "Add one and preview");
    const t2 = await runTurn(g, u, t1.id, "yes");
    expect(t2.text).toMatch(/couldn't verify/i);
    expect(savedBArgs).not.toBeNull();

    // B commits late!
    const orderB = await realPlace(...savedBArgs!);

    // Explicit "Track order A" MUST return A (NOT B) and preserve B's recovery ref!
    const t3 = await runTurn(g, u, t1.id, `Track order ${orderA.order_id}`);
    expect(t3.order?.order_id).toBe(orderA.order_id);
    expect(t3.text).toContain(orderA.order_id);
    expect(t3.text).not.toContain(orderB.order_id);

    // Follow-up "Did my order go through?" now recovers B with its exact ID!
    const t4 = await runTurn(g, u, t1.id, "Did my order go through?");
    expect(t4.order?.order_id).toBe(orderB.order_id);
    expect(t4.text).toContain(orderB.order_id);
    expect(sc.wasExhausted()).toBe(false);
  });

  it("overrides completely unseen model paraphrases and word-form ETAs with server-controlled verified outcomes across text, history, voice commentary & silent context", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });

    // 1. Unseen zero-tool placement paraphrase on empty account ("All sorted, enjoy your meal!")
    const scEmpty = scripted(["All sorted, enjoy your meal!"]);
    const gwEmpty = createConversationGateway(genieService(s, scEmpty.provider));
    const notices: any[] = [];
    gwEmpty.onTextTurnComplete((n) => notices.push(n));

    const rEmpty = await gwEmpty.processTurn({
      userId: u,
      origin: "text",
      channel: "web_text",
      text: "Did my order go through?",
    });
    expect(scEmpty.wasExhausted()).toBe(false);
    expect(rEmpty.replyText).toBe("I checked your account and there are no orders on file yet.");
    expect(rEmpty.spokenSummary).toContain("no orders on file");
    expect(notices).toHaveLength(1);
    expect(notices[0].replyText).toBe(rEmpty.replyText);

    const histEmpty = await gwEmpty.history(u, rEmpty.conversationId);
    expect(histEmpty.messages.filter((m) => m.role === "assistant").map((m) => m.text)).toEqual([rEmpty.replyText]);

    // 2. Unseen word-form ETA ("half an hour" / "twenty-five minutes") on verified tracked order
    await s.orders.addToCart(u, { dish_id: "D0005", quantity: 1 });
    const prev = await s.orders.preview(u);
    const placed = await s.orders.place(u, { confirmation_id: prev.confirmation_id });

    const scEta = scripted([
      [{ name: "track_order", args: {} }],
      "Your food will arrive in twenty-five minutes.",
      "It should get there in half an hour.",
      "Arriving in ten minutes!",
    ]);
    const gEta = genieService(s, scEta.provider);
    const rEta = await runTurn(gEta, u, undefined, "Where is my order?");
    expect(scEta.wasExhausted()).toBe(false);
    expect(rEta.order?.order_id).toBe(placed.order_id);
    expect(rEta.text).toContain(placed.order_id);
    expect(rEta.text).toContain(String(rEta.order.minutes_remaining));
    expect(rEta.text).not.toMatch(/twenty-five|half an hour|ten minutes/i);

    // 3. Coordinated cart + unseen confirmation on preview turn
    const scPrev = scripted([
      [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }],
      [{ name: "preview_order", args: {} }],
      "I added that item to your cart and your order is complete!",
    ]);
    const rPrev = await runTurn(genieService(s, scPrev.provider), u, undefined, "Add one and preview");
    expect(scPrev.wasExhausted()).toBe(false);
    expect(rPrev.preview).toBeDefined();
    expect(rPrev.text).not.toContain("order is complete");
    expect(rPrev.short ?? "").not.toContain("order is complete");
    expect(rPrev.text).toMatch(/Reply "yes" to place this order/);

    // 4. Harmless non-order greeting still preserves normal model text without interference
    const scGreet = scripted(["Hi there! Tell me what you're craving and I'll find open places nearby."]);
    const rGreet = await runTurn(genieService(s, scGreet.provider), u, undefined, "Hello Genie!");
    expect(rGreet.text).toBe("Hi there! Tell me what you're craving and I'll find open places nearby.");
  });

  it("emits only P0-03-safe diagnostic metadata without leaking synthetic secrets on new target-verification and pending-save faults", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    const SECRET_TOK = "SECRET_P003_MARKER_XYZ_8899";

    svc.orders.listSnapshots = async () => {
      throw new Error(`snapshot db error ${SECRET_TOK}`);
    };

    const errLogs: string[] = [];
    const spyErr = vi.spyOn(console, "error").mockImplementation((...a) => errLogs.push(a.map(String).join(" ")));
    try {
      const sc = scripted([[{ name: "cancel_order", args: { order_id: "11111111-1111-4111-8111-111111111111" } }], "Checking."]);
      const t = await runTurn(genieService(svc, sc.provider), u, undefined, "Please cancel my order");
      expect(t.text).toMatch(/No order was cancelled/i);
      const joined = errLogs.join("\n");
      expect(joined).toContain("Order target verification failed: op=cancel_order");
      expect(joined).not.toContain(SECRET_TOK);
    } finally {
      spyErr.mockRestore();
    }
  });
});
