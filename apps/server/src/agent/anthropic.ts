import Anthropic from "@anthropic-ai/sdk";
import { providerError, type Message, type Provider } from "./provider.ts";

export function toAnthropic(messages: Message[], model?: string): any[] {
  return messages.map((m) => {
    if (m.role === "user") return { role: "user", content: m.text };
    if (m.role === "tool") return { role: "user", content: m.results.map((r) => ({ type: "tool_result", tool_use_id: r.callId, is_error: !r.ok, content: JSON.stringify(r.result) })) };
    if (m.raw?.provider === "anthropic" && (!m.raw.model || !model || m.raw.model === model)) return { role: "assistant", content: m.raw.data };
    return { role: "assistant", content: [...(m.text ? [{ type: "text", text: m.text }] : []), ...m.toolCalls.map((t) => ({ type: "tool_use", id: t.id, name: t.name, input: t.args }))] };
  });
}
export function anthropicProvider(
  apiKey: string,
  model: string,
  client?: Pick<Anthropic, "messages">,
  opts: { maxRetries?: number } = {},
): Provider {
  const sdk = client ?? new Anthropic({ apiKey, maxRetries: opts.maxRetries ?? 2, timeout: 60_000 });
  return {
    name: "anthropic", model,
    async generate({ system, messages, tools, signal }) {
      try {
        const r: any = await sdk.messages.create({ model, max_tokens: 4096, system, messages: toAnthropic(messages, model), ...(tools.length ? { tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })) } : {}) }, { signal, timeout: 10_000 });
        if (r.stop_reason === "refusal") {
          throw Object.assign(new Error("Anthropic safety refusal"), { stop_reason: "refusal" });
        }
        return {
          text: r.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("").trim(),
          toolCalls: r.content.filter((b: any) => b.type === "tool_use").map((b: any) => ({ id: b.id, name: b.name, args: b.input })),
          raw: r.content.length ? { provider: "anthropic", model, data: r.content } : undefined,
          usage: { input: r.usage.input_tokens, output: r.usage.output_tokens },
        };
      } catch (e) { throw providerError("anthropic", e); }
    },
  };
}
