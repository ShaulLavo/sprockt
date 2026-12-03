import { expect, type Page } from "@playwright/test";
import { startBootTiming } from "../boot-timing.ts";
import { SELECTORS } from "../selectors.ts";
import { editorLines, showPhonePane } from "../workbench-ui.ts";
import { waitForWorkbenchReady, type AgentScenario } from "./types.ts";

const CATALOG_REPO = "https://github.com/darkmatter/canonical/tree/3278b2558e7771685f56464d7655f4628919fadd";
const VITE_REPO =
  "https://github.com/vitejs/vite/tree/dd44573ca4df1546d8da17b6956d6a8b1e4cf821/packages/create-vite/template-vanilla-ts";
const INSTALL_REPORT = "sprockt-install-proof.txt";
const READ_INSTALLED_PACKAGES = `bun -e '
const manifest = (name) => Bun.file("node_modules/" + name + "/package.json").json();
await Bun.write("${INSTALL_REPORT}", [
  "catalog " + (await manifest("effect")).version,
  "override " + (await manifest("@effect/platform-node-shared")).version,
  "workspace " + (await manifest("@repo/web-core")).name,
].join("\\n"));
'`.replaceAll("\n", " ");

async function openRepo(page: Page, baseUrl: string, repo: string, timeout: number) {
  await page.goto(baseUrl);
  await page.locator(SELECTORS.landing.repoInput).fill(repo);
  const timing = startBootTiming();
  await page.locator(SELECTORS.landing.repoSubmit).click();
  await page.waitForURL(/\/w\/[a-z0-9-]+$/, { timeout });
  timing.mark("importedMs");
  await waitForWorkbenchReady(page, timeout);
  timing.mark("workbenchReadyMs");
  return timing;
}

async function verifyInstalledPackages(page: Page, timeout: number): Promise<void> {
  await showPhonePane(page, "Terminal");
  await page.locator(SELECTORS.terminal.newTab).click();
  await expect(page.locator(SELECTORS.terminal.state)).toHaveText("ready", { timeout });
  await page.locator(SELECTORS.terminal.host).click();
  await page.keyboard.type(READ_INSTALLED_PACKAGES);
  await page.keyboard.press("Enter");

  await page.locator(SELECTORS.workbench.commandPaletteButton).click();
  await page.locator(SELECTORS.workbench.commandPaletteInput).fill(INSTALL_REPORT);
  await page.getByRole("option", { name: INSTALL_REPORT, exact: true }).click({ timeout });
  await expect(page.locator(SELECTORS.editor.activeFile)).toHaveText(INSTALL_REPORT);
  await expect(editorLines(page)).toHaveText(
    ["catalog 4.0.0-beta.102", "override 4.0.0-beta.102", "workspace @repo/web-core"],
    { timeout },
  );
}

async function installCatalogWorkspace(page: Page, baseUrl: string, timeout: number) {
  const timing = await openRepo(page, baseUrl, CATALOG_REPO, timeout);
  // The first-open command starts the dev script after install succeeds. A dev script that
  // exits leaves the install output in the preview pane.
  await page.waitForFunction(
    ({ task, taskOutput }) =>
      document.querySelector(task)?.getAttribute("data-status") === "running" ||
      /\d+ packages installed/.test(document.querySelector(taskOutput)?.textContent ?? ""),
    SELECTORS.preview,
    { timeout },
  );
  timing.mark("installedMs");
  await verifyInstalledPackages(page, timeout);
  return timing.report(page);
}

async function serveImportedViteApp(page: Page, baseUrl: string, timeout: number) {
  const timing = await openRepo(page, baseUrl, VITE_REPO, timeout);
  await showPhonePane(page, "Files");
  await expect(page.locator(SELECTORS.explorer.tree)).toContainText("bun.lock", { timeout });
  timing.mark("installLockfileMs");
  await expect(page.locator(SELECTORS.preview.port)).toHaveValue("5173", { timeout });
  timing.mark("serverListeningMs");

  await showPhonePane(page, "Preview");
  const frame = page.frameLocator(SELECTORS.preview.frame);
  await expect(frame.getByRole("heading", { name: "Vite + TypeScript" })).toBeVisible({ timeout });
  timing.mark("previewRenderedMs");
  await frame.getByRole("button", { name: "count is 0" }).click();
  await expect(frame.getByRole("button", { name: "count is 1" })).toBeVisible({ timeout });
  return timing.report(page);
}

export async function importRealRepo(page: Page, baseUrl: string, timeout: number) {
  const coldCatalogImport = await installCatalogWorkspace(page, baseUrl, timeout);
  const vitePreviewInReusedContext = await serveImportedViteApp(page, baseUrl, timeout);
  return { coldCatalogImport, vitePreviewInReusedContext };
}

export const githubRealRepoScenario: AgentScenario = {
  name: "github-real-repo",
  description:
    "Install a pinned GitHub monorepo with catalogs and overrides, then import and run a Vite app.",
  readOnly: false,
  live: true,
  async run({ page, baseUrl, args, evidence }) {
    const report = await importRealRepo(page, baseUrl, args.timeoutMs);
    evidence.writeJson("cold-boot.json", report);
    evidence.notes.push(
      "Bun installed the catalog and override versions, linked the workspace package, and served the imported Vite app.",
    );
    await evidence.capture(page, "github-repo-installed-and-running");
    evidence.writeJson("layout.json", await evidence.snapshotLayout(page));
  },
};
