import { defineConfig } from "vitest/config";
export default defineConfig({ test: { include: ["apps/server/test/**/*.test.ts"], globalSetup: ["apps/server/test/global-setup.ts"], fileParallelism: false, testTimeout: 20_000, hookTimeout: 60_000 } });
