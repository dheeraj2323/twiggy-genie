import { useState } from "react";
import type {
  DietPreference,
  DietProfile,
  DietProfileInput,
  DietProfileType,
  MealTiming,
  PreferredMealType,
  Weekday,
  WeekdayPreference,
} from "../api.ts";

export const PROFILE_TYPE_OPTIONS: { value: DietProfileType; label: string; desc: string }[] = [
  { value: "fat_loss", label: "Fat Loss", desc: "Lighter meals & calorie awareness" },
  { value: "muscle_building", label: "Gym / Muscle Building", desc: "Protein-conscious & workout timing" },
  { value: "weight_gain", label: "Weight Gain", desc: "Heartier meal preferences" },
  { value: "custom", label: "Custom", desc: "Your own everyday rules" },
];

export const MEAL_TIMING_OPTIONS: { value: MealTiming; label: string }[] = [
  { value: "any_time", label: "Any time" },
  { value: "breakfast", label: "Breakfast" },
  { value: "lunch", label: "Lunch" },
  { value: "pre_workout", label: "Pre-workout" },
  { value: "post_workout", label: "Post-workout" },
  { value: "dinner", label: "Dinner" },
];

export const MEAL_TYPE_OPTIONS: { value: PreferredMealType; label: string }[] = [
  { value: "light", label: "Light meals" },
  { value: "breakfast", label: "Breakfast" },
  { value: "lunch", label: "Lunch" },
  { value: "dinner", label: "Dinner" },
  { value: "snack", label: "Snacks" },
  { value: "dessert", label: "Desserts" },
];

export const WEEKDAY_LIST: { key: Weekday; short: string; full: string }[] = [
  { key: "mon", short: "Mon", full: "Monday" },
  { key: "tue", short: "Tue", full: "Tuesday" },
  { key: "wed", short: "Wed", full: "Wednesday" },
  { key: "thu", short: "Thu", full: "Thursday" },
  { key: "fri", short: "Fri", full: "Friday" },
  { key: "sat", short: "Sat", full: "Saturday" },
  { key: "sun", short: "Sun", full: "Sunday" },
];

export const WEEKDAY_PREF_OPTIONS: { value: WeekdayPreference; label: string }[] = [
  { value: "any", label: "Any" },
  { value: "veg_only", label: "Vegetarian only" },
  { value: "nonveg_only", label: "Non-vegetarian only" },
  { value: "jain_only", label: "Jain only" },
];

const MAX_REST_DAYS = 2;

function emptySchedule(): Record<Weekday, { preference: WeekdayPreference; rest_day: boolean }> {
  return {
    mon: { preference: "any", rest_day: false },
    tue: { preference: "any", rest_day: false },
    wed: { preference: "any", rest_day: false },
    thu: { preference: "any", rest_day: false },
    fri: { preference: "any", rest_day: false },
    sat: { preference: "any", rest_day: false },
    sun: { preference: "any", rest_day: false },
  };
}

interface Props {
  initial?: DietProfile | null;
  presetType?: DietProfileType;
  presetName?: string;
  saving: boolean;
  error: string;
  onSave: (input: DietProfileInput) => Promise<void>;
  onCancel: () => void;
}

export function DietProfileEditor({ initial, presetType, presetName, saving, error, onSave, onCancel }: Props) {
  const [name, setName] = useState(initial?.name ?? presetName ?? "");
  const [profileType, setProfileType] = useState<DietProfileType>(initial?.profile_type ?? presetType ?? "custom");
  const [calories, setCalories] = useState(initial?.daily_calorie_target ? String(initial.daily_calorie_target) : "");
  const [protein, setProtein] = useState(initial?.daily_protein_target ? String(initial.daily_protein_target) : "");
  const [mealBudget, setMealBudget] = useState(initial?.meal_budget ? String(initial.meal_budget) : "");
  const [dietPref, setDietPref] = useState<DietPreference>(initial?.diet_preference ?? "any");
  const [mealTiming, setMealTiming] = useState<MealTiming>(initial?.meal_timing ?? "any_time");
  const [mealTypes, setMealTypes] = useState<PreferredMealType[]>(initial?.preferred_meal_types ?? []);
  const [activateOnSave, setActivateOnSave] = useState(!initial);
  const [schedule, setSchedule] = useState<Record<Weekday, { preference: WeekdayPreference; rest_day: boolean }>>(() => {
    if (!initial?.weekly_schedule) return emptySchedule();
    const out = emptySchedule();
    for (const { key } of WEEKDAY_LIST) {
      const d = initial.weekly_schedule[key];
      if (d) out[key] = { preference: d.preference, rest_day: Boolean(d.rest_day) };
    }
    return out;
  });
  const [localErr, setLocalErr] = useState("");

  const restCount = WEEKDAY_LIST.filter(({ key }) => schedule[key].rest_day).length;

  function toggleMealType(t: PreferredMealType) {
    setMealTypes((cur) => (cur.includes(t) ? cur.filter((x) => x !== t) : [...cur, t]));
  }

  function setDayPref(day: Weekday, preference: WeekdayPreference) {
    setSchedule((prev) => ({ ...prev, [day]: { ...prev[day], preference } }));
  }

  function toggleRestDay(day: Weekday) {
    setSchedule((prev) => {
      const nextVal = !prev[day].rest_day;
      if (nextVal && restCount >= MAX_REST_DAYS) return prev;
      return { ...prev, [day]: { ...prev[day], rest_day: nextVal } };
    });
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLocalErr("");
    if (!name.trim()) {
      setLocalErr("Please enter a profile name.");
      return;
    }
    const calNum = calories.trim() ? Number(calories) : null;
    if (calNum !== null && (!Number.isInteger(calNum) || calNum < 800 || calNum > 10000)) {
      setLocalErr("Daily calorie target must be a whole number between 800 and 10,000 kcal (or leave blank).");
      return;
    }
    const protNum = protein.trim() ? Number(protein) : null;
    if (protNum !== null && (!Number.isInteger(protNum) || protNum < 10 || protNum > 400)) {
      setLocalErr("Daily protein target must be a whole number between 10 and 400 g (or leave blank).");
      return;
    }
    const budNum = mealBudget.trim() ? Number(mealBudget) : null;
    if (budNum !== null && (!Number.isInteger(budNum) || budNum < 1 || budNum > 1_000_000)) {
      setLocalErr("Meal budget must be a positive whole number in ₹ (or leave blank).");
      return;
    }

    await onSave({
      name: name.trim(),
      profile_type: profileType,
      daily_calorie_target: calNum,
      daily_protein_target: protNum,
      meal_budget: budNum,
      diet_preference: dietPref,
      preferred_meal_types: mealTypes,
      meal_timing: mealTiming,
      weekly_schedule: schedule,
      ...(!initial ? { activate: activateOnSave } : {}),
    });
  }

  return (
    <form className="diet-editor-card" onSubmit={(e) => void handleSubmit(e)}>
      <div className="diet-editor-head">
        <div>
          <h2>{initial ? `Edit "${initial.name}"` : "Create Diet Profile"}</h2>
          <p className="muted-xs">
            All targets are optional. No body measurements required — Twiggy Genie is a food-ordering assistant, not a medical service.
          </p>
        </div>
        <button type="button" className="btn-ghost sm" onClick={onCancel} disabled={saving}>
          ✕ Cancel
        </button>
      </div>

      <div className="diet-form-grid">
        <label>
          Profile name
          <input
            value={name}
            maxLength={80}
            required
            placeholder="e.g. Weekday Fat Loss, Gym High-Protein, Veg Routine"
            onChange={(e) => setName(e.target.value)}
          />
        </label>

        <fieldset>
          <legend>Profile goal type</legend>
          <div className="type-pill-grid">
            {PROFILE_TYPE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={profileType === opt.value ? "type-card active" : "type-card"}
                aria-pressed={profileType === opt.value}
                onClick={() => setProfileType(opt.value)}
              >
                <strong>{opt.label}</strong>
                <span>{opt.desc}</span>
              </button>
            ))}
          </div>
        </fieldset>

        <div className="three-col">
          <label>
            Meal budget (₹, optional)
            <input
              type="number"
              min={1}
              max={1000000}
              placeholder="e.g. 300"
              value={mealBudget}
              onChange={(e) => setMealBudget(e.target.value)}
            />
          </label>
          <label>
            Daily calories (kcal, optional)
            <input
              type="number"
              min={800}
              max={10000}
              placeholder="Leave blank if unused"
              value={calories}
              onChange={(e) => setCalories(e.target.value)}
            />
          </label>
          <label>
            Daily protein (g, optional)
            <input
              type="number"
              min={10}
              max={400}
              placeholder="Leave blank if unused"
              value={protein}
              onChange={(e) => setProtein(e.target.value)}
            />
          </label>
        </div>

        <p className="diet-honesty-note">
          ℹ Restaurant menus do not provide verified calorie or protein counts. If you set nutrition targets, dishes will honestly display{" "}
          <strong>Not available / Unverified</strong> and earn 0 points for unknown nutrition.
        </p>

        <div className="two-col">
          <label>
            Default diet preference (soft)
            <select value={dietPref} onChange={(e) => setDietPref(e.target.value as DietPreference)}>
              <option value="any">Any (follow hard profile)</option>
              <option value="veg">Vegetarian preference</option>
              <option value="nonveg">Non-vegetarian preference</option>
              <option value="jain">Jain preference</option>
            </select>
          </label>

          <label>
            Meal timing
            <select value={mealTiming} onChange={(e) => setMealTiming(e.target.value as MealTiming)}>
              {MEAL_TIMING_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          </label>
        </div>

        <fieldset>
          <legend>Preferred meal types (optional)</legend>
          <div className="checks">
            {MEAL_TYPE_OPTIONS.map((o) => (
              <label key={o.value} className="check-pill">
                <input
                  type="checkbox"
                  checked={mealTypes.includes(o.value)}
                  onChange={() => toggleMealType(o.value)}
                />
                <span>{o.label}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset className="weekly-fieldset">
          <div className="weekly-head">
            <legend>Weekly food schedule &amp; planned rest days</legend>
            <span className="muted-xs">
              Planned rest days: <strong>{restCount}/{MAX_REST_DAYS}</strong> max per week
            </span>
          </div>
          <p className="muted-xs">
            Applies automatically based on your local weekday. Vegan only is omitted because the catalogue does not verify vegan suitability. Rest days never relax hard diet or allergen rules.
          </p>

          <div className="weekly-grid">
            {WEEKDAY_LIST.map(({ key, full }) => {
              const day = schedule[key];
              const restDisabled = !day.rest_day && restCount >= MAX_REST_DAYS;
              return (
                <div key={key} className={`weekly-row${day.rest_day ? " rest" : ""}`}>
                  <strong className="weekly-day">{full}</strong>
                  <select
                    aria-label={`${full} food preference`}
                    value={day.preference}
                    onChange={(e) => setDayPref(key, e.target.value as WeekdayPreference)}
                  >
                    {WEEKDAY_PREF_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                  <label className={`rest-toggle${restDisabled ? " disabled" : ""}`}>
                    <input
                      type="checkbox"
                      checked={day.rest_day}
                      disabled={restDisabled}
                      onChange={() => toggleRestDay(key)}
                    />
                    <span>Rest day</span>
                  </label>
                </div>
              );
            })}
          </div>
        </fieldset>

        {!initial && (
          <label className="check-pill activate-check">
            <input
              type="checkbox"
              checked={activateOnSave}
              onChange={(e) => setActivateOnSave(e.target.checked)}
            />
            <span>Set as my active diet profile right away</span>
          </label>
        )}
      </div>

      {(localErr || error) && (
        <p className="error-banner" role="alert">{localErr || error}</p>
      )}

      <div className="actions">
        <button type="submit" className="primary" disabled={saving}>
          {saving ? "Saving…" : initial ? "Save Changes" : "Create Profile"}
        </button>
        <button type="button" className="btn-ghost" onClick={onCancel} disabled={saving}>
          Cancel
        </button>
      </div>
    </form>
  );
}
