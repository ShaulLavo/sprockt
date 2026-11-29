import { defineConfig, devices } from "@playwright/test";
import { E2E_PORT as port, PREVIEW_DOMAIN, TWO_BUILDS_ORIGIN, TWO_BUILDS_PORT } from "./e2e/origins";

// The suite uses optimized builds on the persistent IndexedDB filesystem. Only e2e mode
// installs the Playwright fixture. SPROCKT_E2E_PORT picks the port when the default is taken.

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
  webServer: [
    {
      command: [
        "env VITE_SPROCKT_PREVIEWS=mounted VITE_SPROCKT_PREVIEW_DOMAIN= bun run build --mode e2e --outDir dist-e2e --logLevel warn",
        `bun run preview --outDir dist-e2e --port ${port}`,
      ].join(" && "),
      url: `http://localhost:${port}`,
      reuseExistingServer: false,
      timeout: 600_000,
    },
    // The app built twice more, and one origin that serves any of the builds
    // (scripts/serve-builds.ts): without previews, for e2e/previews-off.spec.ts, which moves a
    // browser from the build with previews to the one without, as a new deploy would; and with
    // isolated previews, for e2e/isolated-preview.spec.ts. That build names the server's own
    // port as its preview domain, and the server answers as the preview hosts too.
    {
      command: [
        `env VITE_SPROCKT_PREVIEWS= VITE_SPROCKT_PREVIEW_DOMAIN= bunx vite build --outDir dist-previews-off --logLevel warn`,
        `env VITE_SPROCKT_PREVIEWS= VITE_SPROCKT_PREVIEW_DOMAIN=${PREVIEW_DOMAIN} bunx vite build --mode e2e --outDir dist-isolated --logLevel warn`,
        `bun scripts/serve-builds.ts --port ${TWO_BUILDS_PORT}`,
      ].join(" && "),
      url: TWO_BUILDS_ORIGIN,
      reuseExistingServer: false,
      // A hang cap for the two builds, not a speed target.
      timeout: 600_000,
    },
  ],
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
