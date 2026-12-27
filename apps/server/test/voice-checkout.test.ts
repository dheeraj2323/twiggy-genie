import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
import type { Provider } from "../src/agent/provider.ts";
import { registerChat } from "../src/chat.ts";
import type { VoiceTranscriber } from "../src/domain/voice.ts";
import { buildApp } from "../src/http.ts";
import { createServices } from "../src/services.ts";
import { DINNER, setup } from "./helpers.ts";

const { pool, clock, s } = setup();
const transcribe = vi.fn<VoiceTranscriber["transcribe"]>();
const services = createServices(pool, clock, s.cfg, { voiceTranscriber: { transcribe } });
let app: FastifyInstance;
let quantity = 1;
let sequence = 0;
const provider: Provider = {
  name: "scripted", model: "scripted",
  async generate() {
    const step = sequence++;
    if (step > 2) throw new Error("Unexpected model call during confirmation");
    const toolCalls = step === 0 ? [{ id: "add", name: "add_to_cart", args: { dish_id: "D0001", quantity } }]
      : step === 1 ? [{ id: "review", name: "preview_order", args: {} }] : [];
    return { text: step === 2 ? "Here you go." : "", toolCalls, usage: { input: 1, output: 1 } };
  },
};
beforeAll(async () => {
  const genie = genieService(services, provider);
  app = await buildApp(services, { extend: (server, requireUser) => registerChat(server, requireUser, genie, false) });
});
beforeEach(() => { clock.set(DINNER); });
afterAll(async () => { await app.close(); await pool.end(); });

function events(body: string) {
  return body.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)) as GenieEvent);
}

async function preview(count = 1) {
  quantity = count;
  sequence = 0;
  const token = await s.auth.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru" });
  const user = await s.auth.authenticate(token);
  const headers = { authorization: "Bearer " + token };
  const post = (payload: object) => app.inject({ method: "POST", url: "/api/chat", headers, payload });
  const start = await post({ message: "Order " + count + " mysore dosas", voice_preview_turn: null });
  expect(start.statusCode).toBe(200);
  const stream = events(start.body);
  const conversation_id = stream.find(e => e.type === "conversation")!.id;
  const card = stream.find(e => e.type === "preview")!;
  expect(card.preview_turn).toBe(1);
  expect(card.preview).not.toHaveProperty("confirmation_id");
  expect(card.preview.total).toBe(count * 343);
  const answer = (message: string, turn: number | null, request_id?: string) =>
    post({ message, conversation_id, voice_preview_turn: turn, request_id });
  const orders = () => s.orders.list(user);
  expect(await orders()).toHaveLength(0);
  return { user, orders, answer, headers, card };
}

describe("A spoken yes belongs only to the preview that was presented", () => {
  it("transcribes Yes at 100% and uses the normal agent and order service exactly once", async () => {
    const { orders, answer, headers, card } = await preview();
    transcribe.mockResolvedValueOnce({
      transcript: "Yes", english_text: "Yes", detected_language: "en-IN", confidence: 1, confirm_intent: "yes",
    });
    const clip = await app.inject({
      method: "POST", url: "/api/voice/transcribe", headers,
      payload: { audio_base64: Buffer.from("recorded_voice_fixture").toString("base64"),
        mime_type: "audio/webm", include_intelligence: true, expecting_confirmation: true },
    });
    expect(clip.statusCode).toBe(200);
    expect(clip.json().validation.spoken_yes_candidate).toBe(true);
    expect(await orders()).toHaveLength(0);
    const result = await answer(clip.json().transcript, card.preview_turn, "first");
    expect(events(result.body).filter(e => e.type === "order")).toHaveLength(1);
    await answer("Yes", card.preview_turn, "first");
    expect((await answer("Yes", card.preview_turn, "replay")).statusCode).toBe(409);
    expect(await orders()).toHaveLength(1);
    expect(sequence).toBe(3);
  });

  it("requires a separate fresh yes for a large order and rejects delayed audio from the first step", async () => {
    const { orders, answer, card } = await preview(6);
    const first = await answer("Yes!", card.preview_turn);
    const second = events(first.body).find(e => e.type === "preview")!;
    expect(second).toMatchObject({ big_order_step: true, preview_turn: 2 });
    expect(second.preview).not.toHaveProperty("confirmation_id");
    expect((await answer("Yes", card.preview_turn)).statusCode).toBe(409);
    expect(await orders()).toHaveLength(0);
    const confirmed = await answer("Yes.", second.preview_turn);
    expect(events(confirmed.body).filter(e => e.type === "order")).toHaveLength(1);
    expect(await orders()).toHaveLength(1);
  });

  it("does not consume the current approval for a stale, unbound, or modified reply", async () => {
    const { orders, answer, card } = await preview();
    for (const [message, turn] of [["Yes", null], ["Yes", 3], ["Yes?", 1], ["yes but add a drink", 1], ["no", 1], ["okay", 1]] as const) {
      expect((await answer(message, turn)).statusCode).toBe(409);
    }
    expect(await orders()).toHaveLength(0);
    expect(events((await answer("Yes", card.preview_turn)).body).some(e => e.type === "order")).toBe(true);
    expect(await orders()).toHaveLength(1);
  });

  it.each(["expired", "changed"])("re-previews an %s cart without placing an order", async (condition) => {
    const { user, orders, answer, card } = await preview();
    if (condition === "expired") clock.advanceMinutes(6);
    else await s.orders.addToCart(user, { dish_id: "D0001", quantity: 1 });
    const response = events((await answer("Yes", card.preview_turn)).body);
    expect(response.some(e => e.type === "order")).toBe(false);
    expect(response.find(e => e.type === "preview")?.preview_turn).toBe(2);
    expect(await orders()).toHaveLength(0);
  });

  it("serializes simultaneous voice replies so only one order is possible", async () => {
    const { orders, answer, card } = await preview();
    const responses = await Promise.all(["a", "b"].map(id => answer("Yes", card.preview_turn, id)));
    expect(responses.map(r => r.statusCode).sort()).toEqual([200, 409]);
    expect(await orders()).toHaveLength(1);
  });
});
