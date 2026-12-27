import type { ToolEvent } from "../api.ts";

const ACTIVE_LABELS: Record<string, string> = {
  search_restaurants: "Searching restaurants & validating restrictions",
  get_menu: "Checking menu & dish availability",
  add_to_cart: "Validating rules & updating cart",
  view_cart: "Checking cart & limits",
  preview_order: "Validating cart & preparing order summary",
  place_order: "Confirming & placing order",
  track_order: "Checking live order status",
  cancel_order: "Processing cancellation",
};

const DONE_LABELS: Record<string, string> = {
  search_restaurants: "Searched restaurants",
  get_menu: "Checked menu",
  add_to_cart: "Updated cart",
  view_cart: "Checked cart",
  preview_order: "Prepared order preview",
  place_order: "Placed order",
  track_order: "Checked order status",
  cancel_order: "Cancelled order",
};

export function ToolActivity({ tools, busy }: { tools: ToolEvent[]; busy: boolean }) {
  if (!tools.length && !busy) return null;
  const last = tools.at(-1);
  const totalMs = tools.reduce((s, t) => s + (t.latency_ms ?? 0), 0);

  if (busy && !tools.length) {
    return (
      <div className="tool-live" role="status" aria-live="polite">
        <span className="pulse-dot" />
        <span>Understanding your request &amp; checking safety rules…</span>
      </div>
    );
  }

  return (
    <details className="tool-panel">
      <summary>
        <span className={`tool-dot ${busy ? "active" : last?.ok ? "ok" : "err"}`} />
        <span className="tool-summary-text">
          {busy && last
            ? `${ACTIVE_LABELS[last.name] ?? last.name}…`
            : `${tools.length} verified ${tools.length === 1 ? "step" : "steps"} · ${
                last?.ok ? DONE_LABELS[last.name] ?? last.name : `${last?.name.replaceAll("_", " ")} blocked`
              }`}
        </span>
        {!busy && totalMs > 0 && <span className="tool-ms">{totalMs} ms</span>}
      </summary>
      <ol className="tool-steps">
        {tools.map((t, i) => (
          <li key={i} className={t.ok ? "ok" : "blocked"}>
            <div className="tool-step-head">
              <code>{t.name}</code>
              <span className={`status-pill ${t.ok ? "ok" : "bad"}`}>
                {t.ok ? "Verified" : t.result?.error?.code ?? "Blocked"}
              </span>
              <span className="tool-ms">{t.latency_ms} ms</span>
            </div>
            {!t.ok && t.result?.error?.message && <p className="tool-err">{t.result.error.message}</p>}
            <details className="tool-raw">
              <summary>Inspect tool payload</summary>
              <pre>{JSON.stringify({ input: t.args, result: t.result }, null, 2)}</pre>
            </details>
          </li>
        ))}
      </ol>
    </details>
  );
}
