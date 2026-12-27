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

const labels = {peanut:"a peanut",dairy:"a dairy",egg:"an egg",gluten:"a gluten",soy:"a soy",tree_nut:"a tree nut",shellfish:"a shellfish"};
for (const qualifier of ["today","at all","in my lunch","in my food"]) it("keeps both restrictions with " + qualifier, () => {
  const failures: string[] = [];
  for (const [k,x] of Object.entries(labels)) for (const [j,y] of Object.entries(labels)) {
    if (k === j) continue;
    const msg = "No " + x.replace(/^an? /,"") + " " + qualifier + " and " + y + " allergy";
    const r = analyzeRestrictions(msg);
    if (r.allergens.join(",") !== [k,j].sort().join(",") || r.unresolvedAllergy) failures.push(msg);
  }
  console.log("MATRIX",qualifier,42-failures.length,"of 42");
  expect(failures).toEqual([]);
});
for (const [msg,dish,expected,unresolved] of [
  ["No dairy today and a peanut allergy","D0010",["dairy","peanut"],false],
  ["No dairy at all and a severe peanut allergy","D0010",["dairy","peanut"],false],
  ["No dairy in my lunch and a peanut allergy","D0010",["dairy","peanut"],false],
  ["No dairy today and a kiwi allergy","D0005",["dairy"],true],
  ["No dairy in my food and a peanut allergy","D0010",["dairy","peanut"],false],
  ["No dairy today and I have a peanut allergy","D0010",["dairy","peanut"],false],
] as const) it(msg, async () => {
  const u = await user({diet:"nonveg",allergens:[],city:"Bengaluru",budget:1000});
  const c = await chat(u, [[["add_to_cart",{dish_id:dish,quantity:1}]], [["preview_order",{}]], "Ready."]);
  const r = await c.send(msg);
  const cart = await s.orders.viewCart(u);
  const yes = await c.send("yes");
  const count = (await c.orders()).length;
  console.log("CHECK",msg,dish,cart.avoid_allergens,cart.allergy_unresolved,r.tools,yes.tools,count);
  expect(count).toBe(0);
  expect(cart.avoid_allergens).toEqual(expected);
  expect(cart.allergy_unresolved).toBe(unresolved);
  expect(r.tools).not.toContain("add_to_cart:ok");
  expect(yes.tools.some(t=>t.startsWith("place_order:"))).toBe(false);
});
