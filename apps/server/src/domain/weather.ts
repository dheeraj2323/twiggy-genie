// Server-side Weather Provider abstraction + Open-Meteo adapter with bounded per-city caching.
// Licensing note: Open-Meteo public API is free for non-commercial use under CC BY 4.0 attribution.
// Attribution ("Weather data by Open-Meteo") must be displayed wherever weather data is shown.
// Never trusts arbitrary client coordinates; resolves strictly from canonical 6-city CITIES map in rules.ts.
import type { Clock } from "../clock.ts";
import type { Config } from "../config.ts";
import { CITIES, type City } from "./rules.ts";

export type WeatherBucket = "rainy" | "hot" | "cool" | "mild";

export interface WeatherContext {
  city: City;
  temperature_c: number;
  apparent_temperature_c: number;
  precipitation_mm: number;
  relative_humidity: number | null;
  weather_code: number;
  condition_label: string;
  weather_bucket: WeatherBucket;
  observed_at: string;
  source: string;
  is_stale: boolean;
  attribution: {
    label: string;
    url: string;
  };
}

export interface WeatherProvider {
  readonly name: string;
  readonly attribution: { label: string; url: string };
  fetchCurrent(city: City, coords: { lat: number; lng: number }, signal: AbortSignal): Promise<Omit<WeatherContext, "is_stale">>;
}

export const OPEN_METEO_ATTRIBUTION = {
  label: "Weather data by Open-Meteo",
  url: "https://open-meteo.com/",
} as const;

/** Maps WMO Weather Interpretation Codes (Open-Meteo standard) to clean human labels. */
export function describeWmoCode(code: number): { label: string; isRainy: boolean } {
  if (code === 0) return { label: "Clear sky", isRainy: false };
  if (code === 1) return { label: "Mainly clear", isRainy: false };
  if (code === 2) return { label: "Partly cloudy", isRainy: false };
  if (code === 3) return { label: "Overcast", isRainy: false };
  if (code === 45 || code === 48) return { label: "Foggy", isRainy: false };
  if ([51, 53, 55, 56, 57].includes(code)) return { label: "Drizzle", isRainy: true };
  if ([61, 63, 65, 66, 67].includes(code)) return { label: "Rain", isRainy: true };
  if ([71, 73, 75, 77].includes(code)) return { label: "Snow", isRainy: false };
  if ([80, 81, 82].includes(code)) return { label: "Rain showers", isRainy: true };
  if ([85, 86].includes(code)) return { label: "Snow showers", isRainy: false };
  if ([95, 96, 99].includes(code)) return { label: "Thunderstorm", isRainy: true };
  return { label: "Cloudy", isRainy: false };
}

export function classifyWeatherBucket(input: {
  temperature_c: number;
  apparent_temperature_c: number;
  precipitation_mm: number;
  weather_code: number;
}): WeatherBucket {
  const { isRainy } = describeWmoCode(input.weather_code);
  if (isRainy || input.precipitation_mm >= 0.2) return "rainy";
  if (input.temperature_c >= 31 || input.apparent_temperature_c >= 33) return "hot";
  if (input.temperature_c <= 20 || input.apparent_temperature_c <= 19) return "cool";
  return "mild";
}

export function openMeteoWeatherProvider(fetchFn: typeof fetch = fetch): WeatherProvider {
  return {
    name: "open-meteo",
    attribution: OPEN_METEO_ATTRIBUTION,
    async fetchCurrent(city, coords, signal) {
      const url = new URL("https://api.open-meteo.com/v1/forecast");
      url.searchParams.set("latitude", String(coords.lat));
      url.searchParams.set("longitude", String(coords.lng));
      url.searchParams.set("current", "temperature_2m,apparent_temperature,precipitation,relative_humidity_2m,weather_code");
      url.searchParams.set("timezone", "Asia/Kolkata");

      const res = await fetchFn(url.toString(), {
        method: "GET",
        headers: { accept: "application/json" },
        signal,
      });
      if (!res.ok) {
        throw new Error(`Open-Meteo returned HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        current?: {
          time?: string;
          temperature_2m?: number;
          apparent_temperature?: number;
          precipitation?: number;
          relative_humidity_2m?: number;
          weather_code?: number;
        };
      };
      const cur = data?.current;
      if (!cur || typeof cur.temperature_2m !== "number" || typeof cur.weather_code !== "number") {
        throw new Error("Open-Meteo response missing current weather fields");
      }
      const temp = Number(cur.temperature_2m.toFixed(1));
      const apparent =
        typeof cur.apparent_temperature === "number" ? Number(cur.apparent_temperature.toFixed(1)) : temp;
      const precip = typeof cur.precipitation === "number" ? Number(cur.precipitation.toFixed(2)) : 0;
      const humidity = typeof cur.relative_humidity_2m === "number" ? Math.round(cur.relative_humidity_2m) : null;
      const code = Math.round(cur.weather_code);
      const { label } = describeWmoCode(code);
      const bucket = classifyWeatherBucket({
        temperature_c: temp,
        apparent_temperature_c: apparent,
        precipitation_mm: precip,
        weather_code: code,
      });

      return {
        city,
        temperature_c: temp,
        apparent_temperature_c: apparent,
        precipitation_mm: precip,
        relative_humidity: humidity,
        weather_code: code,
        condition_label: label,
        weather_bucket: bucket,
        observed_at: cur.time ? `${cur.time}+05:30` : new Date().toISOString(),
        source: "open-meteo",
        attribution: OPEN_METEO_ATTRIBUTION,
      };
    },
  };
}

interface CacheEntry {
  value: Omit<WeatherContext, "is_stale">;
  fetchedAtMs: number;
  expiresAtMs: number;
}

const MAX_STALE_AGE_MS = 6 * 60 * 60 * 1000; // Do not serve weather older than 6 hours even as stale

export function weatherService(
  clock: Clock,
  cfg: Pick<Config, "WEATHER_ENABLED" | "WEATHER_PROVIDER" | "WEATHER_CACHE_TTL_MS" | "WEATHER_TIMEOUT_MS">,
  providerOverride?: WeatherProvider,
) {
  const cache = new Map<City, CacheEntry>();
  const provider: WeatherProvider | null =
    !cfg.WEATHER_ENABLED || cfg.WEATHER_PROVIDER === "disabled"
      ? null
      : (providerOverride ?? openMeteoWeatherProvider());

  return {
    isEnabled(): boolean {
      return provider !== null;
    },
    clearCache(): void {
      cache.clear();
    },
    async getCurrentWeather(city: City): Promise<WeatherContext | null> {
      if (!provider) return null;
      const coords = CITIES[city];
      if (!coords) return null;

      const nowMs = clock.now().getTime();
      const cached = cache.get(city);
      if (cached && nowMs < cached.expiresAtMs) {
        return { ...cached.value, is_stale: false };
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), cfg.WEATHER_TIMEOUT_MS);
      try {
        const fresh = await provider.fetchCurrent(city, coords, controller.signal);
        cache.set(city, {
          value: fresh,
          fetchedAtMs: nowMs,
          expiresAtMs: nowMs + cfg.WEATHER_CACHE_TTL_MS,
        });
        return { ...fresh, is_stale: false };
      } catch {
        // Never block discovery/chat/checkout on weather failure; return bounded stale cache if safe, else null.
        if (cached && nowMs - cached.fetchedAtMs <= MAX_STALE_AGE_MS) {
          return { ...cached.value, is_stale: true };
        }
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
