import { useEffect, useRef, useState } from "react";
import { api, type Profile } from "../api.ts";
import { ProfileFields } from "./WelcomeScreen.tsx";

export function ProfileModal({ profile, close, saved }: { profile: Profile; close: () => void; saved: (p: Profile) => void }) {
  const [p, setP] = useState(profile);
  const [err, setErr] = useState("");
  const [token, setToken] = useState("");
  const [saving, setSaving] = useState(false);
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    setSaving(true);
    try {
      const body: Record<string, unknown> = { diet: p.diet, allergens: p.allergens, city: p.city, budget: p.budget };
      if (p.address !== profile.address) body.address = p.address;
      saved(await api<Profile>("PATCH", "/profile", body));
    } catch (x) {
      setErr(x instanceof Error ? x.message : "Could not save profile");
    } finally {
      setSaving(false);
    }
  }

  async function createToken() {
    setErr("");
    try {
      setToken((await api<{ token: string }>("POST", "/auth/mcp-token")).token);
    } catch (x) {
      setErr(x instanceof Error ? x.message : "Could not create MCP token");
    }
  }

  return (
    <dialog ref={ref} onClose={close} aria-labelledby="profile-title" className="profile-dialog">
      <form onSubmit={save}>
        <div className="dialog-head">
          <h2 id="profile-title">Your Profile &amp; Safety Rules</h2>
          <button type="button" className="btn-ghost sm" onClick={() => ref.current?.close()}>✕</button>
        </div>
        <ProfileFields p={p} set={setP} />
        <label>
          Delivery address (optional)
          <input
            value={p.address ?? ""}
            minLength={3}
            maxLength={300}
            placeholder="Street and area"
            onChange={(e) => setP({ ...p, address: e.target.value || null })}
          />
        </label>
        <p className="muted-xs">Without coordinates, delivery times are estimated from the centre of {p.city}.</p>
        {err && <p className="error-banner" role="alert">{err}</p>}
        <div className="actions">
          <button className="primary" disabled={saving}>{saving ? "Saving…" : "Save profile"}</button>
          <button type="button" className="btn-ghost" onClick={() => ref.current?.close()}>Close</button>
        </div>
        <hr className="divider" />
        <div className="mcp-box">
          <h3>Connect over MCP</h3>
          <p className="muted-xs">Use an AI assistant with <code>POST /mcp</code> (Streamable HTTP) and a personal bearer token.</p>
          {token ? (
            <label>
              MCP Bearer Token (shown once — treat like a password)
              <input readOnly value={token} onFocus={(e) => e.target.select()} />
            </label>
          ) : (
            <button type="button" className="btn-outline sm" onClick={() => void createToken()}>
              Create MCP access token
            </button>
          )}
        </div>
      </form>
    </dialog>
  );
}
