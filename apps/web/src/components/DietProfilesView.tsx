import { useState } from "react";
import {
  rupees,
  type DietProfile,
  type DietProfileInput,
  type DietProfileType,
  type DietState,
  type Profile,
} from "../api.ts";
import { formatAllergen } from "../lib/requirements.ts";
import {
  DietProfileEditor,
  MEAL_TIMING_OPTIONS,
  PROFILE_TYPE_OPTIONS,
  WEEKDAY_LIST,
  WEEKDAY_PREF_OPTIONS,
} from "./DietProfileEditor.tsx";
import { DIETS } from "./WelcomeScreen.tsx";

interface Props {
  profile: Profile;
  dietState: DietState | null;
  loading: boolean;
  onToggleMode: (enabled: boolean) => Promise<void>;
  onCreate: (input: DietProfileInput) => Promise<void>;
  onUpdate: (id: string, input: Partial<Omit<DietProfileInput, "activate">>) => Promise<void>;
  onDuplicate: (id: string) => Promise<void>;
  onActivate: (id: string, enableDietMode?: boolean) => Promise<void>;
  onDelete: (id: string, confirmActive: boolean) => Promise<void>;
}

const typeLabel = (t: DietProfileType) => PROFILE_TYPE_OPTIONS.find((o) => o.value === t)?.label ?? t;
const timingLabel = (t: string) => MEAL_TIMING_OPTIONS.find((o) => o.value === t)?.label ?? t;
const prefLabel = (p: string) => WEEKDAY_PREF_OPTIONS.find((o) => o.value === p)?.label ?? p;
const shortPref = (p: string) =>
  p === "veg_only" ? "Veg" : p === "nonveg_only" ? "NV" : p === "jain_only" ? "Jain" : "Any";

export function DietProfilesView({
  profile,
  dietState,
  loading,
  onToggleMode,
  onCreate,
  onUpdate,
  onDuplicate,
  onActivate,
  onDelete,
}: Props) {
  const [editorMode, setEditorMode] = useState<
    | { kind: "closed" }
    | { kind: "create"; presetType?: DietProfileType; presetName?: string }
    | { kind: "edit"; profile: DietProfile }
  >({ kind: "closed" });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const enabled = Boolean(dietState?.diet_mode_enabled);
  const activeProfile = dietState?.active_profile ?? null;
  const activeContext = dietState?.active_context ?? null;
  const profiles = dietState?.profiles ?? [];
  const todayKey = dietState?.today_weekday ?? "mon";
  const todayFull = WEEKDAY_LIST.find((w) => w.key === todayKey)?.full ?? todayKey;
  const hardDietLabel = DIETS.find(([k]) => k === profile.diet)?.[1] ?? profile.diet;

  async function runAction(id: string, fn: () => Promise<void>) {
    setErr("");
    setBusyId(id);
    try {
      await fn();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Action failed");
    } finally {
      setBusyId(null);
    }
  }

  async function handleSave(input: DietProfileInput) {
    setErr("");
    setSaving(true);
    try {
      if (editorMode.kind === "edit") {
        const { activate: _, ...patch } = input;
        await onUpdate(editorMode.profile.id, patch);
      } else {
        await onCreate(input);
      }
      setEditorMode({ kind: "closed" });
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not save diet profile");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="diet-pane" aria-label="Diet Mode and Saved Diet Profiles">
      <div className="diet-inner">
        <header className="diet-hero">
          <div className="diet-hero-top">
            <div>
              <span className="hero-badge">✦ Personalization · Hard Safety Always Active</span>
              <h1>Diet Mode &amp; Saved Profiles</h1>
              <p className="explore-sub">
                Switch freely between Normal Mode and Diet Mode. Save multiple diet routines — only one profile is active at a time.
              </p>
            </div>

            <div className="mode-toggle-box" role="group" aria-label="Ordering preference mode">
              <button
                type="button"
                className={!enabled ? "mode-btn active" : "mode-btn"}
                aria-pressed={!enabled}
                disabled={busyId === "mode" || loading}
                onClick={() => void runAction("mode", () => onToggleMode(false))}
              >
                Normal Mode
              </button>
              <button
                type="button"
                className={enabled ? "mode-btn active diet" : "mode-btn"}
                aria-pressed={enabled}
                disabled={busyId === "mode" || loading}
                onClick={() => void runAction("mode", () => onToggleMode(true))}
              >
                🥗 Diet Mode
              </button>
            </div>
          </div>

          <div className="diet-status-bar">
            <div className="diet-status-item">
              <span className="muted-xs">Current Mode</span>
              <strong>{enabled ? "Diet Mode Active" : "Normal Mode (Standard Ordering)"}</strong>
            </div>
            <div className="diet-status-item">
              <span className="muted-xs">Hard Safety Rules (Always Enforced)</span>
              <strong>
                {hardDietLabel}
                {profile.allergens.length > 0 ? ` · No ${profile.allergens.map(formatAllergen).join(", ")}` : ""}
              </strong>
            </div>
            <div className="diet-status-item">
              <span className="muted-xs">Today ({todayFull})</span>
              <strong>
                {enabled && activeContext
                  ? `${prefLabel(activeContext.today_preference)}${activeContext.is_rest_day ? " · Planned Rest Day" : ""}`
                  : "Standard catalog rules"}
              </strong>
            </div>
          </div>

          {enabled && activeContext && (
            <div className="active-context-strip">
              <span className="status-pill ok">Active in Ask Genie &amp; Explore Manually</span>
              <span>
                Using <strong>{activeContext.profile_name}</strong> ({typeLabel(activeContext.profile_type)})
                {activeContext.meal_budget !== null ? ` · Meal budget ${rupees(activeContext.meal_budget)}` : ""}
                {activeContext.meal_timing !== "any_time" ? ` · ${timingLabel(activeContext.meal_timing)}` : ""}
              </span>
              {activeContext.conflict_note && (
                <p className="warn-inline">{activeContext.conflict_note}</p>
              )}
            </div>
          )}

          {!enabled && profiles.length > 0 && (
            <p className="muted-xs">
              Diet Mode is OFF. Your {profiles.length} saved {profiles.length === 1 ? "profile is" : "profiles are"} preserved safely and ready whenever you switch Diet Mode back ON.
            </p>
          )}
        </header>

        {err && editorMode.kind === "closed" && (
          <p className="error-banner" role="alert">{err}</p>
        )}

        {editorMode.kind !== "closed" ? (
          <DietProfileEditor
            initial={editorMode.kind === "edit" ? editorMode.profile : null}
            presetType={editorMode.kind === "create" ? editorMode.presetType : undefined}
            presetName={editorMode.kind === "create" ? editorMode.presetName : undefined}
            saving={saving}
            error={err}
            onSave={handleSave}
            onCancel={() => {
              setErr("");
              setEditorMode({ kind: "closed" });
            }}
          />
        ) : (
          <>
            <div className="section-head">
              <div>
                <h2>Saved Diet Profiles ({profiles.length})</h2>
                <span className="muted-xs">
                  Switching active profiles preserves every other profile&apos;s settings.
                </span>
              </div>
              <button
                type="button"
                className="primary sm"
                onClick={() => {
                  setErr("");
                  setEditorMode({ kind: "create" });
                }}
              >
                + New Diet Profile
              </button>
            </div>

            {loading && !dietState ? (
              <div className="state-box">
                <span className="pulse-dot" />
                <p>Loading your saved diet profiles…</p>
              </div>
            ) : profiles.length === 0 ? (
              <div className="state-box diet-empty">
                <p>No saved diet profiles yet. Create one to personalize Ask Genie and Explore Manually.</p>
                <div className="actions">
                  <button
                    type="button"
                    className="btn-outline sm"
                    onClick={() => setEditorMode({ kind: "create", presetType: "fat_loss", presetName: "Fat Loss Plan" })}
                  >
                    + Fat Loss
                  </button>
                  <button
                    type="button"
                    className="btn-outline sm"
                    onClick={() =>
                      setEditorMode({ kind: "create", presetType: "muscle_building", presetName: "Gym / Muscle Building" })
                    }
                  >
                    + Gym / Muscle Building
                  </button>
                  <button
                    type="button"
                    className="btn-outline sm"
                    onClick={() => setEditorMode({ kind: "create", presetType: "weight_gain", presetName: "Weight Gain Plan" })}
                  >
                    + Weight Gain
                  </button>
                  <button
                    type="button"
                    className="primary sm"
                    onClick={() => setEditorMode({ kind: "create", presetType: "custom", presetName: "My Custom Routine" })}
                  >
                    + Custom Profile
                  </button>
                </div>
              </div>
            ) : (
              <div className="diet-cards-grid">
                {profiles.map((dp) => {
                  const isActive = dp.id === activeProfile?.id;
                  const isBusy = busyId === dp.id;
                  const restDays = WEEKDAY_LIST.filter(({ key }) => dp.weekly_schedule?.[key]?.rest_day).map((w) => w.short);

                  return (
                    <article key={dp.id} className={`diet-profile-card${isActive ? " active" : ""}`}>
                      <div className="diet-card-head">
                        <div>
                          <div className="diet-card-title-row">
                            <h3>{dp.name}</h3>
                            {isActive && (
                              <span className={`status-pill ${enabled ? "ok" : "warn"}`}>
                                {enabled ? "Active" : "Selected (Mode Off)"}
                              </span>
                            )}
                          </div>
                          <span className="cuisine-tag">{typeLabel(dp.profile_type)}</span>
                        </div>
                      </div>

                      <div className="diet-meta-chips">
                        {dp.meal_budget !== null && (
                          <span className="chip soft">Budget: {rupees(dp.meal_budget)}</span>
                        )}
                        {dp.diet_preference !== "any" && (
                          <span className="chip soft">Pref: {dp.diet_preference}</span>
                        )}
                        {dp.meal_timing !== "any_time" && (
                          <span className="chip soft">Timing: {timingLabel(dp.meal_timing)}</span>
                        )}
                        {dp.daily_calorie_target !== null && (
                          <span className="chip unverified" title="Nutrition data is not available in restaurant menus">
                            {dp.daily_calorie_target} kcal/day · Unverified in menus
                          </span>
                        )}
                        {dp.daily_protein_target !== null && (
                          <span className="chip unverified" title="Nutrition data is not available in restaurant menus">
                            {dp.daily_protein_target}g protein/day · Unverified in menus
                          </span>
                        )}
                        {dp.preferred_meal_types.length > 0 && (
                          <span className="chip soft">Meals: {dp.preferred_meal_types.join(", ")}</span>
                        )}
                        {restDays.length > 0 && (
                          <span className="chip hard subtle">Rest days: {restDays.join(", ")}</span>
                        )}
                      </div>

                      <div className="week-mini" aria-label="Weekly schedule summary">
                        {WEEKDAY_LIST.map(({ key, short }) => {
                          const d = dp.weekly_schedule?.[key];
                          const isToday = key === todayKey;
                          return (
                            <div
                              key={key}
                              className={`week-mini-cell${isToday ? " today" : ""}${d?.rest_day ? " rest" : ""}`}
                              title={`${short}: ${prefLabel(d?.preference ?? "any")}${d?.rest_day ? " (Planned rest day)" : ""}`}
                            >
                              <span>{short}</span>
                              <strong>{d?.rest_day ? "Rest" : shortPref(d?.preference ?? "any")}</strong>
                            </div>
                          );
                        })}
                      </div>

                      {confirmDeleteId === dp.id ? (
                        <div className="confirm-delete-bar" role="alert">
                          <span>
                            {isActive
                              ? "This profile is currently active. Delete it anyway?"
                              : `Delete "${dp.name}" permanently?`}
                          </span>
                          <div className="actions">
                            <button
                              type="button"
                              className="btn-danger sm"
                              disabled={isBusy}
                              onClick={() =>
                                void runAction(dp.id, async () => {
                                  await onDelete(dp.id, isActive);
                                  setConfirmDeleteId(null);
                                })
                              }
                            >
                              {isBusy ? "Deleting…" : "Confirm Delete"}
                            </button>
                            <button
                              type="button"
                              className="btn-ghost sm"
                              disabled={isBusy}
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="diet-card-actions">
                          {!isActive ? (
                            <button
                              type="button"
                              className="primary sm"
                              disabled={isBusy}
                              onClick={() => void runAction(dp.id, () => onActivate(dp.id, true))}
                            >
                              {isBusy ? "Switching…" : "Activate"}
                            </button>
                          ) : !enabled ? (
                            <button
                              type="button"
                              className="primary sm"
                              disabled={isBusy}
                              onClick={() => void runAction(dp.id, () => onToggleMode(true))}
                            >
                              Turn On Diet Mode
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="btn-outline sm"
                            disabled={isBusy}
                            onClick={() => {
                              setErr("");
                              setEditorMode({ kind: "edit", profile: dp });
                            }}
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            className="btn-ghost sm"
                            disabled={isBusy}
                            onClick={() => void runAction(dp.id, () => onDuplicate(dp.id))}
                          >
                            Duplicate
                          </button>
                          <button
                            type="button"
                            className="link-btn danger sm"
                            disabled={isBusy}
                            onClick={() => setConfirmDeleteId(dp.id)}
                          >
                            Delete
                          </button>
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
