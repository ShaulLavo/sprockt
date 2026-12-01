import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, newWorkspace, test, writeFile } from "./helpers";
import { clickInPreview, expectPreviewText, inPreview, PROBE } from "./preview-probe";

/** The Vite + React starter that bun-wasm tests against, read from the installed package. */
const TEMPLATE = join(import.meta.dirname, "../node_modules/bun-wasm/sandbox/template");

function templateFiles(): Record<string, string> {
  const names = readdirSync(TEMPLATE, { recursive: true, encoding: "utf8" });
  const files = names.filter((name) => statSync(join(TEMPLATE, name)).isFile());
  return Object.fromEntries(files.map((name) => [name, readFileSync(join(TEMPLATE, name), "utf8")]));
}

async function writeFiles(page: Page, files: Record<string, string>): Promise<void> {
  await page.waitForFunction(() => globalThis.sprockt?.workspace !== undefined);
  await page.evaluate((all) => globalThis.sprockt?.workspace?.files.writeMany(all), files);
}

test.beforeEach(({ browserName }) => {
  // About one run in ten under heavy load in Playwright's WebKit, `bun install` finishes and Vite
  // never starts listening. Plain Bun.serve tests run in WebKit.
  test.fixme(browserName === "webkit", "Vite sometimes never starts under Bun in Playwright's WebKit");
});

test("Vite hot reload on isolated preview origin: an edit updates in place and keeps state", async ({
  page,
}) => {
  test.setTimeout(900_000);
  const patient = { timeout: 600_000 };

  await newWorkspace(page);
  const files = templateFiles();
  const html = (files["index.html"] ?? "").replace("</head>", '<script src="/probe.js"></script></head>');
  await writeFiles(page, { ...files, "index.html": html, "public/probe.js": PROBE });

  await page.getByTestId("preview-task").click();
  await expect(page.getByTestId("wb-preview-port-select")).toHaveValue("5173", patient);
  await expect(page.getByTestId("preview-task")).toHaveAttribute("data-status", "running");
  await expect(page.getByTestId("dev-server")).toHaveText(":5173");

  const address = new URL((await page.getByTestId("wb-preview-iframe").getAttribute("src")) ?? "");
  expect(address.host).toMatch(/^[a-z2-7]{52}-5173-pv\.localhost:\d+$/);
  await expectPreviewText(page, "h1", "Hello from bun.wasm", patient);
  expect(await inPreview(page, () => location.pathname)).toBe("/");

  await clickInPreview(page, "button");
  await clickInPreview(page, "button");
  await expectPreviewText(page, "button", "count is 2");

  const source = files["src/App.tsx"] ?? "";
  await writeFile(page, "src/App.tsx", source.replace("Hello from bun.wasm", "Edited while running"));
  await expectPreviewText(page, "h1", "Edited while running", patient);
  // The counter kept its value: the module was swapped in place, the page was not reloaded.
  await expectPreviewText(page, "button", "count is 2");

  await page.getByTestId("dev-server").getByRole("button", { name: "Stop dev server" }).click();
  await expect(page.getByTestId("preview-task")).toHaveAttribute("data-status", "stopped");
  await expect(page.getByTestId("wb-preview-port-select")).toHaveCount(0);
  await expect(page.getByTestId("dev-server")).toHaveCount(0);
});
