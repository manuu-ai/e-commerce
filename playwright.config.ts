import { defineConfig } from "@playwright/test";
// Runs against `pnpm dev:all` (gateway :4000) + `pnpm --filter @platform/web dev` (:3000).
export default defineConfig({ testDir: "e2e", timeout: 60_000, workers: 1, use: { baseURL: "http://localhost:3000", headless: true }, reporter: [["list"], ["json", { outputFile: "e2e/results.json" }]] });
