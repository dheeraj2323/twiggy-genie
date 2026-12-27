import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { registerChat } from "../src/chat.ts";
import { buildApp } from "../src/http.ts";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
import type { Provider, ToolCall } from "../src/agent/provider.ts";
import { analyzeUtteranceLanguage } from "../src/domain/voiceLanguage.ts";
import { DINNER, setup } from "./helpers.ts";

const { s, pool, clock } = setup({ SIM_SPEED: 1 });
const generate = vi.fn<Provider["generate"]>();
let app: FastifyInstance;
beforeAll(async () => {
  const genie = genieService(s, { name: "fixture", model: "fixture", generate });
  app = await buildApp(s, { extend: (server, require) => registerChat(server, require, genie, false) });
});
beforeEach(() => { clock.set(DINNER); generate.mockReset().mockRejectedValue(new Error("Unexpected model call")); });
afterAll(async () => { await app.close(); await pool.end(); });

async function customer() {
  const token = await s.auth.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru" });
  const user = await s.auth.authenticate(token);
  const post = (payload: object) => app.inject({ method: "POST", url: "/api/chat", headers: { authorization: "Bearer " + token }, payload });
  let conversation_id: string | undefined;
  async function say(message: string, voice_preview_turn: number | null = null, reply_language = "hi-IN") {
    const r = await post({message, conversation_id, voice_preview_turn, reply_language});
    expect(r.statusCode).toBe(200);
    const events: GenieEvent[] = r.body.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    conversation_id = events.find(e => e.type === "conversation")!.id;
    expect(events.filter(e => e.type === "error")).toHaveLength(0);
    const answer = events.find(e => e.type === "message")!;
    expect(answer.text).toBeTruthy();
    return {events, ...answer, conversation_id};
  }
  return { say, post, user };
}
function step(text: string, ...toolCalls: ToolCall[]) {
  generate.mockResolvedValueOnce({text, toolCalls, usage: {input: 0, output: 0}});
}
it("distinguishes English questions from Hindi and romanized Hindi", () => {
  const language = (transcript: string) => analyzeUtteranceLanguage({transcript, providerLanguage: "en-IN", providerConfidence: 0.99, lowConfidenceThreshold: 0.65}).detected_language;
  expect(language("Do you have any vegetarian food?")).toBe("en-IN");
  expect(language("Mujhe biryani chahiye")).toBe("hi-IN");
  for (const text of ["Dosa chahiye", "Mujhe biryani", "Hindi mein bolo", "Namaste"]) {
    expect(language(text)).toBe("hi-IN");
  }
  expect(language("I want a 200 rupee dosa")).toBe("en-IN");
  expect(language("मेरा order कहाँ है?")).toBe("hi-IN");
});
it("sends Hindi instructions, rejects a mixed draft and cleanly switches back to English", async () => {
  const { say, post } = await customer();
  step("Hello! What would you like to eat?");
  const hi = await say("नमस्ते");
  expect(hi.text).toMatch(/नमस्ते/);
  expect(hi.text).not.toMatch(/[a-z]/i);
  expect(generate.mock.calls[0][0].system).toContain("Hindi");
  expect(generate.mock.calls[0][0].messages.at(-1)).toMatchObject({ text: "नमस्ते" });
  step("आपका order has been accepted!");
  const mixed = await say("कुछ अच्छा खाना है");
  expect(mixed.text).not.toMatch(/[a-z]|स्वीकार/i);
  step("What would you like to eat?");
  expect((await say("Please speak English", null, "en-IN")).text).toBe("What would you like to eat?");
  expect(generate).toHaveBeenCalledTimes(3);
  expect((await post({ message: "Hello", reply_language: "arbitrary instruction" })).statusCode).toBe(400);
});
it("uses the exact preview amounts, requires both approvals and returns a grounded Hindi receipt", async () => {
  const {say, post, user} = await customer();
  step("", {id:"add",name:"add_to_cart",args:{dish_id:"D0001",quantity:6}});
  step("", {id:"view",name:"preview_order",args:{}});
  step("आपका ऑर्डर स्वीकार कर लिया गया है।");
  const review = await say("मुझे छह मैसूर मसाला डोसे चाहिए");
  expect(review.short).toMatch(/पुष्टि/);
  expect(review.text).toMatch(/मैसूर मसाला डोसा/);
  expect(review.text).toMatch(/₹2,?058/);
  expect(review.text).not.toMatch(/स्वीकार|confirmation_id/);
  expect((await post({message:"हाँ",reply_language:"hi-IN",conversation_id:review.conversation_id,voice_preview_turn:1})).statusCode).toBe(409);
  const large = await say("Yes", 1);
  expect(large.text).toMatch(/दोबारा|एक बार और/);
  expect(large.events.find(e => e.type === "preview")).toMatchObject({big_order_step:true,preview_turn:2});
  expect(await s.orders.list(user)).toHaveLength(0);
  const receipt = await say("Yes", 2);
  const orders = await s.orders.list(user);
  expect(orders).toHaveLength(1);
  expect(receipt.text).toContain(orders[0].order_id);
  expect(receipt.text).toMatch(/दर्ज/);
  expect(generate).toHaveBeenCalledTimes(3);
});
it("looks up both owned orders in Hindi without guessing or running the model", async () => {
  const {say,user} = await customer();
  const placed = [];
  for (const dish_id of ["D0001","D0005"]) {
    await s.orders.addToCart(user,{dish_id,quantity:1});
    const {confirmation_id} = await s.orders.preview(user);
    placed.push(await s.orders.place(user,{confirmation_id}));
    clock.advanceMinutes(1);
  }
  const both = await say("मेरे दोनों ऑर्डर का स्टेटस बताओ।");
  expect(both.events.filter(e => e.type==="order").map(e => e.order.order_id)).toEqual(placed.map(o => o.order_id));
  expect(both.text).toMatch(/स्वीकार/);
  expect(both.text).toContain("मिनट");
  expect(both.text.replace(/[a-f\d-]{36}/gi,"")).not.toMatch(/[a-z]/i);
  const prev = await say("पिछला ऑर्डर कहाँ है?");
  expect(prev.text).toContain(placed[0].order_id);
  expect(prev.text).not.toContain(placed[1].order_id);
  expect(generate).not.toHaveBeenCalled();
});

it("speaks a verified menu and cart in Hindi even if the provider uses mixed language", async () => {
  const {say, user} = await customer();
  step("", {id:"menu",name:"get_menu",args:{restaurant_id:"R001"}});
  step("यहाँ कुछ options हैं।");
  const menu = await say("चाट हब का मेन्यू दिखाओ");
  expect(menu.text).toContain("मैसूर मसाला डोसा");
  expect(menu.text).toContain("₹343");
  expect(menu.text).not.toMatch(/[a-z]/i);
  await s.orders.addToCart(user, { dish_id:"D0010", quantity:2 });
  step("", {id:"cart",name:"view_cart",args:{}});
  step("आपकी टोकरी में कुछ नहीं है।");
  const cart = await say("मेरी टोकरी में क्या है?");
  expect(cart.text).toMatch(/2 × नींबू चावल/);
  expect(cart.text).toContain("₹456");
  expect(cart.text).not.toMatch(/[a-z]/i);
  expect(await s.orders.list(user)).toHaveLength(0);
});
it("builds a Hindi recommendation from a successful search without adding a dish", async () => {
  const {say, user} = await customer();
  step("", {id:"search",name:"search_restaurants",args:{dish:"Lemon Rice"}});
  step("I found some matches.");
  const result = await say("नींबू चावल कहाँ मिलेंगे?");
  expect(result.text).toContain("नींबू चावल");
  expect(result.text).toMatch(/₹\d+/);
  expect(result.text).toContain("मिनट");
  expect(result.text).not.toMatch(/[a-z]/i);
  expect((await s.orders.viewCart(user)).items).toHaveLength(0);
});
it("preserves the allergy block, returns Hindi and never relays a made-up price or claim", async () => {
  const {say, user} = await customer();
  await s.orders.addToCart(user, {dish_id:"D0001",quantity:1});
  step("", {id:"preview",name:"preview_order",args:{}});
  step("आपका ऑर्डर ₹100 में पक्का हो गया है।");
  const answer = await say("I have an allergy");
  expect(answer.text).toContain("एलर्जी");
  expect(answer.text).not.toMatch(/100|पक्का/);
  expect(answer.events.some(e => e.type==="preview" || e.type==="order")).toBe(false);
  expect(await s.orders.list(user)).toHaveLength(0);
});
it("does not use the language hint to authorize tracking or cancellation", async () => {
  const {say, user} = await customer();
  await s.orders.addToCart(user,{dish_id:"D0001",quantity:1});
  const {confirmation_id}=await s.orders.preview(user);
  const order=await s.orders.place(user,{confirmation_id});
  step("", {id:"cancel",name:"cancel_order",args:{order_id:order.order_id}});
  step("ऑर्डर रद्द कर दिया गया।");
  const response = await say("नमस्ते");
  expect(response.text).not.toContain("रद्द कर दिया");
  expect((await s.orders.list(user))[0].status).toBe("placed");
});

it("gives no status for an empty account and resolves a single order without a model call", async () => {
  const {say, user} = await customer();
  expect((await say("मेरा ऑर्डर कहाँ है?")).text).toMatch(/कोई ऑर्डर नहीं/);
  await s.orders.addToCart(user,{dish_id:"D0001",quantity:1});
  const {confirmation_id}=await s.orders.preview(user);
  const placed = await s.orders.place(user,{confirmation_id});
  const status = await say("Mera order kahan hai?");
  expect(status.text).toContain(placed.order_id);
  expect(status.text).toContain("स्वीकृति बाकी");
  expect(generate).not.toHaveBeenCalled();
});

it("recognizes the spoken status variants and keeps qualifiers out of general tracking", async () => {
  const { hindiTracking } = await import("../src/agent/hindiVoice.ts");
  expect(hindiTracking("Mera order kaha hai?")).toBe("general");
  expect(hindiTracking("मेरे दोनों आर्डर की स्थिति बताइए।")).toBe("both");
  expect(hindiTracking("मेरे पिछले ऑर्डर का स्टेटस भी बताओ")).toBe(1);
  expect(hindiTracking("मेरे ऑर्डर का स्टेटस क्या है?")).toBe("general");
  for (const text of ["मेरा ऑर्डर रद्द करो", "मेरे ऑर्डर की स्थिति मत बताओ", "मेरा ऑर्डर कहाँ है और उसे रद्द करो",
    "ऑर्डर 123 की स्थिति बताओ", "मेरा कूपन कहाँ है?", "हाँ"]) {
    expect(hindiTracking(text)).toBeNull();
  }
});

it("can pronounce every current dish and restaurant name in Devanagari", async () => {
  const { hindiName } = await import("../../shared/hindi.ts");
  const {rows} = await pool.query("select distinct name from dishes union select name from restaurants");
  expect(rows.length).toBeGreaterThan(120);
  expect(rows.filter(row => /[a-z]/i.test(hindiName(row.name)))).toEqual([]);
});
