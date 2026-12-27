// P1-02 closure regressions. The named order A is accepted, while the newer B is still placed.
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { createConversationGateway } from "../src/agent/conversationGateway.ts";
import { genieService } from "../src/agent/genie.ts";
import { analyzeOrderIntent, checkOrderClaims, OrderTurnLedger } from "../src/agent/orderEvidence.ts";
import { DINNER, setup } from "./helpers.ts";

const { pool, clock, s, user } = setup({ SIM_SPEED: 1 });
beforeEach(() => clock.set(DINNER));
afterAll(() => pool.end());

const A = "10000000-0000-4000-8000-000000000001";
const B = "10000000-0000-4000-8000-000000000002";
const C = "10000000-0000-4000-8000-000000000003";
async function place(uid: string) {
  await s.orders.addToCart(uid, { dish_id: "D0005", quantity: 1 });
  const { confirmation_id } = await s.orders.preview(uid);
  return (await s.orders.place(uid, { confirmation_id })).order_id;
}

const cases = [
  ["Is order @A accepted or cancelled?", "latest", true],
  ["Has order @A been accepted or cancelled?", "fallback", true],
  ["Did the restaurant accept order @A?", "named", true],
  ["Has the restaurant accepted my coupon @C?", "fallback", false],
  ["What can I do here?", "unsupported", false],
] as const;

for (const origin of ["text", "voice"] as const) {
  for (const [question, proposal, shouldTrack] of cases) {
    it(origin + " — " + question, async () => {
      const userId = await user({ budget: 1000 });
      const older = await place(userId);
      clock.advanceMinutes(1);
      const newer = await place(userId);
      const text = question.replace("@A", older).replace("@C", C);
      let calls = 0;
      const genie = genieService(s, {
        name: "scripted", model: "acceptance",
        async generate() {
          const track = ++calls === 1 && (proposal === "named" || proposal === "latest");
          const args = proposal === "named" ? { order_id: older } : {};
          const draft = proposal === "unsupported" ? "Your order is marked ACCEPTED." : "Checking.";
          return {
            text: track ? "" : draft,
            toolCalls: track ? [{ id: "track1", name: "track_order", args }] : [],
            usage: { input: 1, output: 1 },
          };
        },
      });
      const gateway = createConversationGateway(genie);
      const reads = vi.spyOn(s.orders, "track");
      const writes = vi.spyOn(s.orders, "cancel");
      try {
        const result = await gateway.processTurn({ userId, text, origin, channel: origin === "text" ? "web_text" : "live_voice" });
        const history = await genie.history(userId, result.conversationId);
        const replies = [result.replyText, history.messages.at(-1)?.text];
        if (origin === "voice") replies.push(result.spokenSummary);
        expect(result.hadError).toBe(false);
        expect(writes).not.toHaveBeenCalled();
        expect(reads.mock.calls.map(call => call[1])).toEqual(shouldTrack ? [older] : []);
        expect(history.tool_calls.filter(t => t.ok && t.name === "track_order").map(t => t.result.order_id))
          .toEqual(shouldTrack ? [older] : []);
        if (shouldTrack) {
          expect(result.order).toMatchObject({ order_id: older, status: "confirmed", lifecycle_status: "ACCEPTED" });
          for (const reply of replies) {
            expect(reply).toContain(older);
            expect(reply).not.toContain(newer);
            expect(reply).toMatch(/accepted/i);
          }
        } else {
          expect(result.order).toBeNull();
          for (const reply of replies) {
            expect(reply).not.toContain(older);
            expect(reply).not.toContain(newer);
            expect(reply).not.toMatch(/marked accepted|order not found/i);
          }
        }
      } finally {
        reads.mockRestore();
        writes.mockRestore();
      }
    });
  }
}

it("keeps status comparisons read-only across order labels, word order and spelling", () => {
  for (const label of ["order ", "my order #", "order ID: ", "order ref. "]) {
    for (const template of ["Was @ accepted or canceled?", "Has @ been cancelled or accepted?", "Did the restaurant accept @?"]) {
      expect(analyzeOrderIntent(template.replace("@", label + A))).toMatchObject({
        readPolicy: "explicit_ids", trackExplicitIds: [A], cancelIntent: "none", cancelExplicitIds: [],
      });
    }
  }
  expect(analyzeOrderIntent("Is order " + A + " accepted or cancelled? Sorry, I meant order " + B + ".").trackExplicitIds).toEqual([B]);
  expect(analyzeOrderIntent("Cancel order " + A + " if it has not been accepted yet.").cancelIntent).not.toBe("authorized");
  expect(analyzeOrderIntent("Has the restaurant accepted my invitation " + C + "?").trackIntent).toBe(false);
});

it("requires the matching verified stage for status paraphrases while allowing questions and unrelated statements", () => {
  const ledger = new OrderTurnLedger();
  const claims = ["Your order is marked ACCEPTED.", "It was accepted.", "Order status shows Accepted.", "Your order is listed as accepted."];
  for (const status of ["placed", "preparing", "delivered", "cancelled", "confirmed"]) {
    ledger.recordTrackSuccess({ order_id: A, status }, A);
    for (const claim of claims) {
      expect(checkOrderClaims(claim, ledger.snapshot()).length === 0, status + " / " + claim).toBe(status === "confirmed");
    }
  }
  const empty = new OrderTurnLedger().snapshot();
  for (const text of ["Is your order accepted?", "Your order has not been accepted.", "Coupon accepted.", 'You asked "Is my order accepted?"']) {
    expect(checkOrderClaims(text, empty)).toEqual([]);
  }
});

it("limits combined questions to the referenced order and keeps cancellation eligibility read-only", () => {
  for (const text of [
    "Is order " + A + " accepted or can I cancel it?",
    "Has the restaurant accepted order " + A + " and my coupon ID: " + C + "?",
    "Have they accepted order " + A + "?",
    "Has the restaurant accepted #" + A + "?",
  ]) {
    const intent = analyzeOrderIntent(text);
    expect(intent.readPolicy).toBe("explicit_ids");
    expect(intent.trackExplicitIds).toEqual([A]);
    expect(intent.cancelIntent).not.toBe("authorized");
  }
  expect(analyzeOrderIntent("Check if the restaurant accepted my coupon " + C).readPolicy).toBe("forbidden");
});

it("new acceptance reads cannot authorize or redirect a previously ambiguous cancellation", () => {
  for (const question of ["Did the restaurant accept order " + A + "?", "Was order " + A + " accepted or cancelled?"]) {
    for (const command of ["Cancel my order.", "Cancel it.", "Cancel order " + B + "."]) {
      const intent = analyzeOrderIntent(question + " " + command);
      expect(intent.trackExplicitIds).toEqual([A]);
      expect(intent.cancelIntent).not.toBe("authorized");
    }
  }
  expect(analyzeOrderIntent("Track order " + A + ". Cancel order " + B + ".")).toMatchObject({
    trackExplicitIds: [A], cancelIntent: "authorized", cancelExplicitIds: [B],
  });
});
