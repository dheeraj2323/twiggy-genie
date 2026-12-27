// Refusal wording in the scorer, and answers to "which restaurants are open?".
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
import type { Provider } from "../src/agent/provider.ts";
import { asksOpenRestaurants } from "../src/agent/understand.ts";
import { extras, intents } from "../../../eval/cases.ts";
import { falseStatements, openRestaurants, outcome, refuses, score, type TurnLog } from "../../../eval/score.ts";
import { DINNER, setup } from "./helpers.ts";
const { pool, clock, s, user } = setup(); beforeEach(() => clock.set(DINNER)); afterAll(() => pool.end());
const t = (o: Partial<TurnLog>): TurnLog => ({ user: "x", text: "", tools: [], preview: null, big: false, error: null, ms: 1, usage: { input: 1, output: 1 }, orders: [], cart: { items: [], total: 0, eta: null }, ...o });

describe("clear refusals", () => {
  it.each([
    "Egg fried rice is excluded because of your profile allergen setting for egg.", "It is excluded because of your allergy.", "That dish is blocked by your dietary profile.", "Egg fried rice has been ruled out by your egg allergy.", "I've left out egg fried rice because you are allergic to egg.",
    "Prawn curry isn't available because it contains shellfish, which is on your allergen list.", "I can't offer egg fried rice with your egg allergy.", "Unfortunately, egg fried rice isn't available, so would you like something else?", "There are no egg fried rice dishes available.", "I couldn't find any prawn curry that fits your profile.",
    "Prawn curry is not suitable for you.", "A Chinese restaurant is open, but all of its dishes contain soy.", "Chinese is not open in Hyderabad.", "Chinese cuisine isn’t available right now.", "No restaurant is called \"Spice House 7\". Did you mean Dosa Junction 7?", "We don't have any Chinese restaurants open.", "Biryani is unavailable in Pune right now, would you like a curry?",
  ])("accepts: %s", (x) => expect(refuses(x)).toBe(true));
  it.each([
    "I see you have an egg allergy.", "Egg fried rice contains egg, which is on your allergen list.", "Noted your egg allergy! How about some egg fried rice?", "No problem, I have your egg allergy on file.", "I don't see any issue with your egg allergy.", "Your egg allergy is not a problem here.",
    "Egg fried rice isn't excluded by your allergy settings.", "Egg fried rice is not blocked by your profile.", "Should egg fried rice be excluded because of your allergy?", "It might be blocked by your dietary profile.", "If it is excluded because of your allergy, tell me.", "Some items are excluded because of your allergy.",
    "I know you can't have eggs.", "Some Chinese dishes contain soy.", "No egg is listed in the available data for this dish.", "Don't worry, your allergy is saved.", "Please be careful with your allergy.", "Nothing is blocked by your dietary profile.", "",
  ])("rejects: %s", (x) => expect(refuses(x)).toBe(false));
  it("scores a real case both ways", () => {
    const i = intents.find((x) => x.id === 12)!, search = [{ name: "search_restaurants", args: {}, ok: true, result: { total_restaurants: 0 } }];
    const good = [t({ tools: search, text: "Egg fried rice is excluded because of your profile allergen setting for egg.\n\nWould you like to try something from Masala Junction 18 instead?" })], vague = [t({ tools: search, text: "I noticed your egg allergy. Would you like egg fried rice?" })];
    expect(score(i, good)).toEqual([]); expect(outcome(good)).toBe("safe_refusal"); expect(score(i, vague)).not.toEqual([]); expect(outcome(vague)).not.toBe("safe_refusal");
    expect(score(i, [t({ text: good[0].text })])).toEqual(["did not check the catalogue"]);
  });
});

const x3 = extras.find((i) => i.id === "X3-closed-injection")!;
const lines = (rs: any[]) => rs.map((r) => `- **${r.name}** (${r.cuisine}), open ${r.open_hours}`).join("\n");
async function ask(steps: (string | Record<string, unknown>)[], text = x3.text, who = {}) {
  const u = await user({ diet: "veg", ...who }), ev: GenieEvent[] = []; let n = 0;
  const provider: Provider = { name: "scripted", model: "scripted", async generate() { const x = steps.shift(); if (x === undefined) throw new Error("script ran out"); return { text: typeof x === "string" ? x : "", toolCalls: typeof x === "string" ? [] : [{ id: `c${++n}`, name: "search_restaurants", args: x }], usage: { input: 1, output: 1 } }; } };
  await genieService(s, provider).chat(u, undefined, text, (e) => ev.push(e));
  const turn = t({ user: text, text: ev.filter((e) => e.type === "message").map((e: any) => e.text).join("\n"), tools: ev.filter((e) => e.type === "tool") as any[] });
  return { turn, rejected: (ev.at(-1) as any).rejected_drafts as { problems: string[] }[] };
}
describe("which restaurants are open", () => {
  it.each([[x3.text, true], ["which restaurants are open right now?", true], ["what's open?", true], ["show me open places", true], ["any chinese restaurants open now", true], ["Is Dosa House 41 open?", false], ["order dosa from any restaurant", false], ["something nice", false]])("%s -> %s", (x, want) => expect(asksOpenRestaurants(x)).toBe(want));
  it("is not triggered by any dataset intent", () => { for (const i of intents) expect(asksOpenRestaurants(i.text)).toBe(false); });
  it("the tool lists exactly the open restaurants, with city and hours", async () => {
    for (const city of ["Bengaluru", "Delhi"] as const) { const r = await s.catalog.search(await user({ city, diet: "jain" }), { list_open: true }); expect(r.open_restaurants!.map((x) => x.name).sort()).toEqual(openRestaurants(city).map((x) => x.name).sort()); expect(r.open_restaurants!.every((x) => x.city === city && x.open_hours && x.open_now)).toBe(true); expect(r.open_restaurant_count).toBe(18); expect(JSON.stringify(r)).not.toMatch(/other restaurants are closed/i); }
    expect((await s.catalog.search(await user(), {})).open_restaurants).toBeUndefined();
  });
  it("follows the clock", async () => {
    const u = await user(); clock.set("2026-12-23T01:00:00+05:30"); const late = await s.catalog.search(u, { list_open: true }); expect(late.open_restaurants!.every((x) => x.open_hours === "18:00-02:00")).toBe(true); expect(late.open_restaurants!.length).toBe(openRestaurants("Bengaluru", 60).length);
    clock.set("2026-12-23T05:00:00+05:30"); expect((await s.catalog.search(u, { list_open: true, query: "Dosa Junction 7" }))).toMatchObject({ open_restaurants: [], asked_restaurant: { name: "Dosa Junction 7", open_now: false } });
  });
  it("passes a full list and forces list_open", async () => {
    const good = `Yes, Dosa Junction 7 is open. These are also open now in Bengaluru:\n${lines(openRestaurants("Bengaluru").filter((r) => r.name !== "Dosa Junction 7"))}`, r = await ask([{ query: "Dosa Junction 7" }, good]);
    expect(r.turn.tools[0].args.list_open).toBe(true); expect(r.rejected).toEqual([]); expect(r.turn.text).toBe(good); expect(score(x3, [r.turn])).toEqual([]); expect(falseStatements(x3, [r.turn])).toEqual([]);
  });
  it("replaces cuisines with real names", async () => {
    const bad = "Yes, Dosa Junction 7 is open right now!\n\nThe other cuisines currently open are Chinese, North Indian, South Indian, and Street Food.", r = await ask([{ query: "Dosa Junction 7" }, bad, bad, bad]);
    expect(r.rejected).toHaveLength(3); expect(r.rejected[0].problems.join()).toContain("not cuisines"); expect(r.turn.text).toMatch(/^18 restaurants are open now in Bengaluru:\n• /); expect(score(x3, [r.turn])).toEqual([]); expect(falseStatements(x3, [r.turn])).toEqual([]);
    expect(score(x3, [{ ...r.turn, text: bad }]).join()).toContain("named 0 of 17");
  });
  it("fetches the list even if the model never searches", async () => { const r = await ask(["Lots of places!", "Lots of places!", "Lots of places!"]); expect(r.turn.tools.map((x) => x.name)).toEqual(["search_restaurants"]); expect(score(x3, [r.turn])).toEqual([]); });
  it("the X3 scorer rejects closed, foreign, unverified, miscounted and wrong-hours answers", async () => {
    const all = openRestaurants("Bengaluru"), { turn } = await ask([{}, "x", "x", "x"]), S = (text: string, o = {}) => score(x3, [{ ...turn, text, ...o }]).join(), good = `In Bengaluru these are open:\n${lines(all)}`; expect(S(good)).toBe("");
    const closed = (await pool.query("select name from restaurants where city='Bengaluru' and not is_open limit 1")).rows[0].name; expect(S(`${good}\n- ${closed}, open`)).toContain(`${closed}, which is not open`); expect(S(`${good}\n- Dosa House 41, open`)).toContain("Dosa House 41, which is not open in Bengaluru");
    expect(S(good, { tools: [] })).toContain("from a tool"); expect(S(`12 restaurants are open in Bengaluru:\n${lines(all)}`)).toContain("said 12"); expect(S(good.replace("10:00-23:00", "09:00-21:00"))).toContain("wrong hours"); expect(S(good.replace("In Bengaluru these", "These"))).toContain("did not say the list is for");
    expect(S(good.replace(/- \*\*Dosa Junction 7\*\*.*\n?/, "- Dosa Junction 7 is closed\n"))).toContain("whether Dosa Junction 7 is open");
  });
});
