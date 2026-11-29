import type { Page } from "@playwright/test";
import { SELECTORS } from "./selectors.ts";

export async function showPhonePane(page: Page, pane: Parameters<typeof SELECTORS.workbench.paneButton>[0]) {
  await page.locator(SELECTORS.workbench.statusBar).waitFor({ state: "attached" });
  const button = page.locator(SELECTORS.workbench.paneButton(pane));
  if (await button.isVisible()) await button.click();
}

export async function createExplorerFile(page: Page, name: string): Promise<void> {
  await showPhonePane(page, "Files");
  await page.locator(SELECTORS.explorer.newFile).click();
  const input = page.locator(SELECTORS.explorer.input);
  await input.fill(name);
  await input.press("Enter");
}

export async function openExplorerFile(page: Page, name: string, timeout: number): Promise<void> {
  await showPhonePane(page, "Files");
  await page.locator(SELECTORS.explorer.tree).getByRole("treeitem", { name, exact: true }).click({ timeout });
}

export function editorLines(page: Page) {
  return page
    .locator(SELECTORS.editor.root)
    .locator(SELECTORS.editor.row)
    .filter({ hasText: /\S/, visible: true });
}
