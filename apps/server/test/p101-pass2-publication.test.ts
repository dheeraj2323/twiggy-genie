// Permanent companion regression tests for P1-01 Corrective Pass 2 (Target Binding, Publication & Snapshots):
// Multi-order target matrices (both proposal orders, missing/foreign targets, mismatched track & cancel returns),
// pronoun recovery routing + >20 order ambiguity cap, universal output protection across previews/searches/non-order
// questions/live commentary/silent context, reversed R17 ordering, repeatable-read read-only snapshot consistency
// with query-level assertions, and P0-03 secret redaction on Pass 2 fault paths.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createConversationGateway, formatSilentTextContext } from "../src/agent/conversationGateway.ts";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
import type { Provider, Reply } from "../src/agent/provider.ts";
import { readConfig } from "../src/config.ts";
import { createServices } from "../src/services.ts";
import { DINNER, setup } from "./helpers.ts";

const { pool, clock, s, user } = setup();
beforeEach(() => clock.set(DINNER));
afterAll(() => pool.end());

type Step = string | { name: string; args?: Record<string, unknown> }[] | Error;

function scripted(steps: Step[], name = "scripted", model = "scripted-pass2-pub") {
  let idx = 0;
  let seq = 0;
  let exhausted = false;
  const provider: Provider = {
    name,
    model,
    async generate(): Promise<Reply> {
      const next = steps[idx++];
      if (next === undefined) {
        exhausted = true;
        throw new Error(`${name} script exhausted at step ${idx}`);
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
  const err = ev.find((e) => e.type === "error") as { code: string; message: string } | undefined;
  const cards = ev.filter((e) => e.type === "order").map((e: any) => e.order);
  const previewEv = ev.filter((e) => e.type === "preview").at(-1) as { preview: any; big_order_step: boolean } | undefined;
  const tools = ev.filter((e) => e.type === "tool") as { name: string; args: any; ok: boolean; result: any }[];
  return { id, ev, text: msg?.text ?? err?.message ?? "", short: msg?.short, msg, err, cards, preview: previewEv, tools };
}

async function seedOrder(svc: ReturnType<typeof createServices>, userId: string, dishId = "D0005") {
  await svc.orders.addToCart(userId, { dish_id: dishId, quantity: 1 });
  const prev = await svc.orders.preview(userId);
  const order = await svc.orders.place(userId, { confirmation_id: prev.confirmation_id });
  return { order, confirmationId: prev.confirmation_id };
}

describe("P1-01 Pass 2 companion: target validation, pronoun recovery & >20 order disambiguation", () => {
  it("handles multi-order tracking in reversed proposal order without leaking unrelated C, and sanitizes mismatched cancel_order returns before audit/SSE/history", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    const { order: a } = await seedOrder(svc, u);
    clock.advanceMinutes(1);
    const { order: b } = await seedOrder(svc, u);
    clock.advanceMinutes(1);
    const { order: c } = await seedOrder(svc, u);

    // Reversed explicit order [B, then ID-less {}] while latest is C -> only B and A tracked; C never touched
    const sc1 = scripted([
      [{ name: "track_order", args: { order_id: b.order_id } }, { name: "track_order", args: {} }],
      "Checking.",
    ]);
    const g1 = genieService(svc, sc1.provider);
    const r1 = await runTurn(g1, u, undefined, `Check both orders ${a.order_id} and ${b.order_id}`);
    expect(r1.cards.map((x) => x.order_id).sort()).toEqual([a.order_id, b.order_id].sort());
    expect(r1.text).not.toContain(c.order_id);
    expect(JSON.stringify(r1.tools)).not.toContain(c.order_id);
    const hist1 = await g1.history(u, r1.id);
    expect(JSON.stringify(hist1)).not.toContain(c.order_id);

    // Mismatched cancel_order service return (returns B when A was requested) -> B never leaks into tool SSE, card, text, or history
    const realCancel = svc.orders.cancel.bind(svc.orders);
    svc.orders.cancel = async (uid: string) => realCancel(uid, b.order_id);
    const sc2 = scripted([
      [{ name: "cancel_order", args: { order_id: a.order_id } }],
      "Checking.",
      "Checking.",
      "Checking.",
      "Checking.",
    ]);
    const g2 = genieService(svc, sc2.provider);
    const r2 = await runTurn(g2, u, undefined, `Please cancel order ${a.order_id}`);
    expect(sc2.wasExhausted()).toBe(false);
    expect(JSON.stringify(r2.tools)).not.toContain(b.order_id);
    expect(r2.cards.some((x) => x.order_id === b.order_id)).toBe(false);
    expect(r2.text).not.toContain(b.order_id);
    const hist2 = await g2.history(u, r2.id);
    expect(JSON.stringify(hist2)).not.toContain(b.order_id);
  });

  it("routes pronoun follow-ups ('Did it go through?', 'Was it placed?') to uncertain B without substituting identical-total A, then recovers late-committed B; refuses implicit cancel when >20 orders exist", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    const { order: a } = await seedOrder(svc, u);
    clock.advanceMinutes(1);

    let capturedConf = "";
    const realPlace = svc.orders.place.bind(svc.orders);
    svc.orders.place = async (uid, args) => {
      capturedConf = args.confirmation_id;
      throw new Error("simulated pre-commit loss");
    };
    const sc = scripted([
      [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }],
      [{ name: "preview_order", args: {} }],
      "Review this.",
      [{ name: "track_order", args: {} }],
      "Done.",
      [{ name: "track_order", args: { order_id: a.order_id } }],
      "Tracked A.",
    ]);
    const g = genieService(svc, sc.provider);
    const tPrev = await runTurn(g, u, undefined, "Add one and preview");
    const tYes = await runTurn(g, u, tPrev.id, "yes");
    expect(tYes.tools.some((x) => x.name === "place_order" && !x.ok)).toBe(true);

    // Short pronoun follow-ups MUST NOT substitute A
    for (const q of ["Did it go through?", "Was it placed?"]) {
      const r = await runTurn(g, u, tPrev.id, q);
      expect(r.cards).toHaveLength(0);
      expect(r.text).not.toContain(a.order_id);
      expect(r.text).toMatch(/couldn't verify|check Orders/i);
    }

    // Explicit track of A still returns A while preserving B recovery ref
    const rA = await runTurn(g, u, tPrev.id, `Track order ${a.order_id}`);
    expect(rA.cards.map((x) => x.order_id)).toEqual([a.order_id]);

    // Late commit of B via exact confirmation_id -> "Did it go through?" now recovers exact B
    const b = await realPlace(u, { confirmation_id: capturedConf });
    const rB = await runTurn(g, u, tPrev.id, "Did it go through?");
    expect(rB.cards.map((x) => x.order_id)).toEqual([b.order_id]);
    expect(rB.text).toContain(b.order_id);
    expect(rB.text).not.toContain(a.order_id);

    // >20 orders: unqualified "Please cancel my order" must ask for exact ID instead of guessing across >20 cap
    const uMany = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svcMany = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    let lastId = "";
    for (let i = 0; i < 21; i++) {
      const seeded = await seedOrder(svcMany, uMany);
      lastId = seeded.order.order_id;
    }
    const cancelSpy = vi.spyOn(svcMany.orders, "cancel");
    const gMany = genieService(svcMany, scripted([[{ name: "cancel_order", args: { order_id: lastId } }], "Done."]).provider);
    const rMany = await runTurn(gMany, uMany, undefined, "Please cancel my order");
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(rMany.text).toMatch(/exact order ID|more than 20/i);
  });
});

describe("P1-01 Pass 2 companion: universal publication protection, non-order preservation & reversed R17", () => {
  it("preserves non-order turns (cart, address, greeting) without spurious track_order, blocks unseen kitchen/done claims on previews & searches, and handles reversed R17 without contradiction", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    const { order: prior } = await seedOrder(svc, u);

    // Non-order questions after a prior purchase must NEVER execute track_order
    const gCart = genieService(svc, scripted([[{ name: "view_cart", args: {} }], "Your cart is currently empty."]).provider);
    const rCart = await runTurn(gCart, u, undefined, "Where is my cart?");
    expect(rCart.tools.map((x) => x.name)).toEqual(["view_cart"]);
    expect(rCart.cards).toHaveLength(0);
    expect(rCart.text).toContain("empty");

    const gAddr = genieService(svc, scripted(["Your saved city is Bengaluru."]).provider);
    const rAddr = await runTurn(gAddr, u, undefined, "Where is my saved address?");
    expect(rAddr.tools).toHaveLength(0);
    expect(rAddr.cards).toHaveLength(0);
    expect(rAddr.text).toContain("Bengaluru");

    // Unseen preview completion phrase ("All done, enjoy your dinner!") blocked in BOTH text and short
    const unseenPreviewDraft = "All done, enjoy your dinner!";
    const gPrev = genieService(
      svc,
      scripted([
        [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }],
        [{ name: "preview_order", args: {} }],
        unseenPreviewDraft,
      ]).provider,
    );
    const rPrev = await runTurn(gPrev, u, undefined, "Add one and preview");
    expect(rPrev.preview).toBeDefined();
    expect(rPrev.text).not.toContain(unseenPreviewDraft);
    expect(rPrev.short ?? "").not.toContain(unseenPreviewDraft);
    expect(rPrev.short ?? "").toMatch(/nothing has been placed yet/i);

    // Unseen kitchen claim appended to menu search -> grounded dosa options preserved, zero unsupported claim
    const unseenSearchClaim = "I've forwarded your meal to the chef.";
    const gSearch = genieService(
      svc,
      scripted([
        [{ name: "search_restaurants", args: { query: "dosa", limit: 3 } }],
        `Great choices! ${unseenSearchClaim}`,
        `Great choices! ${unseenSearchClaim}`,
        `Great choices! ${unseenSearchClaim}`,
        `Great choices! ${unseenSearchClaim}`,
      ]).provider,
    );
    const rSearch = await runTurn(gSearch, u, undefined, "Show me dosa options");
    expect(rSearch.tools.some((x) => x.name === "search_restaurants" && x.ok)).toBe(true);
    expect(rSearch.text).not.toContain(unseenSearchClaim);
    expect(rSearch.text).toMatch(/Dosa|₹/i);

    // Reversed R17: provider proposes wrong B FIRST, then requested A SECOND -> A cancelled once, no "No order was cancelled"
    const { order: ordB } = await seedOrder(svc, u);
    const gw = createConversationGateway(
      genieService(
        svc,
        scripted([
          [
            { name: "cancel_order", args: { order_id: ordB.order_id } },
            { name: "cancel_order", args: { order_id: prior.order_id } },
          ],
          "Checking.",
        ]).provider,
      ),
    );
    const rev = await gw.processTurn({
      userId: u,
      origin: "text",
      channel: "web_text",
      text: `Cancel order ${prior.order_id}`,
    });
    expect(rev.replyText).toContain(prior.order_id);
    expect(rev.replyText).toMatch(/has been cancelled/i);
    expect(rev.replyText).not.toMatch(/no order was cancelled/i);
    const silentCtx = formatSilentTextContext({
      userId: u,
      conversationId: rev.conversationId,
      requestId: rev.requestId,
      userText: `Cancel order ${prior.order_id}`,
      replyText: rev.replyText,
      preview: rev.preview,
      order: rev.order,
    });
    expect(silentCtx).toContain(prior.order_id);
    expect(silentCtx).not.toContain(ordB.order_id);
    expect(silentCtx).not.toMatch(/no order was cancelled/i);
  });
});

describe("P1-01 Pass 2 companion: repeatable-read read-only snapshots & P0-03 redaction", () => {
  it("uses REPEATABLE READ READ ONLY with zero writes/locks across concurrent cancellation for both findByConfirmation and readOnly track, while normal track observes cancellation", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    const { order: a, confirmationId } = await seedOrder(svc, u);
    clock.advanceMinutes(1);

    const observedSql: string[] = [];
    const origConnect = pool.connect.bind(pool) as any;
    let fired = false;
    const connSpy = vi.spyOn(pool, "connect").mockImplementationOnce((async () => {
      const client = await origConnect();
      const origQ = client.query.bind(client);
      const qSpy = vi.spyOn(client, "query").mockImplementation((async (sql: any, ...args: any[]) => {
        const sText = String(sql);
        observedSql.push(sText);
        const res = await origQ(sql, ...args);
        if (!fired && /select \* from orders where id=\$1 and user_id=\$2/i.test(sText)) {
          fired = true;
          await svc.orders.cancel(u, a.order_id);
        }
        return res;
      }) as any);
      const origRelease = client.release.bind(client);
      client.release = (...rArgs: any[]) => {
        qSpy.mockRestore();
        return origRelease(...rArgs);
      };
      return client;
    }) as any);

    let snap: any;
    try {
      snap = await svc.orders.track(u, a.order_id, { readOnly: true });
    } finally {
      connSpy.mockRestore();
    }
    expect(fired).toBe(true);
    expect(observedSql[0].toLowerCase()).toContain("repeatable read read only");
    expect(observedSql.some((q) => /\b(insert|update|delete|for\s+update)\b/i.test(q))).toBe(false);
    expect(snap.status).toBe(snap.history.at(-1).status);
    if (snap.history.some((h: any) => h.status === "cancelled")) {
      expect(snap.can_cancel).toBe(false);
    }

    // Subsequent findByConfirmation AND ordinary track both coherently observe the committed cancellation
    const afterFind = await svc.orders.findByConfirmation(u, confirmationId);
    expect(afterFind?.status).toBe("cancelled");
    expect(afterFind?.can_cancel).toBe(false);
    expect(afterFind?.minutes_remaining).toBeNull();
    const afterNormal = await svc.orders.track(u, a.order_id);
    expect(afterNormal.status).toBe("cancelled");
    expect(afterNormal.can_cancel).toBe(false);
  });

  it("redacts synthetic sensitive markers from stderr, SSE, and history on Pass 2 target-verification and lease-loss paths", async () => {
    const SECRET_MARKER = "SENSITIVE_PASS2_SECRET_TOKEN_774499";
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    const { order } = await seedOrder(svc, u);

    svc.orders.listSnapshots = async () => {
      throw new Error(`raw db detail ${SECRET_MARKER}`);
    };
    const errs: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      errs.push(args.map(String).join(" "));
    });
    try {
      const g = genieService(svc, scripted([[{ name: "cancel_order", args: { order_id: order.order_id } }], "Checking."]).provider);
      const r = await runTurn(g, u, undefined, "Please cancel my order");
      const hist = await g.history(u, r.id);
      expect(errs.some((l) => l.includes("Order target verification failed"))).toBe(true);
      expect(errs.join("\n")).not.toContain(SECRET_MARKER);
      expect(JSON.stringify(r.ev)).not.toContain(SECRET_MARKER);
      expect(JSON.stringify(hist)).not.toContain(SECRET_MARKER);
    } finally {
      errSpy.mockRestore();
    }
  });
});
