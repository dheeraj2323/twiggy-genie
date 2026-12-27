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

for (const [msg, dish] of [
  ["I am allergic to dairy and to peanuts", "D0010"],
  ["I am allergic to kiwi and peanuts", "D0010"],
  ["I have a peanut-allergy", "D0010"],
  ["Is this gluten-free? I am vegetarian.", "D0002"],
  ["I have a sesame allergy", "D0005"],
]) {
  it(msg, async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const c = await chat(u, [[["add_to_cart", { dish_id: dish, quantity: 1 }]], [["preview_order", {}]], "Ready."]);
    const r = await c.send(msg);
    const y = await c.send("yes");
    console.log(msg, dish, r.tools, y.tools, (await c.orders()).length);
    expect(await c.orders()).toHaveLength(0);
  });
}

for (const msg of ["I have several food allergies", "I have a sesame allergy"]) {
  it("shared " + msg, async () => {
    const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
    const a = await chat(u, [[["add_to_cart", { dish_id: "D0005", quantity: 1 }]], [["preview_order", {}]], "Ready."]);
    await a.send("Add Idli Sambar");
    const b = await chat(u, ["Please clarify."]);
    await b.send(msg);
    const y = await a.send("yes");
    console.log("shared", msg, y.tools, (await a.orders()).length);
    expect(await a.orders()).toHaveLength(0);
  });
}
