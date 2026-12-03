import type { Page } from "@playwright/test";
import {
  editorText,
  expect,
  newWorkspace,
  openFile,
  runInTerminal,
  terminalText,
  test,
  typeInEditor,
  withoutAutosave,
  writeFile,
} from "./helpers";
import { clickInPreview, expectPreviewText, PROBE } from "./preview-probe";

async function pressMod(page: Page, shortcut: string): Promise<void> {
  const mac = await page.evaluate(() => /mac/i.test(`${navigator.platform} ${navigator.userAgent}`));
  await page.keyboard.press(shortcut.replace("Mod+", mac ? "Meta+" : "Control+"));
}

test("workbench hotkeys toggle panes and Mod+Shift+P opens command mode", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await newWorkspace(page);
  await expect(page.getByTestId("terminal-state")).toHaveText("ready");

  await pressMod(page, "Mod+b");
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-explorer", "closed");
  await pressMod(page, "Mod+b");
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-explorer", "open");

  await pressMod(page, "Mod+j");
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "hidden");
  await expect(page.locator("#wb-slot-terminal")).toBeHidden();
  await pressMod(page, "Mod+j");
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "open");
  await expect(page.locator("#wb-slot-terminal")).toBeVisible();

  await page.locator(".wb-terminal-stage").click();
  await page.keyboard.type("echo shortcut-proe");
  await page.keyboard.press("Control+b");
  await page.keyboard.type("b");
  await page.keyboard.press("Control+j");
  await expect.poll(() => terminalText(page)).toMatch(/^shortcut-probe\s*$/m);
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-explorer", "open");
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "open");

  await pressMod(page, "Mod+Shift+p");
  await expect(page.getByTestId("wb-command-palette")).toBeVisible();
  await expect(page.getByTestId("wb-command-palette-input")).toHaveValue(">");
  await expect(page.locator('[data-testid^="wb-palette-item-command:"]').first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("wb-command-palette")).toHaveCount(0);

  // Tab cycling and EditorPane-scoped Mod+F from the tab bar work through the unified dispatcher.
  await writeFile(page, "first.ts", "export const first = 1;\n");
  await writeFile(page, "second.ts", "export const second = 2;\n");
  await openFile(page, "first.ts");
  await openFile(page, "second.ts");
  await expect(page.locator('[data-testid="editor-tab"][data-path="second.ts"]')).toHaveAttribute(
    "data-active",
    "true",
  );
  const mac = await page.evaluate(() => /mac/i.test(`${navigator.platform} ${navigator.userAgent}`));
  await page.keyboard.press(mac ? "Meta+Alt+ArrowLeft" : "Control+PageUp");
  await expect(page.locator('[data-testid="editor-tab"][data-path="first.ts"]')).toHaveAttribute(
    "data-active",
    "true",
  );
  const findWidget = page.locator(
    ".sg-find-widget, [data-singapore-find], input[aria-label*='Find' i], input[placeholder*='Find' i]",
  );
  await page.locator('[data-testid="editor-tab"][data-path="first.ts"] [role="tab"]').focus();
  await pressMod(page, "Mod+f");
  await expect(findWidget).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(findWidget).toBeHidden();

  // Inside Singapore's text surface, Mod+F reaches Singapore directly so pressing it twice toggles Find.
  await page.getByTestId("editor").click();
  await expect.poll(() => editorHasFocus(page)).toBe(true);
  await pressMod(page, "Mod+f");
  await expect(findWidget).toBeVisible();
  await page.getByTestId("editor").click();
  await expect.poll(() => editorHasFocus(page)).toBe(true);
  await pressMod(page, "Mod+f");
  await expect(findWidget).toBeHidden();
});

test("closing a dirty tab opens the Sheet & Biro save dialog and tab context menu closes others", async ({
  page,
}) => {
  await withoutAutosave(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await newWorkspace(page);
  await writeFile(page, "alpha.ts", "export const a = 1;\n");
  await writeFile(page, "beta.ts", "export const b = 2;\n");

  await openFile(page, "alpha.ts");
  await expect.poll(() => editorText(page)).toBe("export const a = 1;\n");
  await openFile(page, "beta.ts");
  await expect.poll(() => editorText(page)).toBe("export const b = 2;\n");

  await typeInEditor(page, "// edited");
  await expect(page.locator('[data-testid="editor-tab"][data-path="beta.ts"]')).toHaveAttribute(
    "data-dirty",
    "true",
  );

  // Close dirty tab -> custom dialog appears; Cancel keeps tab open.
  await page.getByRole("button", { name: "Close beta.ts" }).click();
  await expect(page.getByTestId("wb-unsaved-dialog")).toBeVisible();
  await page.getByTestId("wb-unsaved-cancel").click();
  await expect(page.getByTestId("wb-unsaved-dialog")).toHaveCount(0);
  await expect(page.locator('[data-testid="editor-tab"][data-path="beta.ts"]')).toBeVisible();

  // Save & Close persists the edit and closes the tab.
  await page.getByRole("button", { name: "Close beta.ts" }).click();
  await page.getByTestId("wb-unsaved-save").click();
  await expect(page.locator('[data-testid="editor-tab"][data-path="beta.ts"]')).toHaveCount(0);
  const disk = await page.evaluate(() => globalThis.sprockt?.workspace?.files.read("beta.ts"));
  expect(disk).toBe("export const b = 2;\n// edited");

  // Reopen beta.ts and use the tab context menu to close others.
  await openFile(page, "beta.ts");
  await expect(page.getByTestId("editor-tab")).toHaveCount(2);
  await page.locator('[data-testid="editor-tab"][data-path="beta.ts"]').click({ button: "right" });
  await page.getByTestId("tab-menu-close-others").click();
  await expect(page.getByTestId("editor-tab")).toHaveCount(1);
  await expect(page.locator('[data-testid="editor-tab"][data-path="beta.ts"]')).toBeVisible();
});

test("explorer compacts single-child folders, shows indent guides, and supports inline filter", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await newWorkspace(page);
  await runInTerminal(page, "mkdir -p src/app/ui && echo 'export const x = 1;' > src/app/ui/Button.tsx");
  await writeFile(page, "README.md", "# hi\n");

  const chain = page.locator('[data-wb-tree-row][data-path="src/app/ui"]');
  await expect(chain).toBeVisible();
  await expect(chain.locator('[data-wb-drop-segment="src"]')).toHaveText("src");
  await expect(chain.locator('[data-wb-drop-segment="src/app"]')).toHaveText("app");
  await expect(chain.locator('[data-wb-drop-segment="src/app/ui"]')).toHaveText("ui");

  const buttonRow = page.locator('[data-wb-tree-row][data-path="src/app/ui/Button.tsx"]');
  await expect(buttonRow).toBeVisible();
  await expect(buttonRow.locator(".wb-tree-guide")).toHaveCount(1);

  // Focus tree and trigger inline filter with Mod+F.
  await buttonRow.focus();
  await pressMod(page, "Mod+f");
  const filterInput = page.locator("[data-wb-filter-field] input");
  await expect(filterInput).toBeVisible();
  await filterInput.fill("Button");
  await expect(buttonRow).toBeVisible();
  await expect(page.locator('[data-wb-tree-row][data-path="README.md"]')).toHaveCount(0);

  // Select All in a filtered tree selects matching files, never context-only ancestor folders.
  // Even with a context-only folder focused, Select All + Delete targets only the matching file.
  const srcRow = page.locator('[data-wb-tree-row][data-path="src"]');
  await srcRow.focus();
  await pressMod(page, "Mod+a");
  await expect(srcRow).toHaveAttribute("data-selected", "false");
  await expect(buttonRow).toHaveAttribute("data-selected", "true");
  await page.keyboard.press("Delete");
  const confirmDialog = page.getByTestId("wb-confirm-dialog");
  await expect(confirmDialog).toBeVisible();
  await expect(confirmDialog).toContainText("Button.tsx");
  await expect(confirmDialog).not.toContainText("Delete src");
  await page.keyboard.press("Escape");
  await expect(confirmDialog).toHaveCount(0);

  // Starting rename (F2) while filtered clears the filter and reveals the inline name box,
  // even when a grandparent folder was collapsed prior to filtering.
  await filterInput.press("Escape");
  await expect(filterInput).toHaveValue("");
  await chain.click(); // collapses `src` while leaving `src/app` expanded inside
  await expect(buttonRow).toHaveCount(0);
  await pressMod(page, "Mod+f");
  await page.locator("[data-wb-filter-field] input").fill("Button");
  await expect(buttonRow).toBeVisible();
  await buttonRow.focus();
  await page.keyboard.press("F2");
  await expect(page.getByTestId("wb-tree-inline-input")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-wb-tree-row][data-path="README.md"]')).toBeVisible();
});

test("terminal supports 3-state visibility, paired split tabs, and intact workbench button padding", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await newWorkspace(page);
  await expect(page.getByTestId("terminal-state")).toHaveText("ready");

  // CSS layer check: Sprockt's @layer base reset must not wipe out @layer workbench .wb-tab-trigger padding.
  const tabPaddingLeft = await page
    .locator("[data-wb-term-session] .wb-tab-trigger")
    .first()
    .evaluate((el) => Number.parseFloat(getComputedStyle(el).paddingLeft));
  expect(tabPaddingLeft).toBeGreaterThanOrEqual(8);

  // State 1 -> 2: minimize chevron collapses body while keeping tab bar visible.
  const expandedHeight = (await page.locator("#wb-slot-terminal").boundingBox())?.height ?? 0;
  expect(expandedHeight).toBeGreaterThan(100);
  await page.getByTestId("wb-term-collapse").click();
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "collapsed");
  await expect(page.locator("#wb-slot-terminal")).toBeVisible();
  await expect(page.locator(".wb-terminal-header")).toBeVisible();
  await expect(page.locator(".wb-terminal-stage")).toBeHidden();
  const collapsedHeight = (await page.locator("#wb-slot-terminal").boundingBox())?.height ?? 0;
  expect(collapsedHeight).toBeGreaterThanOrEqual(30);
  expect(collapsedHeight).toBeLessThan(60);

  // Chevron expands back to open.
  await page.getByTestId("wb-term-collapse").click();
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "open");
  await expect(page.locator(".wb-terminal-stage")).toBeVisible();

  // Keyboard ArrowUp from collapsed opens the terminal instead of hiding the tab bar.
  await page.getByTestId("wb-term-collapse").click();
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "collapsed");
  await page.locator('[data-wb-splitter="terminal"]').focus();
  await page.keyboard.press("ArrowUp");
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "open");
  await expect(page.locator(".wb-terminal-stage")).toBeVisible();

  // Round-trip drag from collapsed: drag up until body opens, ignore a secondary pointer
  // touching/moving/releasing directly on the separator while the primary pointer stays down,
  // then return the primary pointer to start and release -> stays collapsed.
  await page.getByTestId("wb-term-collapse").click();
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "collapsed");
  const termSplitter = page.locator('[data-wb-splitter="terminal"]');
  const collapsedSplitter = await termSplitter.boundingBox();
  if (!collapsedSplitter) throw new Error("collapsed terminal splitter not found");
  const cx = collapsedSplitter.x + collapsedSplitter.width / 2;
  const cy = collapsedSplitter.y + collapsedSplitter.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await expect(termSplitter).toHaveAttribute("data-dragging", "true");
  await page.mouse.move(cx, cy - 160, { steps: 6 });
  await expect(page.locator('[data-wb-pane="terminal"]')).toHaveAttribute("data-open", "true");
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "open");
  await expect(page.locator(".wb-terminal-stage")).toBeVisible();
  await termSplitter.evaluate(
    (el, [x, y]) => {
      for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel", "lostpointercapture"]) {
        el.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            button: 0,
            pointerId: 99,
            pointerType: "touch",
            clientX: x,
            clientY: y,
          }),
        );
      }
    },
    [cx, cy + 120] as const,
  );
  await expect(termSplitter).toHaveAttribute("data-dragging", "true");
  await expect(page.locator('[data-wb-pane="terminal"]')).toHaveAttribute("data-open", "true");
  await page.mouse.move(cx, cy, { steps: 6 });
  await page.mouse.up();
  await expect(termSplitter).not.toHaveAttribute("data-dragging", "true");
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "collapsed");
  await expect(page.locator(".wb-terminal-header")).toBeVisible();
  await expect(page.locator(".wb-terminal-stage")).toBeHidden();

  // Dragging down from collapsed and returning within Workbench's 4px threshold (3px) keeps
  // both live preview and release state as "collapsed".
  const collapsedAgain = await termSplitter.boundingBox();
  if (!collapsedAgain) throw new Error("collapsed terminal splitter not found for hide drag");
  const hx = collapsedAgain.x + collapsedAgain.width / 2;
  const hy = collapsedAgain.y + collapsedAgain.height / 2;
  await page.mouse.move(hx, hy);
  await page.mouse.down();
  await page.mouse.move(hx, hy + 28, { steps: 4 });
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "hidden");
  await page.mouse.move(hx, hy + 3, { steps: 4 });
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "collapsed");
  await page.mouse.up();
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "collapsed");
  await expect(page.locator(".wb-terminal-header")).toBeVisible();

  // Dragging down past the threshold and releasing hides the terminal completely and persists "hidden".
  await page.mouse.move(hx, hy);
  await page.mouse.down();
  await page.mouse.move(hx, hy + 28, { steps: 4 });
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "hidden");
  await page.mouse.up();
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "hidden");
  await expect(page.locator(".wb-terminal-header")).toBeHidden();
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem("sprockt:layout:v1") ?? "{}").terminalState),
  ).toBe("hidden");

  await page.getByTestId("activity-terminal").click();
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "open");

  // Repeated Home presses are idempotent (minimum open size, never toggling closed) on all 3
  // splitters, and shrinking preview after Home on a wide viewport never grows it.
  async function assertHomeKeepsPaneOpen(splitterName: string, attr: string): Promise<void> {
    await page.locator(`[data-wb-splitter="${splitterName}"]`).focus();
    await page.keyboard.press("Home");
    await page.keyboard.press("Home");
    await page.keyboard.press("Home");
    await expect(page.getByTestId("workbench")).toHaveAttribute(attr, "open");
  }
  await assertHomeKeepsPaneOpen("explorer", "data-explorer");
  await assertHomeKeepsPaneOpen("preview", "data-preview");
  await assertHomeKeepsPaneOpen("terminal", "data-terminal");

  // The split layout sizes panes as percentages of a ResizeObserver-measured width and re-renders
  // after each resize or key press, so read the preview only once its width holds across frames.
  // Reading right after a key press caught the pre-render width on WebKit in CI.
  const previewWidth = async () => (await page.locator("#wb-slot-preview").boundingBox())?.width ?? 0;
  const settledPreviewWidth = async () => {
    let settled = 0;
    await expect
      .poll(async () => {
        const before = await previewWidth();
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            ),
        );
        settled = await previewWidth();
        return settled === before;
      })
      .toBe(true);
    return settled;
  };
  await page.setViewportSize({ width: 2560, height: 900 });
  await settledPreviewWidth();
  await page.locator('[data-wb-splitter="preview"]').focus();
  await page.keyboard.press("Home");
  const previewAtHome = await settledPreviewWidth();
  expect(previewAtHome).toBeGreaterThanOrEqual(220);
  await page.keyboard.press("ArrowRight");
  expect(await settledPreviewWidth()).toBeLessThanOrEqual(previewAtHome);
  await page.setViewportSize({ width: 1440, height: 900 });

  // State 1 -> 3: sidebar terminal button completely hides terminal, tab bar included (0px).
  await page.getByTestId("activity-terminal").click();
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "hidden");
  await expect(page.locator("#wb-slot-terminal")).toBeHidden();
  await expect(page.getByTestId("activity-terminal")).toHaveAttribute("aria-pressed", "false");

  // Keyboard ArrowUp from hidden also opens the terminal cleanly.
  await page.locator('[data-wb-splitter="terminal"]').focus();
  await page.keyboard.press("ArrowUp");
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "open");
  await expect(page.locator("#wb-slot-terminal")).toBeVisible();
  await expect(page.locator(".wb-terminal-stage")).toBeVisible();

  // Sidebar terminal button hides and restores it again.
  await page.getByTestId("activity-terminal").click();
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "hidden");
  await page.getByTestId("activity-terminal").click();
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "open");
  await expect(page.locator("#wb-slot-terminal")).toBeVisible();
  await expect(page.getByTestId("activity-terminal")).toHaveAttribute("aria-pressed", "true");

  // Dragging the terminal resize handle down past the bottom threshold snaps it completely hidden.
  const currentTerminalHeight = (await page.locator("#wb-slot-terminal").boundingBox())?.height ?? 0;
  expect(currentTerminalHeight).toBeGreaterThan(100);
  const splitterBox = await page.locator('[data-wb-splitter="terminal"]').boundingBox();
  if (!splitterBox) throw new Error("terminal splitter not found");
  const sx = splitterBox.x + splitterBox.width / 2;
  const sy = splitterBox.y + splitterBox.height / 2;
  const maxY = (page.viewportSize()?.height ?? 900) - 4;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(sx, Math.min(sy + currentTerminalHeight - 10, maxY), { steps: 8 });
  await page.mouse.up();
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "hidden");
  await expect(page.locator("#wb-slot-terminal")).toBeHidden();

  // Dragging the bottom splitter back up reopens the terminal.
  const bottomBox = await page.locator('[data-wb-splitter="terminal"]').boundingBox();
  if (!bottomBox) throw new Error("hidden terminal splitter not found");
  const bx = bottomBox.x + bottomBox.width / 2;
  const by = bottomBox.y + bottomBox.height / 2;
  await page.mouse.move(bx, by);
  await page.mouse.down();
  await page.mouse.move(bx, by - 180, { steps: 8 });
  await page.mouse.up();
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-terminal", "open");
  await expect(page.locator("#wb-slot-terminal")).toBeVisible();

  // Paired split-pane terminal tabs: Split button creates a paired side-by-side split.
  await page.getByTestId("wb-term-split").click();
  await expect(page.locator("[data-wb-term-split-group]")).toHaveCount(1);
  await expect(page.locator('.wb-terminal-view[data-position="left"]')).toBeVisible();
  await expect(page.locator('.wb-terminal-view[data-position="right"]')).toBeVisible();
  await expect(page.locator('.wb-terminal-view[data-position="right"]')).toHaveAttribute(
    "data-split-focused",
    "true",
  );

  // Clicking the left split tab switches focus without collapsing the split.
  await page.locator('[data-wb-term-split-group] [data-split-pane="left"] [role="tab"]').click();
  await expect(page.locator('.wb-terminal-view[data-position="left"]')).toHaveAttribute(
    "data-split-focused",
    "true",
  );
  await expect(page.locator("[data-wb-term-split-group]")).toHaveCount(1);

  // Unsplit keeps the focused left terminal and ends the split pair.
  await page.getByTestId("wb-term-split").click();
  await expect(page.locator("[data-wb-term-split-group]")).toHaveCount(0);
  await expect(page.locator('.wb-terminal-view[data-position="single"]')).toBeVisible();
});

test("terminal capture-phase context menu opens with Clear and Split actions", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await newWorkspace(page);
  await expect(page.getByTestId("terminal-state")).toHaveText("ready");

  await page.locator(".wb-terminal-view .wb-terminal-canvas-host").first().click({ button: "right" });
  await expect(page.locator("[data-wb-point-context-menu]")).toBeVisible();
  await expect(page.getByTestId("wb-term-ctx-clear")).toBeVisible();
  await expect(page.getByTestId("term-menu-split")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-wb-point-context-menu]")).toHaveCount(0);
});

const terminalCanvasBackground = (page: Page) =>
  page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>(".wb-terminal-canvas-host canvas");
    return canvas?.parentElement ? getComputedStyle(canvas.parentElement).backgroundColor : "";
  });

const terminalRootInlineBackground = (page: Page) =>
  page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>(".wb-terminal-canvas-host canvas");
    return canvas?.parentElement?.style.backgroundColor ?? "";
  });

const editorHasFocus = (page: Page) =>
  page.evaluate(() => {
    const active = document.activeElement;
    return active instanceof HTMLElement && active.closest('[data-testid="editor"]') !== null;
  });

/** Attaches a second view to the focused terminal through the store and returns the text it replays. */
const replayForNewView = (page: Page) =>
  page.evaluate(async () => {
    const terminals = globalThis.sprockt!.workspace!.terminals;
    const id = terminals.tabs.getSnapshot().focused!;
    // Attach at the size the shell already has, so the probe does not resize the live PTY.
    const { columns, rows } = terminals.handle(id)!.size().shell;
    const decoder = new TextDecoder();
    let text = "";
    const abort = new AbortController();
    const attachment = await terminals.attachView(id, {
      initialSize: { cols: columns, rows },
      signal: abort.signal,
      onEvent: (event) => {
        if (event.type !== "replay") return;
        text += typeof event.data === "string" ? event.data : decoder.decode(event.data, { stream: true });
      },
    });
    attachment.detach();
    abort.abort();
    return text;
  });

const usesMacKeymap = (page: Page) =>
  // Same rule as the app's hotkeys: WebKit on Linux reports a Mac user agent and gets the Mac keymap.
  page.evaluate(() => /mac/i.test(`${navigator.platform} ${navigator.userAgent}`));

test("the terminal clear key also clears the replay a reattached view would show", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await newWorkspace(page);
  await runInTerminal(page, "echo SECRET-$((40 + 2))");
  await expect.poll(() => terminalText(page)).toContain("SECRET-42");
  expect(await replayForNewView(page)).toContain("SECRET-42");

  const mac = await usesMacKeymap(page);
  await page.locator(".wb-terminal-stage").click();
  await page.keyboard.press(mac ? "Meta+K" : "Control+Shift+K");
  await expect.poll(() => replayForNewView(page)).not.toContain("SECRET-42");
});

test("off macOS, Ctrl+P in a focused terminal is readline history, not Quick Open", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await newWorkspace(page);
  test.skip(await usesMacKeymap(page), "Ctrl+P belongs to the shell only off macOS");
  await runInTerminal(page, "echo history-entry");
  await expect.poll(() => terminalText(page)).toContain("history-entry");
  await page.locator(".wb-terminal-stage").click();
  await page.keyboard.press("Control+P");
  await expect(page.getByTestId("wb-command-palette")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect
    .poll(async () => (await terminalText(page)).split("history-entry").length - 1)
    .toBeGreaterThanOrEqual(3);
});

test("terminal updates its theme live across light and dark toggles, even when hidden or mid-boot", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 390, height: 844 });

  // Hold shell-engine.wasm so startTerminal pauses AFTER capturing the initial light theme and
  // mounting the Ghostty canvas, but BEFORE handle.current is attached (mid-boot resync window).
  let releaseShell!: () => void;
  const shellPaused = new Promise<void>((resolve) => {
    releaseShell = resolve;
  });
  await page.route("**/shell-engine.wasm", async (route) => {
    await shellPaused;
    await route.continue();
  });

  await page.goto("/");
  await page.getByTestId("template-blank").click();
  await expect(page).toHaveURL(/\/w\/[a-z0-9-]+$/);
  await expect(page.getByTestId("phone-menu")).toBeVisible();

  // Open the terminal pane so TerminalView measures a non-zero host and mounts Ghostty with its
  // initial light theme while shell-engine.wasm is still paused (mid-boot window).
  await page.locator("[data-wb-pane-switcher]").getByRole("tab", { name: "Terminal" }).click();
  await expect
    .poll(() => terminalRootInlineBackground(page))
    .toMatch(/rgb\(255,\s*255,\s*255\)|rgb\(255 255 255/);
  await expect(page.getByTestId("terminal-state")).not.toHaveText("ready");

  // Mid-boot toggle: switch to dark while shell startup is paused.
  await page.getByTestId("phone-menu").click();
  await page.getByRole("button", { name: "Use dark theme" }).click();
  await page.locator(".wb-scrim").click();

  // Release startup and verify the terminal finishes booting in dark theme.
  releaseShell();
  await expect(page.getByTestId("terminal-state")).toHaveText("ready");
  await expect.poll(() => terminalRootInlineBackground(page)).toMatch(/rgb\(10,\s*13,\s*20\)|rgb\(10 13 20/);

  // Hide the mounted terminal behind the Files pane and toggle dark -> light -> dark while hidden.
  await page.locator("[data-wb-pane-switcher]").getByRole("tab", { name: "Files" }).click();
  await page.getByTestId("phone-menu").click();
  await page.getByRole("button", { name: "Use light theme" }).click();
  await expect
    .poll(() => terminalRootInlineBackground(page))
    .toMatch(/rgb\(255,\s*255,\s*255\)|rgb\(255 255 255/);
  await page.getByRole("button", { name: "Use dark theme" }).click();
  await expect.poll(() => terminalRootInlineBackground(page)).toMatch(/rgb\(10,\s*13,\s*20\)|rgb\(10 13 20/);
  await page.locator(".wb-scrim").click();

  await page.locator("[data-wb-pane-switcher]").getByRole("tab", { name: "Terminal" }).click();
  await expect.poll(() => terminalCanvasBackground(page)).toBe("rgb(10, 13, 20)");

  // Toggle live while the terminal is on screen: dark -> light -> dark.
  await page.getByTestId("phone-menu").click();
  await page.getByRole("button", { name: "Use light theme" }).click();
  await expect.poll(() => terminalCanvasBackground(page)).toBe("rgb(255, 255, 255)");
  await page.getByRole("button", { name: "Use dark theme" }).click();
  await expect.poll(() => terminalCanvasBackground(page)).toBe("rgb(10, 13, 20)");
});

function dispatchCancelledMouseDrag(): void {
  window.dispatchEvent(new PointerEvent("pointermove", { pointerType: "mouse", pointerId: 1, clientX: 40 }));
  window.dispatchEvent(
    new PointerEvent("pointercancel", { pointerType: "mouse", pointerId: 1, clientX: 40 }),
  );
}

test.describe("mobile and hybrid touch tab activation", () => {
  test.use({ hasTouch: true });

  test("switching file tabs on mobile never focuses the editor, while desktop keyboard activation still does", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await newWorkspace(page);
    await writeFile(page, "alpha.ts", "export const alpha = 1;\n");
    await writeFile(page, "beta.ts", "export const beta = 2;\n");

    await page.getByTestId("file-tree").getByRole("treeitem", { name: "alpha.ts", exact: true }).tap();
    await expect.poll(() => editorText(page)).toBe("export const alpha = 1;\n");
    await expect.poll(() => editorHasFocus(page)).toBe(false);

    await page.locator("[data-wb-pane-switcher]").getByRole("tab", { name: "Files" }).tap();
    await page.getByTestId("file-tree").getByRole("treeitem", { name: "beta.ts", exact: true }).tap();
    await expect.poll(() => editorText(page)).toBe("export const beta = 2;\n");
    await expect.poll(() => editorHasFocus(page)).toBe(false);

    // Switching tabs on mobile must not focus the editor or trigger the soft keyboard.
    await page.locator('[data-testid="editor-tab"][data-path="alpha.ts"]').tap();
    await expect.poll(() => editorText(page)).toBe("export const alpha = 1;\n");
    expect(await editorHasFocus(page)).toBe(false);

    // An explicit tap directly on the editor text surface focuses the editor for real editing.
    await page.getByTestId("editor").tap();
    await expect.poll(() => editorHasFocus(page)).toBe(true);

    // Tapping another file tab afterwards leaves the editor unfocused again.
    await page.locator('[data-testid="editor-tab"][data-path="beta.ts"]').tap();
    await expect.poll(() => editorText(page)).toBe("export const beta = 2;\n");
    await expect.poll(() => editorHasFocus(page)).toBe(false);

    // Hybrid desktop check: a cancelled mouse drag + Enter must still focus on Enter AND must not
    // swallow the next real touch tap on another tab (which opens it with the editor unfocused).
    await page.setViewportSize({ width: 1440, height: 900 });
    const alphaTab = page.locator('[data-testid="editor-tab"][data-path="alpha.ts"]');
    const betaTab = page.locator('[data-testid="editor-tab"][data-path="beta.ts"]');
    await betaTab.dispatchEvent("pointerdown", {
      pointerType: "mouse",
      pointerId: 1,
      button: 0,
      clientX: 20,
    });
    await page.evaluate(dispatchCancelledMouseDrag);
    await alphaTab.locator('[role="tab"]').focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => editorText(page)).toBe("export const alpha = 1;\n");
    await expect.poll(() => editorHasFocus(page)).toBe(true);

    await betaTab.tap();
    await expect.poll(() => editorText(page)).toBe("export const beta = 2;\n");
    await expect.poll(() => editorHasFocus(page)).toBe(false);
  });
});

test("project search Escape dismissal, streaming progress/error preservation, and Quick Open IME guard", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await newWorkspace(page);
  await writeFile(page, "a-hit.ts", "export const needle = 'first';\n");
  await writeFile(page, "b-slow.ts", "export const needle = 'second';\n");

  // Finding 1: Escape closes project search from query (populated and empty), while composing Escape does not.
  await pressMod(page, "Mod+Shift+f");
  const searchPanel = page.getByTestId("search-panel");
  await expect(searchPanel).toBeVisible();
  const queryInput = searchPanel.locator("[data-wb-filter-field] input").first();
  await queryInput.fill("needle");
  await expect(searchPanel.locator(".wb-search-row").first()).toBeVisible();

  await queryInput.evaluate((input) => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }));
  });
  await expect(searchPanel).toBeVisible();

  await queryInput.focus();
  await page.keyboard.press("Escape");
  await expect(searchPanel).toHaveCount(0);

  await pressMod(page, "Mod+Shift+f");
  await expect(searchPanel).toBeVisible();
  await queryInput.focus();
  await page.keyboard.press("Escape");
  await expect(searchPanel).toHaveCount(0);

  // Finding 2: Arrived streaming matches remain visible while later batches are pending and after a late error.
  await page.evaluate(() => {
    const files = globalThis.sprockt?.workspace?.files;
    if (!files) throw new Error("workspace files missing");
    const originalList = files.list.bind(files);
    const originalSize = files.size.bind(files);
    const originalReadBytes = files.readBytes.bind(files);
    let releaseBatch2: (() => void) | undefined;
    const filler = Array.from({ length: 15 }, (_, index) => `f-${String(index).padStart(2, "0")}.ts`);
    const pad = Array.from({ length: 15 }, (_, index) => `z-pad-${String(index).padStart(2, "0")}.ts`);
    const syntheticPaths = ["a-hit.ts"].concat(filler, ["z-slow.ts"], pad, ["zz-fail.ts"]);
    Object.assign(window, {
      sprocktReleaseBatch2: () => releaseBatch2?.(),
      sprocktRestoreSearchFiles: () => {
        files.list = originalList;
        files.size = originalSize;
        files.readBytes = originalReadBytes;
      },
    });
    files.list = async () => syntheticPaths;
    files.size = async (path: string) => (path === "a-hit.ts" ? originalSize(path) : 16);
    files.readBytes = (path: string) => {
      if (path === "a-hit.ts") return originalReadBytes(path);
      if (path === "z-slow.ts") {
        return new Promise<Uint8Array | undefined>((resolve) => {
          releaseBatch2 = () => resolve(new Uint8Array(0));
        });
      }
      if (path === "zz-fail.ts") {
        throw new Error("simulated batch failure");
      }
      return Promise.resolve(new Uint8Array(0));
    };
  });

  await pressMod(page, "Mod+Shift+f");
  await expect(searchPanel).toBeVisible();
  await queryInput.fill("needle");
  await expect(searchPanel.locator(".wb-search-row")).toHaveCount(1);
  await expect(searchPanel.getByTestId("wb-search-progress")).toBeVisible();

  await page.evaluate(() =>
    (window as unknown as { sprocktReleaseBatch2: () => void }).sprocktReleaseBatch2(),
  );
  await expect(searchPanel.getByRole("alert")).toContainText("simulated batch failure");
  await expect(searchPanel.locator(".wb-search-row")).toHaveCount(1);
  await page.evaluate(() =>
    (window as unknown as { sprocktRestoreSearchFiles: () => void }).sprocktRestoreSearchFiles(),
  );
  await queryInput.focus();
  await page.keyboard.press("Escape");
  await expect(searchPanel).toHaveCount(0);

  // Finding 5: Composing Enter while Quick Open is still listing files must not open a file once listing resolves.
  await page.evaluate(() => {
    const files = globalThis.sprockt?.workspace?.files;
    if (!files) throw new Error("workspace files missing");
    const originalList = files.list.bind(files);
    let releaseList: (() => void) | undefined;
    Object.assign(window, {
      sprocktReleaseList: () => releaseList?.(),
      sprocktRestoreList: () => {
        files.list = originalList;
      },
    });
    files.list = () =>
      new Promise<readonly string[]>((resolve, reject) => {
        releaseList = () => {
          originalList().then(resolve, reject);
        };
      });
  });

  await pressMod(page, "Mod+p");
  const paletteInput = page.locator('[role="dialog"] input').first();
  await expect(paletteInput).toBeVisible();
  await paletteInput.fill("b-slow.ts");
  await paletteInput.evaluate((input) => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }));
  });
  await page.evaluate(() => (window as unknown as { sprocktReleaseList: () => void }).sprocktReleaseList());
  await expect(page.locator('[role="dialog"] [role="option"]', { hasText: "b-slow.ts" })).toBeVisible();
  await expect(page.locator('[data-testid="editor-tab"][data-path="b-slow.ts"]')).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { sprocktRestoreList: () => void }).sprocktRestoreList());
  await page.keyboard.press("Enter");
  await expect(page.locator('[data-testid="editor-tab"][data-path="b-slow.ts"]')).toBeVisible();
});

test("resizing across the phone breakpoint keeps the preview iframe mounted with live state", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await newWorkspace(page);
  await expect(page.getByTestId("terminal-state")).toHaveText("ready");
  await writeFile(page, "probe.js", PROBE);
  await writeFile(
    page,
    "probe-server.ts",
    [
      "Bun.serve({",
      "  port: 3000,",
      "  fetch(request) {",
      '    if (new URL(request.url).pathname === "/probe.js") {',
      '      return new Response(Bun.file("probe.js"), { headers: { "content-type": "text/javascript" } });',
      "    }",
      '    return new Response("<!doctype html><html><head><script src=\'/probe.js\'></script></head><body><h1>Live</h1><button id=inc onclick=\\"this.textContent=String(Number(this.textContent)+1)\\">0</button></body></html>", { headers: { "content-type": "text/html" } });',
      "  },",
      "});",
    ].join("\n"),
  );
  await runInTerminal(page, "bun probe-server.ts");
  await expectPreviewText(page, "button", "0");
  await clickInPreview(page, "button");
  await expectPreviewText(page, "button", "1");

  await page.evaluate(() => {
    const iframe = document.querySelector<HTMLIFrameElement>("[data-testid=wb-preview-iframe]");
    if (!iframe) throw new Error("preview iframe missing");
    let loads = 0;
    iframe.addEventListener("load", () => {
      loads += 1;
    });
    Object.assign(window, {
      sprocktProbeIframe: iframe,
      sprocktProbeIframeLoads: () => loads,
    });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId("mobile-pane-preview").click();
  await expectPreviewText(page, "button", "1");
  expect(
    await page.evaluate(() => ({
      sameNode:
        document.querySelector("[data-testid=wb-preview-iframe]") ===
        (window as unknown as { sprocktProbeIframe: HTMLIFrameElement }).sprocktProbeIframe,
      loads: (window as unknown as { sprocktProbeIframeLoads: () => number }).sprocktProbeIframeLoads(),
    })),
  ).toEqual({ sameNode: true, loads: 0 });

  await page.setViewportSize({ width: 1440, height: 900 });
  await expectPreviewText(page, "button", "1");
  expect(
    await page.evaluate(() => ({
      sameNode:
        document.querySelector("[data-testid=wb-preview-iframe]") ===
        (window as unknown as { sprocktProbeIframe: HTMLIFrameElement }).sprocktProbeIframe,
      loads: (window as unknown as { sprocktProbeIframeLoads: () => number }).sprocktProbeIframeLoads(),
    })),
  ).toEqual({ sameNode: true, loads: 0 });
});
