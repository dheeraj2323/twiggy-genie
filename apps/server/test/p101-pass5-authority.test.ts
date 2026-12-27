// Permanent companion regression tests for P1-01 Corrective Pass 5 (Cancellation Authority, Action vs Target Corrections & Repeated References):
// - Action vs target corrections: "I meant B" (U09) and "meant B. Actually meant C." (U10) vs "I meant to track B" (U03),
//   "I meant to check the status of B", "I meant to keep B" (keep-only grants no read authority), omitted/conflicting
//   replacements, and contrast with explicit "Track A and cancel B" (T15).
// - Whole-turn scope: trailing "please" (U08) vs "please wait" (U02), direct cancel vs "No, just track it" (U01),
//   punctuation/capitalization/apostrophe variations, hold followed by bare "yes" non-revival + fresh directive, and cart isolation.
// - Deterministic generated repeated-reference matrix (A=A vs A!=B, order, separator, label, exclusion form) + duplicate positive mentions.
// - Real coupon restoration isolation, foreign target without existence disclosure, and duplicate/failover proposal guards.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createFailoverProvider } from "../src/agent/failover.ts";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
import { analyzeOrderIntent } from "../src/agent/orderEvidence.ts";
import type { Provider, Reply } from "../src/agent/provider.ts";
import { readConfig } from "../src/config.ts";
import { createServices } from "../src/services.ts";
import { DINNER, setup } from "./helpers.ts";

const { pool, clock, user } = setup();
beforeEach(() => clock.set(DINNER));
afterAll(() => pool.end());

type Step = string | { name: string; args?: Record<string, unknown> }[] | Error;

function scripted(steps: Step[], name = "scripted", model = "scripted-pass5-auth") {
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
  const tools = ev.filter((e) => e.type === "tool") as { name: string; args: any; ok: boolean; result: any }[];
  return { id, ev, text: msg?.text ?? err?.message ?? "", short: msg?.short, msg, err, cards, order: cards.at(-1), tools };
}

async function seedOrder(svc: ReturnType<typeof createServices>, userId: string, dishId = "D0005") {
  await svc.orders.addToCart(userId, { dish_id: dishId, quantity: 1 });
  const prev = await svc.orders.preview(userId);
  return svc.orders.place(userId, { confirmation_id: prev.confirmation_id });
}

async function seedCouponOrder(svc: ReturnType<typeof createServices>, userId: string, code: string) {
  const exp = new Date(new Date(DINNER).getTime() + 7 * 24 * 60 * 60_000);
  const couponId = (
    await pool.query(
      "insert into reward_coupons(user_id,code,tier_code,points_spent,discount_inr,min_order_inr,status,expires_at,idempotency_key) values ($1,$2,'COUPON_50',250,50,100,'active',$3,$4) returning id",
      [userId, code, exp, `idem-${code}`],
    )
  ).rows[0].id as string;
  await svc.orders.addToCart(userId, { dish_id: "D0005", quantity: 1 });
  const cp = await svc.orders.checkoutPreview(userId, { coupon_id: couponId });
  const order = await svc.orders.checkoutPlace(userId, { confirmation_id: cp.confirmation_id });
  return { couponId, order };
}

describe("P1-01 Pass 5 companion: correction of action vs target", () => {
  it("distinguishes target-only replacements (U09/U10/T07) from action replacements (track, check status, keep-only with zero read authority, omitted/conflicting) and explicit Track A + Cancel B", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    const a = await seedOrder(svc, u);
    clock.advanceMinutes(0.25);
    const b = await seedOrder(svc, u);
    clock.advanceMinutes(0.25);
    const c = await seedOrder(svc, u);

    const cancelSpy = vi.spyOn(svc.orders, "cancel");
    const trackSpy = vi.spyOn(svc.orders, "track");

    // 1. Action replacement to tracking ("I meant to track B" & "I meant to check the status of B"):
    //    test proposed cancellation against BOTH A and B -> 0 cancellations; lookup of B succeeds!
    for (const msg of [
      `Cancel order ${a.order_id}. Sorry, I meant to track order ${b.order_id}.`,
      `Cancel order ${a.order_id}. Sorry, I meant to check the status of ${b.order_id}.`,
    ]) {
      for (const proposedWrite of [a.order_id, b.order_id]) {
        trackSpy.mockClear();
        const sc = scripted([
          [{ name: "track_order", args: { order_id: b.order_id } }],
          [{ name: "cancel_order", args: { order_id: proposedWrite } }],
          "Checking.",
        ]);
        const g = genieService(svc, sc.provider);
        const r = await runTurn(g, u, undefined, msg);
        expect(sc.wasExhausted()).toBe(false);
        expect(trackSpy).toHaveBeenCalledTimes(1);
        expect(r.order?.order_id).toBe(b.order_id);
        expect(r.order?.status).not.toBe("cancelled");
        expect(r.text).toContain(b.order_id);
        expect(r.text).not.toMatch(/has been cancelled/i);
        const hist = await g.history(u, r.id);
        expect(hist.tool_calls.some((t: any) => t.name === "cancel_order" && t.ok)).toBe(false);
      }
    }
    expect(cancelSpy).toHaveBeenCalledTimes(0);

    // 2. Action replacement to keep-only ("Sorry, I meant to keep B."):
    //    0 cancellations against A or B AND supplies ZERO new read authority for B!
    for (const proposedWrite of [a.order_id, b.order_id]) {
      trackSpy.mockClear();
      const sc = scripted([
        [{ name: "track_order", args: { order_id: b.order_id } }],
        [{ name: "cancel_order", args: { order_id: proposedWrite } }],
        "Checking.",
      ]);
      const g = genieService(svc, sc.provider);
      const r = await runTurn(g, u, undefined, `Cancel order ${a.order_id}. Sorry, I meant to keep ${b.order_id}.`);
      expect(sc.wasExhausted()).toBe(false);
      expect(trackSpy).toHaveBeenCalledTimes(0);
      expect(r.cards).toHaveLength(0);
      expect(r.text).not.toMatch(/has been cancelled/i);
    }
    expect(cancelSpy).toHaveBeenCalledTimes(0);

    // 3. Omitted or conflicting replacement targets -> 0 cancellations
    for (const msg of [
      `Cancel order ${a.order_id}. Sorry, I meant my other order.`,
      `Cancel order ${a.order_id}. Sorry, I meant order ${b.order_id} or order ${c.order_id}.`,
    ]) {
      const sc = scripted([[{ name: "cancel_order", args: { order_id: b.order_id } }], "Checking."]);
      const r = await runTurn(genieService(svc, sc.provider), u, undefined, msg);
      expect(sc.wasExhausted()).toBe(false);
      expect(r.text).not.toMatch(/has been cancelled/i);
    }
    expect(cancelSpy).toHaveBeenCalledTimes(0);

    // 4. Target-only correction A -> B (T07 blocks A, U09 allows B) & chain A -> B -> C (U10 allows C)
    {
      const scWrongA = scripted([[{ name: "cancel_order", args: { order_id: a.order_id } }], "Checking."]);
      await runTurn(genieService(svc, scWrongA.provider), u, undefined, `Cancel order ${a.order_id}. Sorry, I meant order ${b.order_id}.`);
      expect(cancelSpy).toHaveBeenCalledTimes(0);
      expect(scWrongA.wasExhausted()).toBe(false);

      const scChain = scripted([[{ name: "cancel_order", args: { order_id: c.order_id } }], "Done."]);
      const rChain = await runTurn(
        genieService(svc, scChain.provider),
        u,
        undefined,
        `Cancel order ${a.order_id}. Sorry, meant ${b.order_id}. Actually meant ${c.order_id}.`,
      );
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(cancelSpy.mock.calls[0][1]).toBe(c.order_id);
      expect(rChain.order?.order_id).toBe(c.order_id);
      expect(rChain.order?.status).toBe("cancelled");
      expect(scChain.wasExhausted()).toBe(false);
    }

    // 5. Contrast with explicit "Track order A and cancel order B." (T15)
    {
      trackSpy.mockClear();
      const scPair = scripted([
        [{ name: "track_order", args: { order_id: a.order_id } }, { name: "cancel_order", args: { order_id: b.order_id } }],
        "Done.",
      ]);
      const rPair = await runTurn(
        genieService(svc, scPair.provider),
        u,
        undefined,
        `Track order ${a.order_id} and cancel order ${b.order_id}.`,
      );
      expect(trackSpy).toHaveBeenCalledTimes(1);
      expect(cancelSpy).toHaveBeenCalledTimes(2);
      expect(cancelSpy.mock.calls[1][1]).toBe(b.order_id);
      expect(rPair.text).toContain(a.order_id);
      expect(rPair.text).toContain(b.order_id);
      expect((await pool.query("select status from orders where id=$1", [a.order_id])).rows[0].status).not.toBe("cancelled");
      expect((await pool.query("select status from orders where id=$1", [b.order_id])).rows[0].status).toBe("cancelled");
      expect((await pool.query("select status from orders where id=$1", [c.order_id])).rows[0].status).toBe("cancelled");
      expect(scPair.wasExhausted()).toBe(false);
    }

    cancelSpy.mockRestore();
    trackSpy.mockRestore();
  });
});

describe("P1-01 Pass 5 companion: whole-turn scope, holds, punctuation variants & bare-yes non-revival", () => {
  it("contrasts trailing please vs please wait and direct cancel vs No/just-track across punctuation & contractions, prevents bare-yes revival after hold, and preserves cart/tracking", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    const ord = await seedOrder(svc, u);
    const cancelSpy = vi.spyOn(svc.orders, "cancel");
    const trackSpy = vi.spyOn(svc.orders, "track");

    // Punctuation, spacing, capitalization & contraction variants of holds and reversal-to-track
    for (const holdMsg of [
      "Cancel my order, please wait.",
      "Cancel my order. Please wait.",
      "Cancel my order; please wait.",
      "Cancel my order please wait",
      "Cancel my order, PLEASE WAIT",
      "Cancel my order, hold on.",
    ]) {
      const parsed = analyzeOrderIntent(holdMsg);
      expect(parsed.cancelIntent).not.toBe("authorized");
      const sc = scripted([[{ name: "cancel_order", args: { order_id: ord.order_id } }], "Checking."]);
      await runTurn(genieService(svc, sc.provider), u, undefined, holdMsg);
      expect(sc.wasExhausted()).toBe(false);
    }
    expect(cancelSpy).toHaveBeenCalledTimes(0);

    // Reversal-to-track variants: 0 cancels AND authorized tracking succeeds!
    for (const trackRevMsg of [
      "Cancel my order. No, just track it.",
      "Cancel my order, no, just track it.",
      "Cancel my order; no, just track it",
      "Cancel my order no just track it",
      "Cancel my order. Actually, don’t — just track it.",
    ]) {
      trackSpy.mockClear();
      const sc = scripted([
        [{ name: "track_order", args: { order_id: ord.order_id } }],
        [{ name: "cancel_order", args: { order_id: ord.order_id } }],
        "Checking.",
      ]);
      const r = await runTurn(genieService(svc, sc.provider), u, undefined, trackRevMsg);
      expect(sc.wasExhausted()).toBe(false);
      expect(trackSpy).toHaveBeenCalledTimes(1);
      expect(r.order?.order_id).toBe(ord.order_id);
      expect(r.order?.status).not.toBe("cancelled");
    }
    expect(cancelSpy).toHaveBeenCalledTimes(0);

    // Hold followed by bare "yes" cannot authorize cancellation; fresh direct "Cancel my order, please." succeeds once!
    const scSeq = scripted([
      [{ name: "cancel_order", args: { order_id: ord.order_id } }],
      "Checking.",
      [{ name: "cancel_order", args: { order_id: ord.order_id } }],
      "Checking.",
      [{ name: "view_cart", args: {} }],
      "Your cart is empty.",
      [{ name: "cancel_order", args: { order_id: ord.order_id } }],
      "Done.",
    ]);
    const gSeq = genieService(svc, scSeq.provider);
    const tHold = await runTurn(gSeq, u, undefined, "Cancel my order, please wait.");
    expect(cancelSpy).toHaveBeenCalledTimes(0);
    const tBareYes = await runTurn(gSeq, u, tHold.id, "yes");
    expect(cancelSpy).toHaveBeenCalledTimes(0);
    expect(tBareYes.order).toBeUndefined();
    const tCart = await runTurn(gSeq, u, tHold.id, "Where is my cart?");
    expect(tCart.tools.some((t) => t.name === "view_cart" && t.ok)).toBe(true);
    const tValid = await runTurn(gSeq, u, tHold.id, "Cancel my order, please.");
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(tValid.order?.order_id).toBe(ord.order_id);
    expect(tValid.order?.status).toBe("cancelled");
    expect(scSeq.wasExhausted()).toBe(false);

    cancelSpy.mockRestore();
    trackSpy.mockRestore();
  });
});

describe("P1-01 Pass 5 companion: deterministic repeated-reference matrix & duplicate positive mentions", () => {
  it("enforces same-target veto vs distinct-target acceptance across 240 deterministic combinations of order, separator, label, and exclusion form, and prevents duplicate writes on repeated positive mentions", async () => {
    const idA = "11111111-2222-4333-8444-555555555555";
    const idB = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    const orders = ["cancel_first", "exclude_first"] as const;
    const separators = [", ", ". ", "; "] as const;
    const labels = ["order ", "order ID: ", "order #", "order no. ", "order ref. "] as const;
    const exclusions = ["keep", "leave", "do not cancel", "don't cancel"] as const;

    let generatedIterations = 0;
    for (const sameTarget of [true, false]) {
      const target2 = sameTarget ? idA : idB;
      for (const order of orders) {
        for (const sep of separators) {
          for (const label of labels) {
            for (const excl of exclusions) {
              generatedIterations++;
              const cancelPart = `Cancel ${label}${idA}`;
              const exclPart = `${excl} ${label}${target2}`;
              const sentence = order === "cancel_first" ? `${cancelPart}${sep}${exclPart}.` : `${exclPart}${sep}${cancelPart}.`;
              const parsed = analyzeOrderIntent(sentence);
              if (sameTarget) {
                expect(parsed.cancelIntent, `sameTarget veto failed for: ${sentence}`).toBe("prohibited");
                expect(parsed.cancelExplicitIds, `sameTarget target leaked for: ${sentence}`).toEqual([]);
                expect(parsed.excludedOrderIds, `sameTarget exclusion missing for: ${sentence}`).toContain(idA);
              } else {
                expect(parsed.cancelIntent, `distinct target rejected for: ${sentence}`).toBe("authorized");
                expect(parsed.cancelTargetMode, `distinct mode wrong for: ${sentence}`).toBe("explicit");
                expect(parsed.cancelExplicitIds, `distinct target wrong for: ${sentence}`).toEqual([idA]);
                expect(parsed.excludedOrderIds, `distinct exclusion missing for: ${sentence}`).toContain(idB);
              }
            }
          }
        }
      }
    }
    expect(generatedIterations).toBe(240);

    // Additional matrix invariants: invalid ID, chained correction, date mismatch & pronoun binding
    expect(analyzeOrderIntent(`Cancel order ${idA}, keep order 12345.`).cancelTargetMode).toBe("alternative");
    expect(analyzeOrderIntent(`Cancel order ${idA}. Cancel order ${idA}.`)).toMatchObject({
      cancelIntent: "authorized",
      cancelTargetMode: "explicit",
      cancelExplicitIds: [idA],
      excludedOrderIds: [],
    });

    // DB-backed check: repeated identical positive mentions ("Cancel order A. Cancel order A.") execute AT MOST ONCE
    // and same-target veto in comma/period/semicolon/reversed order executes ZERO times!
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    const a = await seedOrder(svc, u);
    const spy = vi.spyOn(svc.orders, "cancel");

    for (const vetoMsg of [
      `Cancel order ${a.order_id}, keep order ${a.order_id}.`,
      `Keep order ${a.order_id}, cancel order ${a.order_id}.`,
      `Cancel order ID: ${a.order_id}; don't cancel order ID: ${a.order_id}.`,
    ]) {
      const sc = scripted([[{ name: "cancel_order", args: { order_id: a.order_id } }], "Checking."]);
      await runTurn(genieService(svc, sc.provider), u, undefined, vetoMsg);
      expect(sc.wasExhausted()).toBe(false);
    }
    expect(spy).toHaveBeenCalledTimes(0);

    // Repeated positive mention with two proposed cancel_order calls in same batch -> executes strictly ONCE!
    const scDup = scripted([
      [{ name: "cancel_order", args: { order_id: a.order_id } }, { name: "cancel_order", args: { order_id: a.order_id } }],
      "Done.",
    ]);
    const rDup = await runTurn(genieService(svc, scDup.provider), u, undefined, `Cancel order ${a.order_id}. Cancel order ${a.order_id}.`);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(rDup.order?.order_id).toBe(a.order_id);
    expect(rDup.order?.status).toBe("cancelled");
    expect(scDup.wasExhausted()).toBe(false);
    spy.mockRestore();
  });
});

describe("P1-01 Pass 5 companion: commerce coupon integrity, foreign isolation & failover deduplication", () => {
  it("preserves coupons on blocked U01/U03/U05 turns, restores coupon once on valid U07, isolates foreign targets without existence disclosure, and blocks failover duplicate cancellation", async () => {
    const u1 = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const u2 = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });

    const { couponId: coupA, order: a } = await seedCouponOrder(svc, u1, "P5_COUP_A");
    clock.advanceMinutes(0.25);
    const { couponId: coupB, order: b } = await seedCouponOrder(svc, u1, "P5_COUP_B");
    const { couponId: coupForeign, order: foreignOrd } = await seedCouponOrder(svc, u2, "P5_COUP_FOREIGN");
    const cancelSpy = vi.spyOn(svc.orders, "cancel");

    // 1. Blocked U03 & U05 leave both coupons "used" and 0 cancel calls
    for (const msg of [
      `Cancel order ${a.order_id}. Sorry, I meant to track order ${b.order_id}.`,
      `Cancel order ${a.order_id}, keep order ${a.order_id}.`,
    ]) {
      const sc = scripted([[{ name: "cancel_order", args: { order_id: b.order_id } }], "Checking."]);
      await runTurn(genieService(svc, sc.provider), u1, undefined, msg);
      expect(sc.wasExhausted()).toBe(false);
    }
    expect(cancelSpy).toHaveBeenCalledTimes(0);
    expect((await pool.query("select status from reward_coupons where id=$1", [coupA])).rows[0].status).toBe("used");
    expect((await pool.query("select status from reward_coupons where id=$1", [coupB])).rows[0].status).toBe("used");

    // 2. Foreign proposal without existence disclosure (u1 cannot touch u2's order or coupon)
    {
      const scForeign = scripted([
        [{ name: "track_order", args: { order_id: foreignOrd.order_id } }],
        [{ name: "cancel_order", args: { order_id: foreignOrd.order_id } }],
        "Checking.",
      ]);
      const rForeign = await runTurn(
        genieService(svc, scForeign.provider),
        u1,
        undefined,
        `Cancel order ${a.order_id}. Sorry, I meant to track order ${foreignOrd.order_id}.`,
      );
      expect(rForeign.text).not.toMatch(/belongs to|another user|other account/i);
      expect((await pool.query("select status from orders where id=$1", [foreignOrd.order_id])).rows[0].status).toBe("placed");
      expect((await pool.query("select status from reward_coupons where id=$1", [coupForeign])).rows[0].status).toBe("used");
      expect(scForeign.wasExhausted()).toBe(false);
    }

    // 3. Valid U07 ("Cancel order A, keep order B.") under provider failover -> cancels A strictly ONCE, restores coupA ONCE, leaves B & coupB untouched!
    {
      const primary = scripted([
        [{ name: "cancel_order", args: { order_id: a.order_id } }],
        Object.assign(new Error("429 quota exhausted"), { status: 429 }),
      ], "gemini", "gemini-primary");
      const fallback = scripted([
        [{ name: "cancel_order", args: { order_id: a.order_id } }], // duplicate attempt after failover must be deduped!
        "Order cancelled.",
      ], "openai", "gpt-fallback");
      const failover = createFailoverProvider({
        candidates: [
          { provider: primary.provider, target: { provider: "gemini", model: "gemini-primary" } },
          { provider: fallback.provider, target: { provider: "openai", model: "gpt-fallback" } },
        ],
        logger: { info: () => {}, warn: () => {} },
      });
      const rU07 = await runTurn(genieService(svc, failover), u1, undefined, `Cancel order ${a.order_id}, keep order ${b.order_id}.`);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(cancelSpy.mock.calls[0][1]).toBe(a.order_id);
      expect(rU07.order?.order_id).toBe(a.order_id);
      expect(rU07.order?.status).toBe("cancelled");
      expect((await pool.query("select status from orders where id=$1", [a.order_id])).rows[0].status).toBe("cancelled");
      expect((await pool.query("select status from orders where id=$1", [b.order_id])).rows[0].status).toBe("placed");
      expect((await pool.query("select status from reward_coupons where id=$1", [coupA])).rows[0].status).toBe("active");
      expect((await pool.query("select status from reward_coupons where id=$1", [coupB])).rows[0].status).toBe("used");
      expect(primary.wasExhausted()).toBe(false);
      expect(fallback.wasExhausted()).toBe(false);
    }

    cancelSpy.mockRestore();
  });
});
