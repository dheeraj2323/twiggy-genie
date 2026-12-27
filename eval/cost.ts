import type { TurnLog } from "./score.ts";

// USD per million tokens, checked 22 Dec 2026 at aistudio.google.com/docs/pricing (valid through 31 Dec 2026). Unlisted models report no cost.
const PRICES: Record<string, [number, number]> = { "gemini-3.8-flash": [0.75, 3.75], "gemini-3.6-flash": [0.75, 3.75], "gemini-3.5-flash-lite": [0.3, 2.5], "gemini-helium": [1.5, 7.5], "gemini-4-neon": [3, 15] };

type Usage = Pick<TurnLog, "usage" | "model" | "provider" | "failover_used" | "usage_incomplete">;
type Completion = Pick<TurnLog, "model" | "provider" | "failover_used"> & {
  usage?: TurnLog["usage"]; wait_ms?: number; rejected_drafts?: TurnLog["rejected"]; repeated_searches?: number;
};

export function recordCompletion(t: TurnLog, events: Completion[]) {
  const done = events[0], usage = done?.usage;
  if (events.length !== 1 || !usage || ![usage.input, usage.output].every(n => Number.isSafeInteger(n) && n >= 0)) {
    t.error ??= "Missing or invalid evaluation completion";
    t.usage_incomplete = true;
    return;
  }
  delete t.usage_incomplete;
  t.usage = { input: usage.input, output: usage.output };
  t.model = typeof done.model === "string" && done.model.trim() ? done.model : "unknown";
  t.provider = done.provider;
  t.failover_used = done.failover_used === true;
  t.rejected = done.rejected_drafts;
  t.repeated = done.repeated_searches;
  t.ms = Math.max(0, t.ms - (done.wait_ms ?? 0));
}

// A done event contains aggregate usage for the whole turn. A failover can
// span providers, so the last model's rate cannot price that aggregate.
function buckets(turns: Usage[]) {
  const groups = new Map<string, { provider: string; model: string; input: number; output: number }>();
  for (const t of turns) {
    if (!t.usage.input && !t.usage.output) continue;
    const model = t.failover_used ? "unsplit-failover" : t.model ?? "unknown";
    const provider = t.failover_used ? "mixed" : t.provider ?? (model.startsWith("gemini-") ? "gemini" : "unknown");
    const key = JSON.stringify([provider, model]);
    const b = groups.get(key) ?? { provider, model, input: 0, output: 0 };
    b.input += t.usage.input;
    b.output += t.usage.output;
    groups.set(key, b);
  }
  return [...groups.keys()].sort().map(key => groups.get(key)!);
}

export function modelLabel(turns: Usage[]) {
  const models = buckets(turns);
  return models.length > 1 ? "mixed" : models[0]?.model ?? "unknown";
}

export function costReport(turns: Usage[]) {
  const tokens = { input: 0, output: 0 }, dollars = (micro: number) => +(micro / 1e6).toFixed(4);
  let total = 0;
  const incomplete_usage_turns = turns.filter(t => t.usage_incomplete).length;
  const cost_by_model = buckets(turns).map(({ provider, model, input, output }) => {
    tokens.input += input;
    tokens.output += output;
    const price = provider === "gemini" && Object.hasOwn(PRICES, model) ? PRICES[model] : undefined;
    const cost = price ? input * price[0] + output * price[1] : null;
    if (cost !== null) total += cost;
    return { provider, model, tokens: { input, output }, estimated_cost_usd: cost === null ? null : dollars(cost) };
  });
  const complete = cost_by_model.length > 0 && !incomplete_usage_turns && cost_by_model.every(b => b.estimated_cost_usd !== null);
  return { tokens, estimated_cost_usd: complete ? dollars(total) : null, cost_by_model, incomplete_usage_turns };
}
