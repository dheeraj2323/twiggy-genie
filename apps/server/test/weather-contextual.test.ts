// Comprehensive Weather Provider, IST Daypart, Grounded Contextual Recommendation, and Genie Integration Tests
// Covers requirements items 35–58 and 62.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
import type { Provider } from "../src/agent/provider.ts";
import { detectContextIntent } from "../src/agent/understand.ts";
import { readConfig } from "../src/config.ts";
import { contextualService, resolveDaypart } from "../src/domain/contextual.ts";
import { CITIES, type City } from "../src/domain/rules.ts";
import {
  OPEN_METEO_ATTRIBUTION,
  openMeteoWeatherProvider,
  weatherService,
  type WeatherContext,
  type WeatherProvider,
} from "../src/domain/weather.ts";
import { buildApp } from "../src/http.ts";
import { createServices } from "../src/services.ts";
import { DINNER, setup } from "./helpers.ts";

const { pool, clock, s, user } = setup();
beforeEach(() => clock.set(DINNER));
afterAll(() => pool.end());

function makeMockWeatherProvider(
  impl: (city: City, coords: { lat: number; lng: number }) => Promise<Omit<WeatherContext, "is_stale">>,
): WeatherProvider {
  return {
    name: "open-meteo",
    attribution: OPEN_METEO_ATTRIBUTION,
    async fetchCurrent(city, coords) {
      return impl(city, coords);
    },
  };
}

const sampleWeather = (
  city: City,
  overrides: Partial<Omit<WeatherContext, "is_stale">> = {},
): Omit<WeatherContext, "is_stale"> => ({
  city,
  temperature_c: 24.5,
  apparent_temperature_c: 25.0,
  precipitation_mm: 0,
  relative_humidity: 62,
  weather_code: 2,
  condition_label: "Partly cloudy",
  weather_bucket: "mild",
  observed_at: "2026-12-22T19:00+05:30",
  source: "open-meteo",
  attribution: OPEN_METEO_ATTRIBUTION,
  ...overrides,
});

describe("Weather Provider, Six-City Coordinates, Caching & Fallback (items 35–40, 54, 57, 58)", () => {
  it("35 & 36 & 57. normalizes Open-Meteo response for Bengaluru and maps all 6 official cities to verified coordinates", async () => {
    const requestedUrls: string[] = [];
    const fakeFetch = vi.fn(async (url: string | URL | Request) => {
      requestedUrls.push(String(url));
      return new Response(
        JSON.stringify({
          current: {
            time: "2026-12-22T19:00",
            temperature_2m: 21.4,
            apparent_temperature: 22.0,
            precipitation: 2.4,
            relative_humidity_2m: 84,
            weather_code: 61,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const provider = openMeteoWeatherProvider(fakeFetch);
    const ws = weatherService(
      clock,
      { WEATHER_ENABLED: true, WEATHER_PROVIDER: "open-meteo", WEATHER_CACHE_TTL_MS: 900_000, WEATHER_TIMEOUT_MS: 3000 },
      provider,
    );

    const blr = await ws.getCurrentWeather("Bengaluru");
    expect(blr).not.toBeNull();
    expect(blr!.city).toBe("Bengaluru");
    expect(blr!.temperature_c).toBe(21.4);
    expect(blr!.precipitation_mm).toBe(2.4);
    expect(blr!.condition_label).toBe("Rain");
    expect(blr!.weather_bucket).toBe("rainy");
    expect(blr!.is_stale).toBe(false);
    expect(blr!.attribution.label).toBe("Weather data by Open-Meteo");

    // Verify all 6 official cities map to verified CITIES coordinates
    const cities: City[] = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
    for (const c of cities) {
      const w = await ws.getCurrentWeather(c);
      expect(w?.city).toBe(c);
    }
    expect(requestedUrls).toHaveLength(6);
    for (const c of cities) {
      const coords = CITIES[c];
      expect(requestedUrls.some((u) => u.includes(`latitude=${coords.lat}`) && u.includes(`longitude=${coords.lng}`))).toBe(true);
    }
  });

  it("37 & 38. caches weather per city for 15 minutes and marks stale cache when upstream fails after TTL", async () => {
    let calls = 0;
    let shouldFail = false;
    const provider = makeMockWeatherProvider(async (city) => {
      calls++;
      if (shouldFail) throw new Error("Upstream 503");
      return sampleWeather(city, { temperature_c: 26 });
    });
    const ws = weatherService(
      clock,
      { WEATHER_ENABLED: true, WEATHER_PROVIDER: "open-meteo", WEATHER_CACHE_TTL_MS: 900_000, WEATHER_TIMEOUT_MS: 3000 },
      provider,
    );

    const w1 = await ws.getCurrentWeather("Mumbai");
    expect(w1?.is_stale).toBe(false);
    expect(calls).toBe(1);

    // 10 minutes later -> served from cache (0 extra calls)
    clock.advanceMinutes(10);
    const w2 = await ws.getCurrentWeather("Mumbai");
    expect(w2?.is_stale).toBe(false);
    expect(calls).toBe(1);

    // 10 more minutes later (expired) + upstream error -> returns stale cached value marked is_stale=true
    clock.advanceMinutes(10);
    shouldFail = true;
    const w3 = await ws.getCurrentWeather("Mumbai");
    expect(w3?.is_stale).toBe(true);
    expect(w3?.temperature_c).toBe(26);
    expect(calls).toBe(2);
  });

  it("39, 40, 54, 58. timeout, provider error, and disabled weather fall back cleanly to time-only suggestions without fabricating weather", async () => {
    const failingProvider = makeMockWeatherProvider(async () => {
      throw new Error("ETIMEDOUT");
    });
    const wsFail = weatherService(
      clock,
      { WEATHER_ENABLED: true, WEATHER_PROVIDER: "open-meteo", WEATHER_CACHE_TTL_MS: 900_000, WEATHER_TIMEOUT_MS: 50 },
      failingProvider,
    );
    const ctxFail = contextualService(pool, clock, { HOURS_MODE: "strict" }, wsFail);
    const u = await user({ city: "Bengaluru", diet: "veg" });
    const resFail = await ctxFail.recommend(u);
    expect(resFail.weather).toBeNull();
    expect(resFail.weather_mode).toBe("time_only");
    expect(resFail.recommendations.length).toBeGreaterThan(0);

    // Disabled config
    const wsDisabled = weatherService(clock, {
      WEATHER_ENABLED: false,
      WEATHER_PROVIDER: "disabled",
      WEATHER_CACHE_TTL_MS: 900_000,
      WEATHER_TIMEOUT_MS: 3000,
    });
    expect(wsDisabled.isEnabled()).toBe(false);
    const ctxDisabled = contextualService(pool, clock, { HOURS_MODE: "strict" }, wsDisabled);
    const resDisabled = await ctxDisabled.recommend(u);
    expect(resDisabled.weather).toBeNull();
    expect(resDisabled.weather_mode).toBe("time_only");
    expect(resDisabled.recommendations.length).toBeGreaterThan(0);
  });
});

describe("IST Daypart, Grounded Ranking, Hard Safety & Genie Integration (items 41–56, 62)", () => {
  it("41. resolves dayparts strictly in Asia/Kolkata regardless of UTC input format", () => {
    expect(resolveDaypart(new Date("2026-12-22T04:45:00Z")).id).toBe("breakfast"); // 10:15 IST
    expect(resolveDaypart(new Date("2026-12-22T07:30:00Z")).id).toBe("lunch"); // 13:00 IST
    expect(resolveDaypart(new Date("2026-12-22T11:30:00Z")).id).toBe("evening_snacks"); // 17:00 IST
    expect(resolveDaypart(new Date("2026-12-22T14:30:00Z")).id).toBe("dinner"); // 20:00 IST
    expect(resolveDaypart(new Date("2026-12-22T18:00:00Z")).id).toBe("late_night"); // 23:30 IST
  });

  it("42–48. breakfast, lunch, dinner, rainy, hot weather, closed restaurants, and overnight hours across midnight", async () => {
    const u = await user({ city: "Bengaluru", diet: "veg", budget: 1000 });

    // 42. Breakfast (10:15 IST -> 10:00-23:00 restaurants open)
    clock.set("2026-12-22T10:15:00+05:30");
    const wsMild = weatherService(clock, { WEATHER_ENABLED: true, WEATHER_PROVIDER: "open-meteo", WEATHER_CACHE_TTL_MS: 900_000, WEATHER_TIMEOUT_MS: 3000 }, makeMockWeatherProvider(async (c) => sampleWeather(c)));
    const ctxMild = contextualService(pool, clock, { HOURS_MODE: "strict" }, wsMild);
    const bfast = await ctxMild.recommend(u);
    expect(bfast.daypart.id).toBe("breakfast");
    expect(bfast.recommendations.length).toBeGreaterThan(0);

    // 43. Lunch (13:00 IST)
    clock.set("2026-12-22T13:00:00+05:30");
    const lunch = await ctxMild.recommend(u);
    expect(lunch.daypart.id).toBe("lunch");
    expect(lunch.recommendations.length).toBeGreaterThan(0);

    // 44 & 45. Rainy Dinner (20:00 IST)
    clock.set("2026-12-22T20:00:00+05:30");
    const wsRain = weatherService(
      clock,
      { WEATHER_ENABLED: true, WEATHER_PROVIDER: "open-meteo", WEATHER_CACHE_TTL_MS: 900_000, WEATHER_TIMEOUT_MS: 3000 },
      makeMockWeatherProvider(async (c) => sampleWeather(c, { condition_label: "Rain", weather_code: 63, precipitation_mm: 4.5, weather_bucket: "rainy", temperature_c: 20.5 })),
    );
    const rainy = await contextualService(pool, clock, { HOURS_MODE: "strict" }, wsRain).recommend(u);
    expect(rainy.daypart.id).toBe("dinner");
    expect(rainy.weather?.weather_bucket).toBe("rainy");
    expect(rainy.recommendations.length).toBeGreaterThan(0);
    expect(rainy.recommendations.every((r) => r.dish_id.startsWith("D"))).toBe(true);

    // 46. Hot weather (36°C)
    const wsHot = weatherService(
      clock,
      { WEATHER_ENABLED: true, WEATHER_PROVIDER: "open-meteo", WEATHER_CACHE_TTL_MS: 900_000, WEATHER_TIMEOUT_MS: 3000 },
      makeMockWeatherProvider(async (c) => sampleWeather(c, { condition_label: "Clear sky", weather_code: 0, weather_bucket: "hot", temperature_c: 36.2, apparent_temperature_c: 39.0 })),
    );
    const hot = await contextualService(pool, clock, { HOURS_MODE: "strict" }, wsHot).recommend(u);
    expect(hot.weather?.weather_bucket).toBe("hot");
    expect(hot.recommendations.length).toBeGreaterThan(0);

    // 47. Closed restaurants excluded (06:30 IST -> all restaurants closed)
    clock.set("2026-12-22T06:30:00+05:30");
    const closed = await ctxMild.recommend(u);
    expect(closed.recommendations).toHaveLength(0);
    expect(closed.empty_reason).toMatch(/No restaurants in Bengaluru are currently open/i);

    // 48. Overnight hours across midnight (00:30 IST -> Hyderabad has open 18:00-02:00 restaurants; Bengaluru has none!)
    clock.set("2026-12-23T00:30:00+05:30");
    const lateBlr = await ctxMild.recommend(u);
    expect(lateBlr.daypart.id).toBe("late_night");
    expect(lateBlr.recommendations).toHaveLength(0);
    const hydUser = await user({ city: "Hyderabad", diet: "veg", budget: 1000 });
    const lateHyd = await ctxMild.recommend(hydUser);
    expect(lateHyd.daypart.id).toBe("late_night");
    expect(lateHyd.recommendations.length).toBeGreaterThan(0);
    expect(lateHyd.recommendations.every((r) => r.open_hours === "18:00-02:00")).toBe(true);
  });

  it("49–56. enforces diet, allergens, budget, ETA, honest empty state, authenticated profile city, and zero cart mutations", async () => {
    const ws = weatherService(
      clock,
      { WEATHER_ENABLED: true, WEATHER_PROVIDER: "open-meteo", WEATHER_CACHE_TTL_MS: 900_000, WEATHER_TIMEOUT_MS: 3000 },
      makeMockWeatherProvider(async (c) => sampleWeather(c)),
    );
    const ctx = contextualService(pool, clock, { HOURS_MODE: "strict" }, ws);

    // 49 & 50 & 51 & 52. Jain + peanut + dairy allergen + tight budget + ETA
    const strictUser = await user({ city: "Hyderabad", diet: "jain", allergens: ["peanut", "dairy"], budget: 350 });
    const res = await ctx.recommend(strictUser, { max_eta_minutes: 45 });
    expect(res.city).toBe("Hyderabad"); // 56. Uses authenticated profile city
    for (const r of res.recommendations) {
      expect(r.veg_type).toBe("veg");
      expect(r.jain_friendly).toBe(true);
      expect(r.allergens).not.toBeNull();
      expect(r.allergens).not.toContain("peanut");
      expect(r.allergens).not.toContain("dairy");
      expect(r.price).toBeLessThanOrEqual(350);
      expect(r.eta_minutes).toBeLessThanOrEqual(45);
    }

    // 53. Impossible budget produces honest empty_reason
    const empty = await ctx.recommend(strictUser, { max_price: 5 });
    expect(empty.recommendations).toHaveLength(0);
    expect(empty.empty_reason).toMatch(/No open dishes in Hyderabad match/i);

    // 55. Zero cart mutation occurred
    expect((await s.orders.viewCart(strictUser)).items).toHaveLength(0);

    // Verify authenticated HTTP endpoint uses profile city
    const svcWithMock = createServices(pool, clock, readConfig({}), { weatherProvider: makeMockWeatherProvider(async (c) => sampleWeather(c)) });
    const app = await buildApp(svcWithMock);
    try {
      const reg = await app.inject({
        method: "POST",
        url: "/api/auth/register",
        headers: { origin: "http://localhost:3001" },
        payload: { email: `wx_${Date.now()}@example.com`, password: "password123", diet: "veg", allergens: [], city: "Chennai", budget: 400 },
      });
      const token = reg.json().token as string;
      const httpRes = await app.inject({
        method: "GET",
        url: "/api/recommendations/contextual",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(httpRes.statusCode).toBe(200);
      expect(httpRes.json().city).toBe("Chennai");
      expect(httpRes.json().weather.attribution.label).toBe("Weather data by Open-Meteo");
    } finally {
      await app.close();
    }
  });

  it("62. Genie injects weather context ONLY on weather/time queries and leads cleanly to search_restaurants MCP tool", async () => {
    expect(detectContextIntent("What should I eat on a rainy evening?")).toEqual({ needsWeather: true, needsDaypart: true });
    expect(detectContextIntent("Suggest breakfast options")).toEqual({ needsWeather: false, needsDaypart: true });
    expect(detectContextIntent("Order 2 Mysore Masala Dosa")).toEqual({ needsWeather: false, needsDaypart: false });

    const weatherCalls: City[] = [];
    const svc = createServices(pool, clock, readConfig({}), {
      weatherProvider: makeMockWeatherProvider(async (city) => {
        weatherCalls.push(city);
        return sampleWeather(city, { condition_label: "Rain", weather_code: 63, weather_bucket: "rainy", precipitation_mm: 3.2, temperature_c: 21.0 });
      }),
    });

    const seenSystems: string[] = [];
    let step = 0;
    const mockProv: Provider = {
      name: "mock",
      model: "mock",
      async generate(r) {
        seenSystems.push(r.system);
        step++;
        if (step === 1) return { text: "Sure, what kind of food do you like?", toolCalls: [], usage: { input: 5, output: 5 } };
        if (step === 2) return { text: "", toolCalls: [{ id: "c1", name: "search_restaurants", args: { diet: "veg", limit: 2 } }], usage: { input: 5, output: 5 } };
        return { text: "Here are comforting open vegetarian options in Bengaluru for this rainy evening.", toolCalls: [], usage: { input: 5, output: 5 } };
      },
    };

    const g = genieService(svc, mockProv);
    const u = await user({ city: "Bengaluru", diet: "veg" });

    // Ordinary turn -> MUST NOT fetch weather or inject weather block
    const ev1: GenieEvent[] = [];
    await g.chat(u, undefined, "I am hungry", (e) => ev1.push(e));
    expect(weatherCalls).toHaveLength(0);
    expect(seenSystems[0]).not.toContain("Weather & Time Context");

    // Weather-aware turn -> fetches profile city weather, injects context, calls existing search_restaurants MCP tool
    const ev2: GenieEvent[] = [];
    await g.chat(u, undefined, "What should I eat on a rainy evening?", (e) => ev2.push(e));
    expect(weatherCalls).toEqual(["Bengaluru"]);
    expect(seenSystems[1]).toContain("Weather & Time Context");
    expect(seenSystems[1]).toContain("Weather data by Open-Meteo");
    expect(ev2.some((e) => e.type === "tool" && e.name === "search_restaurants" && e.ok)).toBe(true);
  });
});
