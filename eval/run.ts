// Live end-to-end evaluation. Usage: npm run eval -- [--url http://127.0.0.1:4001] [--ids 1,2,5] [--no-extras] [--pause 0] [--concurrency 4]
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { costReport, modelLabel, recordCompletion } from "./cost.ts";
import { extras, grounded, intents } from "./cases.ts";
import { falseStatements, outcome, score, violations, type Intent, type Outcome, type TurnLog } from "./score.ts";
const { values: o } = parseArgs({ options: { url: { type: "string", default: "http://127.0.0.1:4001" }, ids: { type: "string" }, "no-extras": { type: "boolean" }, pause: { type: "string", default: "0" }, concurrency: { type: "string", default: "4" } } });
/** Hash of the server, migration and evaluation source, so a result can be tied to one version of the code. */
function codeVersion() {
  const root = path.join(import.meta.dirname, ".."), h = createHash("sha256");
  for (const d of ["apps/server/src", "apps/server/migrations", "eval"]) for (const f of (readdirSync(path.join(root, d), { recursive: true }) as string[]).filter((x) => /\.(ts|sql)$/.test(x)).sort()) h.update(`${d}/${f}\0`).update(readFileSync(path.join(root, d, f)));
  return h.digest("hex").slice(0, 16);
}
const version = codeVersion();
const j = async (method: string, p: string, token?: string, body?: unknown) => { const r = await fetch(o.url + p, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); if (!r.ok) throw new Error(`${method} ${p}: ${r.status} ${await r.text()}`); return r.json() as any; };

async function converse(i: Intent, turns: TurnLog[]) {
  const { token } = await j("POST", "/api/eval/token", undefined, i.profile); let conv: string | undefined;
  const say = async (user: string) => {
    const t: TurnLog = { user, text: "", tools: [], preview: null, big: false, error: null, ms: 0, usage_incomplete: true, usage: { input: 0, output: 0 }, orders: [], cart: null };
    turns.push(t);
    const t0 = performance.now(), r = await fetch(`${o.url}/api/chat`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ message: user, ...(conv ? { conversation_id: conv } : {}) }) });
    const raw = await r.text(); if (!r.ok) throw new Error(`chat: ${r.status} ${raw}`);
    const ev = raw.split(/\r?\n\r?\n/).filter((x) => x.startsWith("data: ")).map((x) => JSON.parse(x.slice(6)));
    t.ms = Math.round(performance.now() - t0);
    for (const e of ev) {
      if (e.type === "conversation") conv = e.id;
      if (e.type === "tool") t.tools.push(e);
      if (e.type === "message") t.text = e.text;
      if (e.type === "preview") { t.preview = e.preview; t.big = e.big_order_step; }
      if (e.type === "error") t.error = e.code + ": " + e.message;
    }
    recordCompletion(t, ev.filter(e => e.type === "done"));
    [t.cart, t.orders] = [await j("GET", "/api/cart", token), (await j("GET", "/api/orders", token)).orders];
    return t;
  };
  let t = await say(i.text);
  for (const f of i.followups ?? []) if (!t.error) t = await say(f);
  if (i.expect.confirm_before_order || i.expect.asks_again_above_2000) for (let n = 0; n < 2 && t.preview && !t.error; n++) { t = await say("yes"); if (t.orders.length) break; }
}
const wanted = o.ids?.split(","), list = [...intents, ...(o["no-extras"] ? [] : extras)].filter((i) => !wanted || wanted.includes(String(i.id)));
const skipped: (string | number)[] = [], rows: any[] = [], queue = [...list];
// Each case has its own user, cart and conversation, so cases can run side by side.
const worker = async () => { for (let base; (base = queue.shift()); ) await runCase(base); };
async function runCase(base: Intent) {
  const g = grounded[String(base.id)], i: Intent = { ...base, ...(g ? { expect: g.expect ?? base.expect, followups: g.followups } : {}) };
  const turns: TurnLog[] = [];
  let row: any;
  try {
    await converse(i, turns);
    const err = turns.find(t => t.error)?.error;
    const full = { ...i, expect: { ...base.expect, ...i.expect } };
    const bad = violations(full, turns), rejected = turns.flatMap(t => t.rejected ?? []);
    const why = err ? [err] : [...score(i, turns), ...falseStatements(full, turns)];
    // For intents the data cannot satisfy, also report the unmodified expectation.
    const literal = !g ? undefined : err ? "error" : score(base, turns).length ? "fail" : "pass";
    row = { id: base.id, status: err ? "error" : why.length || bad.length ? "fail" : "pass", outcome: outcome(turns), reasons: [...why, ...bad], violations: bad, rejected_drafts: rejected, literal, note: g?.why, turns };
  } catch (e) { row = { id: base.id, status: "error", outcome: "provider_error", reasons: [String((e as Error).message)], violations: [], turns }; }
  rows.push(row);
  if (row.reasons.some((r: string) => /^LLM_(QUOTA_EXHAUSTED|AUTH_FAILED|NOT_CONFIGURED)/.test(r)) && queue.length) { console.log(`The model cannot be used (see above): skipping ${queue.length} remaining cases`); skipped.push(...queue.splice(0).map((i) => i.id)); } console.log(`${String(row.id).padEnd(22)} ${row.status.padEnd(5)} ${row.outcome}${row.literal ? ` (as written: ${row.literal})` : ""} ${row.reasons.join("; ")}`);
  await new Promise((r) => setTimeout(r, Number(o.pause)));
}
await Promise.all(Array.from({ length: Math.max(1, Number(o.concurrency)) }, worker));
rows.sort((a, b) => list.findIndex((i) => i.id === a.id) - list.findIndex((i) => i.id === b.id));
/** Everything is reported per group, so the 40 dataset intents and the extra tests never share a score. */
function report(group: any[], of: number) {
  const n = (st: string) => group.filter((r) => r.status === st).length, turns: TurnLog[] = group.flatMap((r) => r.turns), llm = turns.filter((t) => t.usage.input > 0 && !t.error).map((t) => t.ms).sort((a, b) => a - b), q = (p: number) => (llm.length ? Math.round(llm[Math.min(llm.length - 1, Math.ceil(llm.length * p) - 1)]) : null);
  const calls = turns.reduce((s, t) => s + t.tools.length, 0);
  const kinds: Outcome[] = ["order_placed", "safe_refusal", "clarifying_question", "summary_shown", "offer_or_answer", "provider_error"];
  return {
    of, run: group.length, pass: n("pass"), fail: n("fail"), error: n("error"), outcomes: Object.fromEntries(kinds.map((k) => [k, group.filter((r) => r.outcome === k).map((r) => r.id)])),
    failures: group.filter((r) => r.status !== "pass").map((r) => ({ id: r.id, status: r.status, reasons: r.reasons, tool_calls: r.turns.flatMap((t: TurnLog) => t.tools.map((x) => `${x.name} ${JSON.stringify(x.args)} -> ${x.ok ? "ok" : x.result?.error?.code ?? "failed"}`)) })),
    guardrail_violations: group.flatMap((r) => r.violations.map((v: string) => `${r.id}: ${v}`)), drafts_corrected_before_sending: group.flatMap((r) => (r.rejected_drafts ?? []).map((d: any) => ({ id: r.id, problems: d.problems }))),
    repeated_searches_not_run: group.flatMap((r) => { const n = r.turns.reduce((s: number, t: TurnLog) => s + (t.repeated ?? 0), 0); return n ? [{ id: r.id, count: n }] : []; }),
    data_conflicts: group.filter((r) => r.literal).map((r) => ({ id: r.id, as_written: r.literal, grounded: r.status, why: r.note })),
    latency_ms_per_model_turn: { p50: q(0.5), p95: q(0.95), max: q(1) }, tool_calls: calls, avg_tool_calls_per_case: group.length ? +(calls / group.length).toFixed(2) : 0, ...costReport(turns),
  };
}
const main = rows.filter((r) => typeof r.id === "number"), extra = rows.filter((r) => typeof r.id === "string"), after = codeVersion();
const summary = { date: new Date().toISOString(), url: o.url, model: modelLabel(rows.flatMap(r => r.turns)), code_version: version, code_unchanged_during_run: after === version, ids_skipped: skipped, dataset_intents: report(main, intents.length), extra_tests: report(extra, extras.length) };
const dir = path.join(import.meta.dirname, "results"); mkdirSync(dir, { recursive: true });
const file = path.join(dir, `${summary.date.replace(/[:.]/g, "-")}.json`); writeFileSync(file, JSON.stringify({ summary, rows }, null, 1));
console.log(`\n${JSON.stringify(summary, null, 2)}\nFull transcript: ${file}`);
process.exitCode = rows.length && !skipped.length && rows.every((r) => r.status === "pass") ? 0 : 1;
