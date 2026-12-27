import { afterEach, expect, it, vi } from "vitest";
import { chat, type Event } from "../src/api.ts";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
const answer = 'data: {"type":"message","text":"₹231"}';
const end = 'data: {"type":"done"}';
function stub(body: string | ReadableStream<Uint8Array>) {
  const fetch = vi.fn().mockResolvedValue(new Response(body));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

it("accepts split CRLF and UTF-8, finishes at done without waiting for the socket", async () => {
  const bytes = new TextEncoder().encode(answer + "\r\n\r\n" + end + "\r\n\r\n");
  const cancel = vi.fn();
  stub(new ReadableStream({ start(c) { for (const b of bytes) c.enqueue(Uint8Array.of(b)); }, cancel }));
  const events: Event[] = [];
  await chat("status", null, (e) => events.push(e));
  expect(events).toEqual([{ type: "message", text: "₹231" }, { type: "done" }]);
  await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
});
it("handles a complete final event without an extra trailing newline", async () => {
  const emit = vi.fn();
  stub(answer + "\n\n" + end);
  await chat("status", null, emit);
  expect(emit).toHaveBeenLastCalledWith({ type: "done" });
});
it.each(["", end, "data: {}\n\n" + end, 'data: {"type":"message","text":"  "}\n\n' + end,
  'data: {"type":"tool","name":"place_order"}\n\n', answer + "\n\n", "data: {broken\n\n" + end,
  'data: {"type":"preview","preview":{},"preview_turn":1}\n\n',
  'data: {"type":"order","order":{"order_id":"existing"}}\n\n',
])("rejects empty or partial reply %s and never replays the request", async (body) => {
  const emit = vi.fn();
  const fetch = stub(body);
  await expect(chat("Yes", null, emit, { voice_preview_turn: 1 })).rejects.toMatchObject({ code: "CHAT_INCOMPLETE" });
  expect(emit).not.toHaveBeenCalledWith({ type: "done" });
  expect(fetch).toHaveBeenCalledTimes(1);
});
it.each(["connection", "stream"])("aborts a stalled %s and ignores late output", async (stage) => {
  vi.useFakeTimers();
  const emit = vi.fn();
  let resolve!: (r: Response) => void;
  const fetch = stage === "stream" ? stub(new ReadableStream()) :
    vi.fn().mockReturnValue(new Promise<Response>((r) => { resolve = r; }));
  vi.stubGlobal("fetch", fetch);
  const check = expect(chat("Yes", "abc", emit, { voice_preview_turn: 3 })).rejects.toMatchObject({ code: "CHAT_TIMEOUT" });
  await vi.advanceTimersByTimeAsync(40_000);
  await check;
  expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
  if (stage === "connection") resolve(new Response(answer + "\n\n" + end));
  await vi.advanceTimersByTimeAsync(1);
  expect(emit).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(1);
});
