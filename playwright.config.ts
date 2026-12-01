import { defineConfig, devices } from "@playwright/test";
import { E2E_PORT as port } from "./e2e/origins";

// The suite uses a single isolated-preview build on the persistent IndexedDB filesystem. Only e2e
// mode installs the Playwright fixture. SPROCKT_E2E_PORT picks the port when the default is taken.

export default defineConfig({
  testDir: "e2e",
  // A hang cap, not a speed target: a cold start downloads and compiles an 18 MB guest set.
  timeout: 240_000,
  expect: { timeout: 120_000 },
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: {
    baseURL: `http://localhost:${port}`,
    trace: "retain-on-failure",
  },
  webServer: {
    command: [
      "env VITE_SPROCKT_PREVIEW_DOMAIN=localhost bun run build --mode e2e --outDir dist-e2e --logLevel warn",
      `bun run preview --outDir dist-e2e --host localhost --port ${port}`,
    ].join(" && "),
    url: `http://localhost:${port}`,
    reuseExistingServer: false,
    timeout: 600_000,
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
