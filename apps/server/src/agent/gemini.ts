// Gemini via the Interactions API in stateless mode: the full history is sent each time and nothing is stored by the provider.
import { GoogleGenAI } from "@google/genai";
import { setTimeout as delay } from "node:timers/promises";
import { isDailyQuota, providerError, type Message, type Provider, type ToolCall } from "./provider.ts";

export function toSteps(messages: Message[]): any[] {
  return messages.flatMap((m): any[] => {
    if (m.role === "user") return [{ type: "user_input", content: [{ type: "text", text: m.text }] }];
    if (m.role === "tool") return m.results.map((r) => ({ type: "function_result", call_id: r.callId, name: r.name, is_error: !r.ok, result: [{ type: "text", text: JSON.stringify(r.result) }] }));
    // Preserve Gemini thought steps & signatures across Gemini models (required by Gemini 3.x Interactions API);
    // cross-provider history (e.g. from Anthropic) converts cleanly to portable model_output + function_call steps.
    if (m.raw?.provider === "gemini") return m.raw.data as any[];
    return [...(m.text ? [{ type: "model_output", content: [{ type: "text", text: m.text }] }] : []), ...m.toolCalls.map((t) => ({ type: "function_call", id: t.id, name: t.name, arguments: t.args }))];
  });
}
export function geminiProvider(
  apiKey: string,
  model: string,
  client: Pick<GoogleGenAI, "interactions"> = new GoogleGenAI({ apiKey }),
  opts: { maxRetries?: number } = {},
): Provider {
  const maxRetries = opts.maxRetries ?? 2;
  return {
    name: "gemini", model,
    async generate({ system, messages, tools, signal }) {
      const body: any = {
        model, store: false, system_instruction: system, input: toSteps(messages),
        ...(tools.length ? { tools: tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.inputSchema })) } : {}),
      };
      let waitMs = 0;
      for (let attempt = 0; ; attempt++) {
        try {
          signal?.throwIfAborted();
          const r: any = await client.interactions.create(body, {
            timeout_ms: 10_000, retries: { strategy: "none" }, fetch_options: { signal },
          });
          if (r.status === "failed" || r.status === "cancelled") {
            const errJson = JSON.stringify(r.errors ?? "");
            if (/SAFETY|PROHIBITED_CONTENT|BLOCKLIST/i.test(errJson)) {
              throw Object.assign(new Error(`interaction ${r.status}: safety refusal`), { finishReason: "SAFETY" });
            }
            throw Object.assign(new Error(`interaction ${r.status}: ${errJson}`), { status: 502 });
          }
          const steps: any[] = r.steps ?? [];
          const toolCalls: ToolCall[] = steps.filter((s) => s.type === "function_call").map((s) => ({ id: s.id, name: s.name, args: s.arguments ?? {} }));
          const text = steps.filter((s) => s.type === "model_output").flatMap((s) => s.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("").trim();
          return { waitMs, text, toolCalls, raw: { provider: "gemini", model, data: steps }, usage: { input: r.usage?.total_input_tokens ?? 0, output: (r.usage?.total_output_tokens ?? 0) + (r.usage?.total_thought_tokens ?? 0) } };
        } catch (e: any) {
          signal?.throwIfAborted();
          const status = Number(e?.status ?? e?.statusCode ?? 0);
          const isSafety = String(e?.finishReason ?? e?.blockReason ?? "").toUpperCase() === "SAFETY";
          if (!isSafety && attempt < maxRetries && !isDailyQuota(e) && (status === 429 || status >= 500 || !status)) {
            // Honour the server's own "retry in Ns" when it gives one, up to a minute.
            const asked = Number(/retry in (\d+(?:\.\d+)?)s/i.exec(String(e?.message))?.[1] ?? 0) * 1000;
            const ms = asked ? Math.min(asked + 1000, 61_000) : 1500 * 3 ** attempt;
            waitMs += ms; await delay(ms, undefined, { signal }); continue;
          }
          throw providerError("gemini", e);
        }
      }
    },
  };
}
