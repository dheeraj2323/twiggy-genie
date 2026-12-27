import { useState, type FormEvent } from "react";
import { api, type Diet, type Profile } from "../api.ts";

export const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
export const DIETS: [Diet, string][] = [
  ["veg", "Vegetarian"],
  ["jain", "Jain"],
  ["eggetarian", "Eggetarian"],
  ["nonveg", "Non-vegetarian"],
];
export const ALLERGENS: [string, string][] = [
  ["dairy", "Dairy"],
  ["gluten", "Gluten"],
  ["soy", "Soy"],
  ["peanut", "Peanut"],
  ["tree_nut", "Tree nuts"],
  ["egg", "Egg"],
  ["shellfish", "Shellfish"],
];

export function ProfileFields({ p, set }: { p: Profile; set: (p: Profile) => void }) {
  return (
    <div className="profile-fields">
      <div className="two-col">
        <label>
          City
          <select value={p.city} onChange={(e) => set({ ...p, city: e.target.value })}>
            {CITIES.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
        <label>
          Diet
          <select value={p.diet} onChange={(e) => set({ ...p, diet: e.target.value as Diet })}>
            {DIETS.map(([k, v]) => (
              <option key={k} value={k}>{v}</option>
            ))}
          </select>
        </label>
      </div>
      <fieldset>
        <legend>Allergies (strictly blocked in backend)</legend>
        <div className="checks">
          {ALLERGENS.map(([k, v]) => (
            <label key={k} className="check-pill">
              <input
                type="checkbox"
                checked={p.allergens.includes(k)}
                onChange={(e) =>
                  set({
                    ...p,
                    allergens: e.target.checked ? [...p.allergens, k] : p.allergens.filter((x) => x !== k),
                  })
                }
              />
              <span>{v}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <label>
        Usual budget in ₹ (optional soft preference)
        <input
          type="number"
          min={1}
          inputMode="numeric"
          placeholder="e.g. 400"
          value={p.budget ?? ""}
          onChange={(e) => set({ ...p, budget: e.target.value ? Number(e.target.value) : null })}
        />
      </label>
    </div>
  );
}

export function WelcomeScreen({ onIn, initialError }: { onIn: (p: Profile) => void; initialError: string }) {
  const [mode, setMode] = useState<"guest" | "login" | "register">("guest");
  const [p, setP] = useState<Profile>({ diet: "veg", allergens: [], city: "Bengaluru", budget: null, address: null });
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState(initialError);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr("");
    const { address: _, ...fields } = p;
    try {
      const res = await api<{ profile: Profile }>(
        "POST",
        `/auth/${mode}`,
        mode === "login" ? { email, password } : mode === "register" ? { ...fields, email, password } : fields,
      );
      onIn(res.profile);
    } catch (x) {
      setErr(x instanceof Error ? x.message : "Something went wrong");
      setBusy(false);
    }
  }

  return (
    <main className="welcome-wrap">
      <div className="welcome-hero">
        <span className="hero-badge">✦ Explainable AI Food Ordering</span>
        <h1>Twiggy Genie</h1>
        <p className="lede">
          Describe what you&apos;re craving in plain English. Genie extracts your constraints, checks real menus against your dietary &amp; allergy rules, explains every recommendation with a transparent match score, and orders only when you confirm.
        </p>
        <div className="hero-pillars">
          <div><strong>🛡 Hard safety rules</strong><span>Allergens, diet, hours &amp; limits enforced by backend</span></div>
          <div><strong>✦ Transparent match %</strong><span>Deterministic scoring with honest unverified labels</span></div>
          <div><strong>🍽 Live menus &amp; cart</strong><span>Browse verified restaurants, variants &amp; real totals</span></div>
        </div>
      </div>

      <form onSubmit={submit} className="welcome-card">
        <div className="tabs" role="group" aria-label="How to continue">
          {(
            [
              ["guest", "Try as guest"],
              ["login", "Log in"],
              ["register", "Create account"],
            ] as const
          ).map(([k, v]) => (
            <button type="button" key={k} aria-pressed={mode === k} onClick={() => { setMode(k); setErr(""); }}>
              {v}
            </button>
          ))}
        </div>

        {mode !== "guest" && (
          <div className="two-col">
            <label>
              Email
              <input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
            </label>
            <label>
              Password
              <input
                type="password"
                required
                minLength={mode === "register" ? 8 : 1}
                autoComplete={mode === "login" ? "current-password" : "new-password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
          </div>
        )}

        {mode !== "login" && <ProfileFields p={p} set={setP} />}
        {err && <p className="error-banner" role="alert">{err}</p>}
        <button className="primary full" disabled={busy}>
          {busy ? "Starting…" : mode === "login" ? "Log in" : mode === "register" ? "Create account" : "Start ordering"}
        </button>
      </form>
    </main>
  );
}
