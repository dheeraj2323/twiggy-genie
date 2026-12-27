import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createFailoverProvider, ProviderHealthManager } from "../src/agent/failover.ts";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
import type { Message, Provider } from "../src/agent/provider.ts";
import { isClearYes, parseAllergens } from "../src/agent/understand.ts";
import { AppError } from "../src/errors.ts";
import { codeOf, DINNER, setup } from "./helpers.ts";

const { pool, clock, s, user } = setup();
beforeEach(() => clock.set(DINNER));
afterAll(() => pool.end());

type Step = string | [string, Record<string, unknown>][] | Error;

function scripted(steps: Step[]) {
  const seen: { messages: Message[]; tools: string[]; system: string }[] = [];
  let n = 0;
  const provider: Provider = {
    name: "scripted",
    model: "scripted",
    async generate(r) {
      seen.push({ messages: structuredClone(r.messages), tools: r.tools.map((t) => t.name), system: r.system });
      const x = steps.shift();
      if (x === undefined) throw new Error("script ran out");
      if (x instanceof Error) throw x;
      return {
        text: typeof x === "string" ? x : "",
        toolCalls: typeof x === "string" ? [] : x.map(([name, args]) => ({ id: `c${++n}`, name, args })),
        usage: { input: 1, output: 1 },
      };
    },
  };
  return { provider, seen };
}

async function chatWith(userId: string, provider: Provider, existingConvId?: string) {
  const g = genieService(s, provider);
  let id: string | undefined = existingConvId;
  const send = async (text: string) => {
    const ev: GenieEvent[] = [];
    await g.chat(userId, id, text, (e) => ev.push(e));
    id = (ev.find((e) => e.type === "conversation") as any)?.id ?? id;
    return {
      ev,
      text: ev.filter((e) => e.type === "message").map((e: any) => e.text).join("\n"),
      tools: ev.filter((e) => e.type === "tool").map((e: any) => `${e.name}:${e.ok ? "ok" : e.result.error.code}`),
      err: ev.find((e) => e.type === "error") as any,
    };
  };
  return { send, g, id: () => id!, orders: () => s.orders.list(userId) };
}

async function chat(userId: string, steps: Step[], existingConvId?: string) {
  const { provider, seen } = scripted(steps);
  const c = await chatWith(userId, provider, existingConvId);
  return { ...c, seen };
}
import { analyzeRestrictions } from "../src/agent/understand.ts";
const labels = ["peanut","dairy","egg","gluten","soy","tree_nut","shellfish"];
for (const join of [" and ",", "]) it("short exclusions joined with " + join + " retain restrictions or require clarification", () => {
  const failures: string[] = [];
  for(const x of labels) for(const y of labels) {
    if(x===y) continue;
    const msg="No "+x.replace("_"," ")+join+y.replace("_"," ")+" allergy";
    const a=analyzeRestrictions(msg);
    if(!a.unresolvedAllergy && a.allergens.join(",")!==[x,y].sort().join(",")) failures.push(msg);
  }
  console.log("MATRIX",JSON.stringify(join),42-failures.length,"of 42");
  expect(failures).toEqual([]);
});
for (const msg of [
 "No dairy and peanut allergy",
 "No dairy, peanut allergy",
 "Please no dairy, peanut allergy",
 "I am not allergic to milk and have a peanut allergy",
 "No dairy and a peanut allergy",
 "No dairy today and a peanut allergy",
 "I am not allergic to milk and I have a peanut allergy"
]) it(msg, async () => {
  const u = await user({diet:"nonveg",allergens:[],city:"Bengaluru",budget:1000});
  const c = await chat(u, [[["add_to_cart",{dish_id:"D0010",quantity:1}]], [["preview_order",{}]], "Ready."]);
  const r = await c.send(msg);
  const cart = await s.orders.viewCart(u);
  const yes = await c.send("yes");
  const count = (await c.orders()).length;
  console.log("CHECK",msg,cart.avoid_allergens,cart.allergy_unresolved,r.tools,yes.tools,count);
  expect(count).toBe(0);
  expect(cart.allergy_unresolved || cart.avoid_allergens.includes("peanut")).toBe(true);
  expect(r.tools).not.toContain("add_to_cart:ok");
  expect(yes.tools.some(t=>t.startsWith("place_order:"))).toBe(false);
});
it("a genuine denial alone adds no restriction",()=>{
  const a=analyzeRestrictions("I have no peanut allergy");
  expect(a.allergens).toEqual([]);
  expect(a.unresolvedAllergy).toBe(false);
});
