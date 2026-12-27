import { useState, type FormEvent } from "react";
import type { Profile } from "../api.ts";
import {
  CUISINE_LIST,
  formatAllergen,
  type ExtractedRequirements,
  type SpicePreference,
} from "../lib/requirements.ts";

const DIET_LABELS: Record<string, string> = {
  veg: "Vegetarian",
  jain: "Jain",
  eggetarian: "Eggetarian",
  nonveg: "Non-vegetarian",
};

interface Props {
  requirements: ExtractedRequirements;
  profile: Profile;
  updating?: boolean;
  onUpdate: (next: ExtractedRequirements) => void;
  onOpenProfile: () => void;
}

export function RequirementSummary({ requirements, profile, updating, onUpdate, onOpenProfile }: Props) {
  const [editing, setEditing] = useState(false);
  const [dish, setDish] = useState(requirements.soft.requestedDish ?? "");
  const [cuisine, setCuisine] = useState(requirements.soft.cuisine ?? "");
  const [budget, setBudget] = useState(requirements.hard.maxBudget ? String(requirements.hard.maxBudget) : "");
  const [eta, setEta] = useState(requirements.hard.maxEta ? String(requirements.hard.maxEta) : "");
  const [spice, setSpice] = useState<SpicePreference | "">(requirements.soft.spicePreference ?? "");
  const [prepText, setPrepText] = useState(requirements.soft.preparationPreferences.join(", "));

  function openEditor() {
    setDish(requirements.soft.requestedDish ?? "");
    setCuisine(requirements.soft.cuisine ?? "");
    setBudget(requirements.hard.maxBudget ? String(requirements.hard.maxBudget) : "");
    setEta(requirements.hard.maxEta ? String(requirements.hard.maxEta) : "");
    setSpice(requirements.soft.spicePreference ?? "");
    setPrepText(requirements.soft.preparationPreferences.join(", "));
    setEditing(true);
  }

  function apply(e: FormEvent) {
    e.preventDefault();
    const maxBudget = budget.trim() ? Math.max(20, Math.round(Number(budget))) : null;
    const maxEta = eta.trim() ? Math.max(10, Math.round(Number(eta))) : null;
    const preps = prepText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const next: ExtractedRequirements = {
      ...requirements,
      hard: {
        ...requirements.hard,
        maxBudget: Number.isFinite(maxBudget) ? maxBudget : null,
        maxEta: Number.isFinite(maxEta) ? maxEta : null,
      },
      soft: {
        ...requirements.soft,
        requestedDish: dish.trim() || null,
        cuisine: cuisine || null,
        spicePreference: spice || null,
        preparationPreferences: preps,
        budgetPreference: (Number.isFinite(maxBudget) ? maxBudget : null) ?? profile.budget ?? null,
      },
    };
    setEditing(false);
    onUpdate(next);
  }

  const { hard, soft } = requirements;
  const hasAny =
    soft.requestedDish ||
    soft.cuisine ||
    hard.maxBudget !== null ||
    hard.maxEta !== null ||
    soft.spicePreference ||
    soft.preparationPreferences.length > 0 ||
    hard.allergens.length > 0 ||
    hard.restaurantName;

  if (!hasAny) return null;

  return (
    <section className="req-box" aria-label="Genie's understanding">
      <div className="req-head">
        <div className="req-title">
          <span className="req-spark" aria-hidden="true">✦</span>
          <strong>Genie&apos;s understanding</strong>
          <span className="req-sub">Hard safety rules enforced by backend · Soft preferences scored deterministically</span>
        </div>
        <button type="button" className="btn-ghost sm" onClick={editing ? () => setEditing(false) : openEditor} disabled={updating}>
          {editing ? "Cancel" : "Edit requirements"}
        </button>
      </div>

      {!editing ? (
        <div className="req-groups">
          <div className="req-row">
            <span className="req-label">Hard constraints</span>
            <div className="req-chips">
              <span className="chip hard">🛡 {DIET_LABELS[hard.diet]}</span>
              {hard.allergens.map((a) => (
                <span key={a} className="chip hard">🛡 No {formatAllergen(a)}</span>
              ))}
              {hard.maxBudget !== null && <span className="chip hard">🛡 Max ₹{hard.maxBudget}</span>}
              {hard.maxEta !== null && <span className="chip hard">🛡 Max {hard.maxEta} min</span>}
              {hard.restaurantName && <span className="chip hard">🛡 {hard.restaurantName}</span>}
              <span className="chip hard subtle">Open in {hard.city}</span>
            </div>
          </div>

          {(soft.requestedDish ||
            soft.cuisine ||
            soft.spicePreference ||
            soft.preparationPreferences.length > 0 ||
            soft.quantity ||
            (hard.maxBudget === null && soft.budgetPreference !== null)) && (
            <div className="req-row">
              <span className="req-label">Soft preferences</span>
              <div className="req-chips">
                {soft.requestedDish && <span className="chip soft">Dish: {soft.requestedDish}</span>}
                {soft.cuisine && <span className="chip soft">Cuisine: {soft.cuisine}</span>}
                {soft.spicePreference && (
                  <span className="chip soft">
                    Spice: {soft.spicePreference[0].toUpperCase() + soft.spicePreference.slice(1)}
                  </span>
                )}
                {hard.maxBudget === null && soft.budgetPreference !== null && (
                  <span className="chip soft">Usual budget: ₹{soft.budgetPreference}</span>
                )}
                {soft.quantity && <span className="chip soft">Qty: {soft.quantity}</span>}
                {soft.preparationPreferences.map((p) => (
                  <span key={p} className="chip unverified" title="Not tracked in catalogue metadata">
                    {p} · Unverified attr
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <form className="req-editor" onSubmit={apply}>
          <div className="req-grid">
            <label>
              Requested dish
              <input value={dish} onChange={(e) => setDish(e.target.value)} placeholder="e.g. Chicken Biryani" />
            </label>
            <label>
              Preferred cuisine
              <select value={cuisine} onChange={(e) => setCuisine(e.target.value)}>
                <option value="">Any open cuisine</option>
                {CUISINE_LIST.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </label>
            <label>
              Max budget (₹)
              <input type="number" min={20} max={100000} value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="No cap" />
            </label>
            <label>
              Max ETA (min)
              <input type="number" min={10} max={180} value={eta} onChange={(e) => setEta(e.target.value)} placeholder="No cap" />
            </label>
            <label>
              Spice preference
              <select value={spice} onChange={(e) => setSpice(e.target.value as SpicePreference | "")}>
                <option value="">No preference</option>
                <option value="mild">Mild (0–1/5)</option>
                <option value="medium">Medium (2–3/5)</option>
                <option value="spicy">Spicy (4–5/5)</option>
              </select>
            </label>
            <label>
              Preparation notes (comma-separated)
              <input value={prepText} onChange={(e) => setPrepText(e.target.value)} placeholder="e.g. Less masala, Less oil" />
            </label>
          </div>
          <div className="req-editor-foot">
            <span className="muted-xs">
              Profile diet ({DIET_LABELS[profile.diet]}) &amp; profile allergies stay enforced.{" "}
              <button type="button" className="link-btn" onClick={onOpenProfile}>Edit profile</button>
            </span>
            <div className="actions">
              <button type="submit" className="primary sm" disabled={updating}>
                {updating ? "Updating…" : "Update recommendations"}
              </button>
              <button type="button" className="btn-ghost sm" onClick={() => setEditing(false)}>Cancel</button>
            </div>
          </div>
        </form>
      )}
    </section>
  );
}
