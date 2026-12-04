// Quick-open benchmark (S4 gate): a 19,001-file repository (the importer takes up to 20,000) imported from a mocked GitHub, then
// cold `files.list()` after each reload, warm calls, and Mod+P to the first matching result.
// Copied into e2e/ of the checkout under test; not committed.
import { gzipSync } from "node:zlib";
import { writeFileSync } from "node:fs";
import type { Page, Route } from "@playwright/test";
import { buildTar, paxBody, type TarFixtureEntry } from "../src/importer/github/tar-writer.ts";
import { expect, test } from "./helpers";

test.setTimeout(30 * 60_000);
const SHA = "0123456789abcdef0123456789abcdef01234567";

function bigRepo(): Buffer {
  const root = "big-0123456";
  const entries: TarFixtureEntry[] = [
    { path: "pax_global_header", type: "g", bytes: paxBody({ comment: SHA }) },
    { path: `${root}/`, type: "5", mode: 0o775 },
    { path: `${root}/package.json`, bytes: JSON.stringify({ name: "big" }) },
  ];
  for (let a = 0; a < 38; a += 1) {
    for (let b = 0; b < 25; b += 1) {
      for (let c = 0; c < 20; c += 1) {
        entries.push({ path: `${root}/pkg${a}/mod${b}/f${a}_${b}_${c}.ts`, bytes: `export const v = ${c};\n` });
      }
    }
  }
  return gzipSync(buildTar(entries));
}

async function mock(page: Page, body: Buffer): Promise<void> {
  await page.route("**/api/github/**", async (route: Route) => {
    const path = new URL(route.request().url()).pathname.slice("/api/github".length);
    if (path === "/repo/acme/big")
      return route.fulfill({ json: { owner: "acme", repo: "big", defaultBranch: "main", sizeKiB: 1 } });
    if (path === "/archive/acme/big/main")
      return route.fulfill({ body, headers: { "content-type": "application/gzip" } });
    return route.fulfill({ status: 404, json: { error: "not-found", message: "missing" } });
  });
}

const listOnce = (page: Page) =>
  page.evaluate(async () => {
    const files = globalThis.sprockt?.workspace?.files;
    const start = performance.now();
    const listed = (await files?.list()) ?? [];
    return { ms: performance.now() - start, count: listed.length };
  });

const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

test("quick open on a 19,001-file import", async ({ page, browserName }) => {
  await mock(page, bigRepo());
  await page.goto("/github/acme/big");
  await expect
    .poll(
      async () => {
        if (await page.getByTestId("import-error").isVisible()) return "error";
        return /\/w\/[a-z0-9-]+$/.test(new URL(page.url()).pathname) ? "opened" : "pending";
      },
      { timeout: 20 * 60_000 },
    )
    .not.toBe("pending");
  await expect(page).toHaveURL(/\/w\/[a-z0-9-]+$/);
  await expect(page.getByTestId("save-state")).toHaveText("saved", { timeout: 20 * 60_000 });

  const cold: number[] = [];
  const warm: number[] = [];
  const palette: number[] = [];
  let count = 0;
  for (let round = 0; round < 5; round += 1) {
    await page.reload();
    await expect(page.getByTestId("save-state")).toHaveText("saved", { timeout: 120_000 });
    await expect(page.getByTestId("terminal-state")).toHaveText("ready", { timeout: 120_000 });
    const first = await listOnce(page);
    cold.push(first.ms);
    count = first.count;
    for (let i = 0; i < 3; i += 1) warm.push((await listOnce(page)).ms);
  }
  for (let round = 0; round < 5; round += 1) {
    await page.reload();
    await expect(page.getByTestId("terminal-state")).toHaveText("ready", { timeout: 120_000 });
    const target = `pkg3${round}/mod1${round}/f3${round}_1${round}_7.ts`;
    const started = await page.evaluate(() => performance.now());
    await page.keyboard.press("ControlOrMeta+p");
    await expect(page.getByTestId("wb-command-palette-input")).toBeFocused();
    await page.keyboard.type(`f3${round}_1${round}_7`);
    await expect(page.locator('[data-testid^="wb-palette-item-file:"]').first()).toHaveAttribute(
      "data-testid",
      `wb-palette-item-file:${target}`,
      { timeout: 120_000 },
    );
    palette.push((await page.evaluate(() => performance.now())) - started);
  }
  const result = {
    browser: browserName,
    files: count,
    coldListMs: { median: median(cold), samples: cold },
    warmListMs: { median: median(warm), samples: warm },
    paletteFirstResultMs: { median: median(palette), samples: palette },
  };
  console.log(JSON.stringify(result));
  writeFileSync(process.env.BENCH_OUT ?? "quick-open-bench.json", JSON.stringify(result, null, 2));
  expect(count).toBeGreaterThanOrEqual(19_001);
});
