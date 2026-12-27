import type pg from "pg";
import type { ProviderHealthManager } from "./agent/failover.ts";
import type { Clock } from "./clock.ts";
import type { Config } from "./config.ts";
import { authService, getProfile } from "./domain/auth.ts";
import { catalogService } from "./domain/catalog.ts";
import { contextualService } from "./domain/contextual.ts";
import { dietService } from "./domain/diet.ts";
import { discoverService } from "./domain/discover.ts";
import { groupOrderService } from "./domain/groupOrders.ts";
import { orderService } from "./domain/orders.ts";
import { rewardsService } from "./domain/rewards.ts";
import { voiceService, type VoiceTranscriber } from "./domain/voice.ts";
import { weatherService, type WeatherProvider } from "./domain/weather.ts";
export function createServices(
  pool: pg.Pool,
  clock: Clock,
  cfg: Config,
  overrides: { voiceTranscriber?: VoiceTranscriber; providerHealth?: ProviderHealthManager; weatherProvider?: WeatherProvider } = {},
) {
  const diet = dietService(pool, clock);
  const orders = orderService(pool, clock, cfg);
  const weather = weatherService(clock, cfg, overrides.weatherProvider);
  return {
    pool,
    clock,
    cfg,
    auth: authService(pool, clock),
    catalog: catalogService(pool, clock, cfg),
    diet,
    discover: discoverService(pool, clock, cfg, diet),
    orders,
    groups: groupOrderService(pool, clock, cfg, orders),
    weather,
    contextual: contextualService(pool, clock, cfg, weather),
    rewards: rewardsService(pool, clock, diet),
    voice: voiceService(cfg, overrides.voiceTranscriber, pool, overrides.providerHealth),
    profile: (userId: string) => getProfile(pool, userId),
  };
}
export type Services = ReturnType<typeof createServices>;
