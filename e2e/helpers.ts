import { expect, test as base, type Page } from "@playwright/test";
import { AUTOSAVE_SETTING_KEY } from "../src/editor/autosave";
import { retryStalledFirstNavigations } from "./webkit-coop-stall";

/**
 * Where the workbench stood when a test failed: a test that times out while waiting says
 * nothing about why, and "still booting", "boot failed" and "open elsewhere" look the same.
 */
async function workbenchState(page: Page): Promise<string> {
  const read = page.evaluate(() => {
    const parts = [
      `path=${location.pathname}`,
      `stage=${document.querySelector("[data-testid=workbench]")?.getAttribute("data-stage")}`,
      `workspace=${globalThis.sprockt?.workspace !== undefined}`,
      `terminal=${document.querySelector("[data-testid=terminal-state]")?.textContent}`,
      `boot-error=${document.querySelector("[data-testid=boot-error]")?.textContent}`,
      `asks=${document.querySelector("[data-testid=workspace-busy]") !== null}`,
    ];
    // The preview as the page has it: its port, where its frame points and what the frame shows.
    const frame = document.querySelector<HTMLIFrameElement>("[data-testid=wb-preview-iframe]");
    const port = document.querySelector<HTMLSelectElement>("[data-testid=wb-preview-port-select]");
    const task = document.querySelector("[data-testid=preview-task]");
    const output = document.querySelector("[data-testid=preview-task-output]")?.textContent ?? "";
    let frameAt: string | undefined;
    let frameHeading: string | null | undefined;
    try {
      frameAt = frame?.contentWindow?.location.href;
      frameHeading = frame?.contentDocument?.querySelector("h1")?.textContent;
    } catch {
      frameAt = "cross-origin";
    }
    const preview = [
      `task=${task?.getAttribute("data-status")}`,
      // A dev server that never listened says why in the end of its output.
      `task-output=${JSON.stringify(output.slice(-400))}`,
      `preview-port=${port?.value}`,
      `frame-src=${frame?.getAttribute("src")}`,
      `frame-at=${frameAt}`,
      `frame-heading=${frameHeading}`,
    ];
    return parts.concat(preview).join(" ");
  });
  const silent = new Promise<string>((resolve) => setTimeout(resolve, 5000, "the page did not answer"));
  const state = await Promise.race([read, silent]).catch(
    (error: Error) => `the page could not be read: ${error.message}`,
  );
  // The frames as the test runner has them, which is what a frame locator searches. Playwright's
  // Firefox driver has lost a frame that sat on a blank document before it navigated: the page
  // showed the preview and this list still said about:blank. The pane no longer makes such a
  // frame; if this line shows the difference again, that driver problem is back.
  const frames = page.frames().map((frame) => frame.url());
  return `${state} runner-frames=${frames.join(",")}`;
}

/**
 * Every spec imports `test` from here. When a test fails, the page's errors are attached to the
 * report, because a boot failure in a worker is otherwise invisible. In WebKit, a page's first
 * navigation that never commits is retried and annotated (`webkit-coop-stall.ts`).
 */
export const test = base.extend<{ pageErrors: string[] }>({
  context: async ({ context, browserName }, use, testInfo) => {
    if (browserName === "webkit") {
      retryStalledFirstNavigations(context, (url, attempt) => {
        const description = `${url} did not commit (attempt ${attempt}); retried`;
        testInfo.annotations.push({ type: "webkit-coop-stall", description });
        console.warn(`[webkit] ${testInfo.title}: ${description}`);
      });
    }
    await use(context);
  },
  pageErrors: [
    async ({ page }, use, testInfo) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(`console: ${message.text()}`);
      });
      await use(errors);
      if (testInfo.status === testInfo.expectedStatus) return;
      console.error(`[${testInfo.project.name}] ${testInfo.title}: ${await workbenchState(page)}`);
      if (errors.length === 0) return;
      await testInfo.attach("page-errors", { body: errors.join("\n"), contentType: "text/plain" });
      console.error(`[${testInfo.project.name}] page errors:\n${errors.join("\n")}`);
    },
    { auto: true },
  ],
});

export { expect };

/**
 * Turns autosave off in every page of the test's browser context, before anything loads: for tests
 * that need typed text to stay unsaved until they save it (conflicts, unsaved drafts, Ctrl+S).
 */
export async function withoutAutosave(page: Page): Promise<void> {
  await page.context().addInitScript((key) => {
    // Frames without storage (a sandboxed preview) have nothing to turn off.
    try {
      localStorage.setItem(key, "off");
    } catch {}
  }, AUTOSAVE_SETTING_KEY);
}

/** Opens a new workspace from the landing page and returns its id. */
export async function newWorkspace(page: Page): Promise<string> {
  await page.goto("/");
  await page.getByTestId("new-workspace").click();
  await expect(page).toHaveURL(/\/w\/[a-z0-9]+$/);
  return new URL(page.url()).pathname.slice("/w/".length);
}

/** The text on the terminal's screen. The terminal draws on a canvas, so it is read from the app. */
export function terminalText(page: Page): Promise<string> {
  return page.evaluate(() => (globalThis.sprockt?.terminalLines() ?? []).join("\n"));
}

export function editorText(page: Page): Promise<string | undefined> {
  return page.evaluate(() => globalThis.sprockt?.editorText());
}

/** Opens a file from the explorer and waits until the editor shows it. */
export async function openFile(page: Page, name: string): Promise<void> {
  await page.getByTestId("file-tree").getByRole("treeitem", { name, exact: true }).click();
  await expect(page.getByTestId("editor-file")).toHaveText(name);
}

/** Types at the end of the document in the editor. */
export async function typeInEditor(page: Page, text: string): Promise<void> {
  await page.getByTestId("editor").click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(text);
}

/** Writes a project file through the app's file service, as a pane would. */
export async function writeFile(page: Page, path: string, text: string): Promise<void> {
  // The session exists only once the workspace has booted; writing before that wrote nothing.
  await expect.poll(() => page.evaluate(() => globalThis.sprockt?.workspace !== undefined)).toBe(true);
  await page.evaluate(([file, content]) => globalThis.sprockt!.workspace!.files.write(file, content), [
    path,
    text,
  ] as const);
}

/** Waits for the shell prompt, then types a command and presses Enter. */
export async function runInTerminal(page: Page, command: string): Promise<void> {
  await expect(page.getByTestId("terminal-state")).toHaveText("ready");
  await page.locator(".wb-terminal-stage").click();
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
}
