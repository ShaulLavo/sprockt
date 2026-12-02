import { gzipSync } from "node:zlib";
import type { Page, Route } from "@playwright/test";
import { buildTar, paxBody, type TarFixtureEntry } from "../src/importer/github/tar-writer.ts";
import { encodeShareFragment } from "../src/share/share.ts";
import { storageName } from "../src/workspace/paths";
import { createGitHubProxy } from "../worker/github-proxy.ts";
import { expect, runInTerminal, terminalText, test } from "./helpers";

const SHA = "0123456789abcdef0123456789abcdef01234567";

/** A codeload-style archive: a global pax header with the commit, everything under one root. */
function archive(files: Readonly<Record<string, string>>): Buffer {
  const root = "demo-0123456";
  const entries: TarFixtureEntry[] = [
    { path: "pax_global_header", type: "g", bytes: paxBody({ comment: SHA }) },
    { path: `${root}/`, type: "5", mode: 0o775 },
  ];
  const fileEntries = Object.entries(files).map(([path, text]) => ({ path: `${root}/${path}`, bytes: text }));
  return gzipSync(buildTar(entries.concat(fileEntries)));
}

const DEMO = {
  "package.json": JSON.stringify({ name: "demo", scripts: { dev: "vite" }, devDependencies: { vite: "7" } }),
  "src/main.ts": "console.log('demo')\n",
  "apps/web/index.html": "<h1>web</h1>\n",
  "apps/web/src/app.ts": "export const app = 1;\n",
};

interface Mock {
  readonly status?: number;
  readonly json?: unknown;
  readonly body?: Buffer;
  readonly headers?: Record<string, string>;
}

/** Answers `/api/github/*` from a table, so tests never reach GitHub. */
async function mockGitHub(page: Page, table: Record<string, Mock | (() => Mock)>): Promise<string[]> {
  const calls: string[] = [];
  await page.route("**/api/github/**", async (route: Route) => {
    const path = new URL(route.request().url()).pathname.slice("/api/github".length);
    calls.push(path);
    const entry = table[path];
    const mock = typeof entry === "function" ? entry() : entry;
    if (!mock) return route.fulfill({ status: 404, json: { error: "not-found", message: "missing" } });
    if (mock.json !== undefined) {
      return route.fulfill({ status: mock.status ?? 200, json: mock.json, headers: mock.headers });
    }
    return route.fulfill({
      status: mock.status ?? 200,
      body: mock.body,
      headers: { "content-type": "application/gzip", ...mock.headers },
    });
  });
  return calls;
}

const repoInfo = (defaultBranch = "main"): Mock => ({
  json: { owner: "acme", repo: "demo", defaultBranch, sizeKiB: 1 },
});

/** The workspace metadata the importer wrote, read through the debug handle. */
/** The workspace metadata, read from the filesystem root (outside the project) through the debug handle. */
function workspaceMeta(page: Page): Promise<unknown> {
  return page.evaluate(async () => {
    const bytes =
      await globalThis.sprockt?.workspace?.runtime.filesystem.readFile("/.sprockt/workspace.json");
    return bytes ? JSON.parse(new TextDecoder().decode(bytes)) : undefined;
  });
}

async function expectWorkspace(page: Page): Promise<string> {
  await expect(page).toHaveURL(/\/w\/[a-z0-9]+$/);
  await expect(page.getByTestId("save-state")).toHaveText("saved");
  return new URL(page.url()).pathname.slice("/w/".length);
}

test("imports a repository into a new workspace and opens it", async ({ page }) => {
  const calls = await mockGitHub(page, {
    "/repo/acme/demo": repoInfo("trunk"),
    "/archive/acme/demo/trunk": { body: archive(DEMO) },
  });
  await page.goto("/github/acme/demo");
  await expectWorkspace(page);
  await expect(page.getByTestId("workspace-name")).toHaveText("demo");
  await expect(page.getByTestId("explorer-workspace-name")).toHaveText("demo");
  const tree = page.getByTestId("file-tree");
  await expect(tree).toContainText("package.json");
  await expect(tree).toContainText("src");
  // The metadata lives on the filesystem root, outside the project the explorer shows.
  await expect(tree).not.toContainText(".sprockt");
  expect(calls).toEqual(["/repo/acme/demo", "/archive/acme/demo/trunk"]);
  expect(await workspaceMeta(page)).toMatchObject({
    name: "demo",
    source: { kind: "github", owner: "acme", repo: "demo", ref: "trunk", subdir: "", commit: SHA },
    detected: { framework: "vite", devScript: "dev", port: 5173 },
  });
  // Back leaves the workspace instead of importing the repository a second time.
  await page.goBack();
  await expect(page).not.toHaveURL(/\/github\//);
});

test("an install-only import keeps its first-open plan until installation succeeds", async ({ page }) => {
  await mockGitHub(page, {
    "/repo/acme/demo": repoInfo(),
    "/archive/acme/demo/main": {
      body: archive({
        "package.json": JSON.stringify({ name: "demo", dependencies: { "local-demo": "file:./vendor" } }),
      }),
    },
  });
  await page.goto("/github/acme/demo");
  await expectWorkspace(page);
  await expect.poll(() => terminalText(page)).toMatch(/error:/i);
  await expect(page.getByTestId("terminal-state")).toHaveText("ready");
  expect(await workspaceMeta(page)).toMatchObject({ pendingImport: { install: { command: "bun" } } });

  await page.evaluate(async () => {
    const files = globalThis.sprockt?.workspace?.files;
    if (!files) throw new Error("Workspace is not ready");
    await files.write("vendor/package.json", '{"name":"local-demo","version":"1.0.0"}');
    await files.saved();
  });
  await page.reload();
  await expectWorkspace(page);
  await expect.poll(() => terminalText(page)).toMatch(/1 package installed/);
  await expect.poll(() => workspaceMeta(page)).not.toHaveProperty("pendingImport");
});

test("first-open waits for dependency install before accepting the dev task", async ({ page }) => {
  await mockGitHub(page, {
    "/repo/acme/demo": repoInfo(),
    "/archive/acme/demo/main": {
      body: archive({
        "package.json": JSON.stringify({
          name: "demo",
          scripts: { dev: "bun server.ts" },
          dependencies: { "local-demo": "file:./vendor" },
        }),
        "server.ts":
          'await Bun.write("first-open-marker", "ready"); Bun.serve({port: 3000, fetch: () => new Response("<h1>First open retried</h1>", {headers: {"content-type": "text/html"}})});',
      }),
    },
  });
  await page.goto("/github/acme/demo");
  await expectWorkspace(page);
  await expect(page.getByTestId("preview-task-output")).toContainText("Dependency installation failed");
  await expect(page.getByTestId("preview-task")).toHaveAttribute("data-status", "stopped");
  expect(await workspaceMeta(page)).toMatchObject({ pendingImport: { dev: { args: ["run", "dev"] } } });

  await page.evaluate(async () => {
    const files = globalThis.sprockt?.workspace?.files;
    if (!files) throw new Error("Workspace is not ready");
    await files.write("vendor/package.json", '{"name":"local-demo","version":"1.0.0"}');
    await files.write("node_modules/.keep", "");
    await files.saved();
  });
  await page.reload();
  await expectWorkspace(page);
  await expect
    .poll(() => page.evaluate(() => globalThis.sprockt?.workspace?.files.read("first-open-marker")))
    .toBe("ready");
  await expect.poll(() => workspaceMeta(page)).not.toHaveProperty("pendingImport");
  expect(
    await page.evaluate(() => globalThis.sprockt?.workspace?.files.exists("node_modules/local-demo")),
  ).toBe(true);
});

test("a missing Bun worker leaves the dev startup plan available to retry", async ({ page }) => {
  const worker = "**/assets/worker-entry-*.js";
  const requested = Promise.withResolvers<void>();
  await page.route(worker, (route) => {
    requested.resolve();
    return route.fulfill({ status: 404 });
  });
  await mockGitHub(page, {
    "/repo/acme/demo": repoInfo(),
    "/archive/acme/demo/main": {
      body: archive({
        "server.ts":
          'await Bun.write("first-open-marker", "ready"); Bun.serve({port: 3000, fetch: () => new Response("ok")});',
      }),
    },
  });
  await page.goto("/github/acme/demo");
  await expectWorkspace(page);
  await requested.promise;
  await expect(page.getByTestId("preview-task")).toHaveAttribute("data-status", "stopped");
  expect(await workspaceMeta(page)).toMatchObject({ pendingImport: { dev: { args: ["server.ts"] } } });
  expect(
    await page.evaluate(() => globalThis.sprockt?.workspace?.files.read("first-open-marker")),
  ).toBeUndefined();

  await page.unroute(worker);
  await page.reload();
  await expectWorkspace(page);
  await expect
    .poll(() => page.evaluate(() => globalThis.sprockt?.workspace?.files.read("first-open-marker")))
    .toBe("ready");
  await expect.poll(() => workspaceMeta(page)).not.toHaveProperty("pendingImport");
});

test("imports only the subfolder of a branch whose name has a slash", async ({ page }) => {
  await mockGitHub(page, {
    "/refs/acme/demo/feature": { json: { branches: ["feature/x"], tags: ["feature"] } },
    "/archive/acme/demo/refs/heads/feature/x": { body: archive(DEMO) },
  });
  await page.goto("/github/acme/demo/tree/feature/x/apps/web");
  await expectWorkspace(page);
  await expect(page.getByTestId("workspace-name")).toHaveText("web");
  await expect(page.getByTestId("explorer-workspace-name")).toHaveText("web");
  const tree = page.getByTestId("file-tree");
  await expect(tree).toContainText("index.html");
  await expect(tree).not.toContainText("package.json");
  expect(await workspaceMeta(page)).toMatchObject({
    name: "web",
    source: { ref: "feature/x", subdir: "apps/web" },
  });
});

const failures: [string, Mock, string][] = [
  [
    "a missing repository",
    { status: 404, json: { error: "not-found", message: "x" } },
    "Repository not found. Check the owner, name and branch, then try again.",
  ],
  [
    "a private repository",
    { status: 403, json: { error: "private", message: "x" } },
    "Private repositories are not supported. Sprockt can only import public GitHub repos.",
  ],
  [
    "a repository over the size limit",
    { status: 413, json: { error: "too-large", message: "x" } },
    "This repository exceeds the import limit of 100 MiB compressed or 256 MiB unpacked. Try importing a subfolder.",
  ],
];

for (const [name, mock, message] of failures) {
  test(`explains ${name}`, async ({ page }) => {
    await mockGitHub(page, { "/repo/acme/demo": mock });
    await page.goto("/github/acme/demo");
    await expect(page.getByTestId("import-error")).toHaveText(message);
    await expect(page).toHaveURL(/\/github\/acme\/demo$/);
  });
}

test("a rate limit says when to retry, and Try again imports once GitHub answers", async ({ page }) => {
  let limited = true;
  await mockGitHub(page, {
    "/repo/acme/demo": () =>
      limited
        ? {
            status: 429,
            json: { error: "rate-limited", message: "x", retryAfter: 90 },
            headers: { "retry-after": "90" },
          }
        : repoInfo(),
    "/archive/acme/demo/main": { body: archive(DEMO) },
  });
  await page.goto("/github/acme/demo");
  await expect(page.getByTestId("import-error")).toHaveText(
    "GitHub rate limit reached. Try again in 2 minutes.",
  );
  limited = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expectWorkspace(page);
  await expect(page.getByTestId("file-tree")).toContainText("package.json");
});

test("a share link opens the workspace's files in a new workspace", async ({ page, context }) => {
  await mockGitHub(page, {
    "/repo/acme/demo": repoInfo(),
    "/archive/acme/demo/main": { body: archive({ "README.md": "Original project\n" }) },
  });
  await page.goto("/github/acme/demo");
  const first = await expectWorkspace(page);
  // Add the manifest after import so this share test does not start a package install.
  await page.evaluate(() =>
    globalThis.sprockt?.workspace?.files.writeMany({
      "package.json": '{"name":"demo"}',
      "notes/shared.txt": "from the first tab\n",
    }),
  );
  await expect(page.getByTestId("file-tree")).toContainText("notes");
  await expect(page.getByTestId("save-state")).toHaveText("saved");

  await page.getByTestId("share-button").click();
  const link = await page.getByTestId("share-link").inputValue();
  expect(link).toMatch(/\/s#share=[A-Za-z0-9_-]+$/);

  const second = await context.newPage();
  await second.goto(link);
  const opened = await expectWorkspace(second);
  expect(opened).not.toBe(first);
  await expect(second.getByTestId("workspace-name")).toHaveText("demo");
  await expect(second.getByTestId("explorer-workspace-name")).toHaveText("demo");
  await expect(second.getByTestId("file-tree")).toContainText("package.json");
  await expect(second.getByTestId("file-tree")).toContainText("README.md");
  expect(await second.evaluate(() => globalThis.sprockt?.workspace?.files.read("notes/shared.txt"))).toBe(
    "from the first tab\n",
  );
  expect(await workspaceMeta(second)).toMatchObject({
    name: "demo",
    source: { kind: "share", template: "blank" },
  });
});

test("a damaged share link says so", async ({ page }) => {
  await page.goto("/s#share=not-a-real-link");
  await expect(page.getByTestId("share-error")).toHaveText("This share link is damaged or incomplete.");
});

test("a link in the original production format replaces a damaged fragment", async ({ page }) => {
  const fragment =
    "share=q1YqUbJSSspJzMtW0lFKU7KKjlbKSM3JydcrqShR0lHKyIzJU4rViVZKysxLLKrUS0kEiToG6Doq6RjGxtYCAA";
  await page.goto("/s#share=not-a-real-link");
  await expect(page.getByTestId("share-error")).toBeVisible();
  await page.evaluate((hash) => {
    location.hash = hash;
  }, fragment);
  await expectWorkspace(page);
  await expect(page.getByTestId("file-tree")).toContainText("hello.txt");
  expect(await page.evaluate(() => globalThis.sprockt?.workspace?.files.read("hello.txt"))).toBe("hi\n");
});

test("when a workspace cannot start, the boot error shows and nothing throws", async ({
  page,
  pageErrors,
}) => {
  await page.route("**/assets/fs-worker-*.js", (route) => route.abort());
  await page.goto("/w/bootfailcheck");
  await expect(page.getByTestId("boot-error")).toBeVisible();
  await expect(page.getByTestId("share-button")).toHaveCount(0);
  // Leaving the failed workbench tears it down without throwing, and the landing page renders.
  await page.getByRole("button", { name: "Sprockt" }).click();
  await expect(page.getByTestId("new-workspace")).toBeVisible();
  expect(pageErrors.filter((error) => error.startsWith("pageerror"))).toEqual([]);
});

/**
 * A workspace as an import leaves it when a reload cuts it off: its metadata still carries the
 * "importing" marker. Written through the workbench, then the page goes back to the landing list.
 */
async function leaveUnfinishedImport(
  page: Page,
  id: string,
  files: Record<string, string> = {},
): Promise<void> {
  await page.goto(`/w/${id}`);
  await expect(page.getByTestId("save-state")).toHaveText("saved");
  await page.evaluate(
    async ({ partial }) => {
      const meta = {
        name: "demo",
        created: "2026-11-25T00:00:00.000Z",
        state: "importing",
        source: { kind: "github", owner: "acme", repo: "demo", ref: "main", subdir: "" },
      };
      const workspace = globalThis.sprockt?.workspace;
      await workspace?.files.writeMany(partial);
      await workspace?.runtime.filesystem.mkdirp("/.sprockt");
      await workspace?.runtime.filesystem.writeFile("/.sprockt/workspace.json", JSON.stringify(meta));
      await workspace?.runtime.filesystem.flush();
    },
    { partial: files },
  );
  await expect(page.getByTestId("save-state")).toHaveText("saved");
  await page.goto("/");
}

function storedIn(page: Page, id: string): Promise<boolean> {
  return page.evaluate(
    async (name) => (await indexedDB.databases()).some((db) => db.name?.includes(name)),
    `sprockt-${id}`,
  );
}

test("an import a reload cut off stays on the landing page until the visitor deletes it", async ({
  page,
}) => {
  await leaveUnfinishedImport(page, "cutoffdelete");
  // A finished workspace next to it is never marked.
  await page.goto("/w/finishedone");
  await expect(page.getByTestId("save-state")).toHaveText("saved");
  await page.goto("/");

  const row = page.getByTestId("workspace-list").locator("li", { hasText: "cutoffdelete" });
  await expect(row.getByTestId("incomplete-import")).toContainText("Import did not finish");
  const finished = page.getByTestId("workspace-list").locator("li", { hasText: "finishedone" });
  await expect(finished).toBeVisible();
  await expect(finished.getByTestId("incomplete-import")).toHaveCount(0);

  // Nothing removes it on its own: a reload keeps it.
  await page.reload();
  await expect(row.getByTestId("incomplete-import")).toBeVisible();
  expect(await storedIn(page, "cutoffdelete")).toBe(true);

  // Delete asks first; only the confirmation removes it.
  await row.getByTestId("incomplete-delete").click();
  await expect(row.getByRole("alertdialog")).toContainText("Discard workspace demo?");
  await row.getByTestId("incomplete-confirm-delete").click();
  await expect(row).toHaveCount(0);
  await expect.poll(() => storedIn(page, "cutoffdelete")).toBe(false);
  expect(await storedIn(page, "finishedone")).toBe(true);
});

test("Retry re-imports the recorded source into the same workspace", async ({ page }) => {
  await mockGitHub(page, {
    "/archive/acme/demo/main": { body: archive(DEMO) },
  });
  await leaveUnfinishedImport(page, "cutoffretry", { "half-written.txt": "stale" });
  const row = page.getByTestId("workspace-list").locator("li", { hasText: "cutoffretry" });
  await row.getByTestId("incomplete-retry").click();
  await expect(page).toHaveURL(/\/w\/cutoffretry$/);
  await expect(page.getByTestId("file-tree")).toContainText("package.json");
  await expect(page.getByTestId("file-tree")).not.toContainText("half-written.txt");
  expect(await workspaceMeta(page)).toMatchObject({ name: "demo", source: { owner: "acme" } });
  expect(await workspaceMeta(page)).not.toHaveProperty("state");
});

test("imports a repository with 1,500 files without exhausting Waffle's filesystem request quota", async ({
  page,
}) => {
  const largeRepo: Record<string, string> = {
    "package.json": JSON.stringify({ name: "large-repo" }),
    "README.md": "# Large Repo\n",
  };
  for (let index = 0; index < 1498; index += 1) {
    largeRepo[`packages/pkg-${Math.floor(index / 50)}/file-${index}.ts`] = `export const id = ${index};\n`;
  }
  await mockGitHub(page, {
    "/repo/acme/large-repo": {
      json: { owner: "acme", repo: "large-repo", defaultBranch: "main", sizeKiB: 512 },
    },
    "/archive/acme/large-repo/main": { body: archive(largeRepo) },
  });
  await page.goto("/github/acme/large-repo");
  await expectWorkspace(page);
  await expect(page.getByTestId("file-tree")).toContainText("packages");
  const files = await page.evaluate(() => globalThis.sprockt?.workspace?.files.list());
  // First-open installation may create bun.lock before the explorer is inspected.
  expect(files?.filter((path) => path !== "bun.lock").toSorted()).toEqual(Object.keys(largeRepo).toSorted());
});

test("Retry clears stale directories so a directory can become a file on a newer commit", async ({
  page,
}) => {
  await mockGitHub(page, {
    "/archive/acme/demo/main": {
      body: archive({
        "package.json": DEMO["package.json"],
        assets: "now a plain file\n",
      }),
    },
  });
  await leaveUnfinishedImport(page, "retrydirtofile", { "assets/logo.svg": "<svg/>" });
  const row = page.getByTestId("workspace-list").locator("li", { hasText: "retrydirtofile" });
  await row.getByTestId("incomplete-retry").click();
  await expect(page).toHaveURL(/\/w\/retrydirtofile$/);
  await expect(page.getByTestId("save-state")).toHaveText("saved");
  await expect(page.getByTestId("file-tree")).toContainText("assets");
  expect(await page.evaluate(() => globalThis.sprockt?.workspace?.files.read("assets"))).toBe(
    "now a plain file\n",
  );
  expect(await workspaceMeta(page)).not.toHaveProperty("state");
});

test("new import skips existing empty-directory and live workspaces atomically", async ({
  page,
  context,
}) => {
  // 1. Create an existing idle workspace that contains only an empty directory (no files, no metadata).
  await page.goto("/w/emptycoll1");
  await expect(page.getByTestId("save-state")).toHaveText("saved");
  await page.evaluate(async () => {
    await globalThis.sprockt?.workspace?.runtime.filesystem.mkdirp("/workspace/only-dir");
    await globalThis.sprockt?.workspace?.runtime.filesystem.flush();
  });
  await expect(page.getByTestId("save-state")).toHaveText("saved");
  await page.goto("/");

  // 2. Keep a second workspace live in another tab under attach mode.
  const liveTab = await context.newPage();
  await liveTab.goto("/w/livecoll22");
  await expect(liveTab.getByTestId("save-state")).toHaveText("saved");

  // 3. Force the importer's candidate ids to collide with both before landing on a fresh id.
  // Arm the Math.random queue right before the archive finishes so React module init does not consume it.
  const importer = await context.newPage();
  const demoArchive = archive(DEMO);
  await mockGitHub(importer, {
    "/repo/acme/demo": repoInfo(),
  });
  await importer.route("**/api/github/archive/acme/demo/main", async (route) => {
    await importer.evaluate(
      (ids: string[]) => {
        const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
        const queue = ids.join("").split("");
        const realRandom = Math.random.bind(Math);
        Math.random = () => {
          const next = queue.shift();
          if (!next) {
            Math.random = realRandom;
            return realRandom();
          }
          return (alphabet.indexOf(next) + 0.5) / alphabet.length;
        };
      },
      ["emptycoll1", "livecoll22", "freshclaim"],
    );
    await route.fulfill({
      status: 200,
      body: demoArchive,
      headers: { "content-type": "application/gzip" },
    });
  });
  await importer.goto("/github/acme/demo");
  expect(await expectWorkspace(importer)).toBe("freshclaim");
  await expect(importer.getByTestId("file-tree")).toContainText("package.json");

  // The live tab was never attached to or written into.
  await expect(liveTab.getByTestId("file-tree")).not.toContainText("package.json");
  await expect(liveTab.getByTestId("save-state")).toHaveText("saved");
  await liveTab.close();

  // The empty-directory workspace was never written into either.
  await page.goto("/w/emptycoll1");
  await expect(page.getByTestId("save-state")).toHaveText("saved");
  await expect(page.getByTestId("file-tree")).toContainText("only-dir");
  await expect(page.getByTestId("file-tree")).not.toContainText("package.json");
  expect(await workspaceMeta(page)).toBeUndefined();
});

test("Retry refuses a mismatched source and refuses a workspace open in another tab", async ({
  page,
  context,
}) => {
  await leaveUnfinishedImport(page, "retrysafe", { "stale.txt": "keep" });

  // A Retry URL for a different repository must be rejected without clearing stale.txt.
  await mockGitHub(page, {
    "/repo/other/repo": { json: { owner: "other", repo: "repo", defaultBranch: "main", sizeKiB: 1 } },
    "/archive/other/repo/main": { body: archive({ "other.txt": "nope\n" }) },
  });
  await page.goto("/github/other/repo?into=retrysafe");
  await expect(page.getByTestId("import-error")).toContainText("does not match");

  // Opening retrysafe in another tab holds it; a matching Retry must refuse without clearing it.
  const otherTab = await context.newPage();
  await otherTab.goto("/w/retrysafe");
  await expect(otherTab.getByTestId("file-tree")).toContainText("stale.txt");
  await expect(otherTab.getByTestId("file-tree")).not.toContainText("other.txt");
  await expect(otherTab.getByTestId("save-state")).toHaveText("saved");
  expect(await workspaceMeta(otherTab)).toMatchObject({
    state: "importing",
    source: { kind: "github", owner: "acme", repo: "demo", ref: "main", subdir: "" },
  });

  const retryTab = await context.newPage();
  await mockGitHub(retryTab, {
    "/archive/acme/demo/main": { body: archive(DEMO) },
  });
  await retryTab.goto("/github/acme/demo/tree/main?into=retrysafe");
  await expect(retryTab.getByTestId("import-error")).toContainText("open in another tab");
  await expect(otherTab.getByTestId("file-tree")).toContainText("stale.txt");
  await expect(otherTab.getByTestId("file-tree")).not.toContainText("package.json");
  await retryTab.close();
  await otherTab.close();
});

async function retryRaceOutcome(tab: Page, id: string): Promise<"won" | "rejected"> {
  await expect
    .poll(async () => {
      if (new URL(tab.url()).pathname === `/w/${id}`) return "won";
      if (await tab.getByTestId("import-error").isVisible()) return "rejected";
      return "pending";
    })
    .not.toBe("pending");
  return new URL(tab.url()).pathname === `/w/${id}` ? "won" : "rejected";
}

test("two concurrent Retry tabs serialize exclusively without clobbering the winner", async ({
  page,
  context,
}) => {
  await leaveUnfinishedImport(page, "retryrace", { "stale.txt": "old" });
  await page.close();

  const tabA = await context.newPage();
  const tabB = await context.newPage();
  let arrived = 0;
  let releaseBarrier!: () => void;
  const bothReady = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });
  const body = archive(DEMO);

  await Promise.all(
    [tabA, tabB].map((tab) =>
      tab.route("**/api/github/archive/acme/demo/main", async (route) => {
        arrived += 1;
        if (arrived === 2) releaseBarrier();
        await bothReady;
        await route.fulfill({
          status: 200,
          body,
          headers: { "content-type": "application/gzip" },
        });
      }),
    ),
  );

  await Promise.all([
    tabA.goto("/github/acme/demo/tree/main?into=retryrace"),
    tabB.goto("/github/acme/demo/tree/main?into=retryrace"),
  ]);

  const results = await Promise.all([
    retryRaceOutcome(tabA, "retryrace"),
    retryRaceOutcome(tabB, "retryrace"),
  ]);
  expect(results.toSorted()).toEqual(["rejected", "won"]);

  const winner = results[0] === "won" ? tabA : tabB;
  await expect(winner.getByTestId("save-state")).toHaveText("saved");
  await expect(winner.getByTestId("file-tree")).toContainText("package.json");
  await expect(winner.getByTestId("file-tree")).not.toContainText("stale.txt");
  expect(await workspaceMeta(winner)).not.toHaveProperty("state");

  await tabA.close();
  await tabB.close();
});

test("Retry and Rename on deleted workspaces refuse without recreating their IndexedDB databases", async ({
  page,
  context,
}) => {
  // 1. Delete an unfinished import, then verify Retry reports missing without recreating its DB.
  await leaveUnfinishedImport(page, "deletedretry", { "stale.txt": "old" });
  const incompleteRow = page.getByTestId("workspace-list").locator("li", { hasText: "deletedretry" });
  await incompleteRow.getByTestId("incomplete-delete").click();
  await incompleteRow.getByTestId("incomplete-confirm-delete").click();
  await expect(incompleteRow).toHaveCount(0);

  await mockGitHub(page, {
    "/archive/acme/demo/main": { body: archive(DEMO) },
  });
  await page.goto("/github/acme/demo/tree/main?into=deletedretry");
  await expect(page.getByTestId("import-error")).toContainText("not found");

  // 2. Create a normal workspace, list it in two landing tabs, delete in tab 1, then Rename in tab 2.
  await page.goto("/w/deletedren");
  await expect(page.getByTestId("save-state")).toHaveText("saved");
  // A separate workspace tracks whether both the queued and later discovery refreshes landed.
  await page.goto("/w/discoverylive");
  await expectWorkspace(page);
  await page.goto("/");
  await expect(page.getByTestId("workspace-row-deletedren")).toBeVisible();
  const activeBadge = page.getByTestId("workspace-live-discoverylive");
  await expect(page.getByTestId("workspace-row-discoverylive")).toBeVisible();
  await expect(activeBadge).toHaveCount(0);

  const renameTab = await context.newPage();
  await renameTab.goto("/");
  await expect(renameTab.getByTestId("workspace-row-deletedren")).toBeVisible();
  // Keep this document's list stale through the rename attempts, even if the browser shifts focus.
  await renameTab.evaluate(() => {
    window.addEventListener(
      "focus",
      (event) => {
        if (event.target === window) event.stopImmediatePropagation();
      },
      true,
    );
    document.addEventListener("visibilitychange", (event) => event.stopImmediatePropagation(), true);
  });
  await renameTab.getByTestId("workspace-row-deletedren").hover();
  await renameTab.getByTestId("workspace-rename-deletedren").click();
  const input = renameTab.getByTestId("workspace-rename-input-deletedren");
  await input.fill("ghost-name");

  await page.getByTestId("workspace-row-deletedren").hover();
  await page.getByTestId("workspace-delete-deletedren").click();
  await expect(page.getByTestId("workspace-delete-confirm-deletedren")).toBeVisible();

  const databaseName = storageName("deletedren");
  const maintenanceLock = `bun-wasm:filesystem:indexeddb-maintenance:${databaseName}`;
  // A landing refresh can still see the old name while an existing-only open holds maintenance.
  const restoreDiscovery = await page.evaluateHandle((name) => {
    const original = indexedDB.databases;
    indexedDB.databases = async () => {
      const databases = await original.call(indexedDB);
      if (databases.some((database) => database.name === name)) return databases;
      return databases.concat({ name, version: 1 });
    };
    return () => {
      indexedDB.databases = original;
    };
  }, databaseName);
  // An open connection blocks deleteDatabase() while Delete holds the maintenance lock.
  const blocker = await page.evaluateHandle(async (name) => {
    const opened = Promise.withResolvers<IDBDatabase>();
    const request = indexedDB.open(name);
    request.addEventListener("upgradeneeded", () => request.transaction?.abort(), { once: true });
    request.addEventListener("error", () => opened.reject(request.error), { once: true });
    request.addEventListener("success", () => opened.resolve(request.result), { once: true });
    const state = { database: await opened.promise, deleting: false };
    state.database.addEventListener("versionchange", (event) => {
      state.deleting = event.newVersion === null;
    });
    return state;
  }, databaseName);

  const pendingMaintenanceLocks = () =>
    renameTab.evaluate(async (name) => {
      const snapshot = await navigator.locks.query();
      return snapshot.pending?.filter((lock) => lock.name === name).length ?? 0;
    }, maintenanceLock);
  try {
    await page.getByTestId("workspace-delete-confirm-deletedren").click();
    await expect.poll(() => blocker.evaluate((state) => state.deleting)).toBe(true);

    // Submit without focusing the tab so its focus refresh cannot clear the rename form first.
    // openIdleWorkspace uses non-blocking maintenance claims, so Rename refuses cleanly as busy
    // while Delete holds the exclusive maintenance lock without recreating or modifying the DB.
    await renameTab.getByTestId("workspace-rename-save-deletedren").evaluate((button) => {
      (button as HTMLButtonElement).form?.requestSubmit();
    });
    await expect(renameTab.getByTestId("workspace-rename-input-deletedren")).toHaveCount(0);
    await expect(renameTab.getByTestId("workspace-notice")).toContainText("before renaming");

    // Keep a shared maintenance holder alive so a stale discovery probe sees the name as busy.
    const releaseDiscoveryLock = await renameTab.evaluateHandle((name) => {
      const holding = Promise.withResolvers<void>();
      void navigator.locks.request(name, { mode: "shared" }, () => holding.promise);
      return holding.resolve;
    }, maintenanceLock);
    try {
      await expect.poll(pendingMaintenanceLocks).toBe(1);
      const activeTab = await context.newPage();
      await activeTab.goto("/w/discoverylive");
      await expectWorkspace(activeTab);
      await page.bringToFront();
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await blocker.evaluate((state) => state.database.close());
      await expect(activeBadge).toHaveCount(1);
      await expect(page.getByTestId("workspace-row-deletedren")).toHaveCount(0);

      await activeTab.close();
      await expect
        .poll(() =>
          page.evaluate(
            async (name) => {
              const snapshot = await navigator.locks.query();
              return snapshot.held?.some((lock) => lock.name === name) ?? false;
            },
            `bun-wasm:filesystem:indexeddb:${storageName("discoverylive")}`,
          ),
        )
        .toBe(false);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(activeBadge).toHaveCount(0);
      await expect(page.getByTestId("workspace-row-deletedren")).toHaveCount(0);
    } finally {
      await releaseDiscoveryLock.evaluate((release) => release());
      await releaseDiscoveryLock.dispose();
    }
    // Attempting Rename again after Delete finishes (without focusing renameTab first) must
    // report missing and remove the stale row without recreating its IndexedDB database.
    await renameTab.getByTestId("workspace-rename-deletedren").evaluate((button) => {
      (button as HTMLButtonElement).click();
    });
    await renameTab.getByTestId("workspace-rename-save-deletedren").evaluate((button) => {
      (button as HTMLButtonElement).form?.requestSubmit();
    });
    await expect(renameTab.getByTestId("workspace-row-deletedren")).toHaveCount(0);
  } finally {
    await blocker.evaluate((state) => state.database.close());
    await blocker.dispose();
    await restoreDiscovery.evaluate((restore) => restore());
    await restoreDiscovery.dispose();
  }

  // Confirm IndexedDB has neither deleted database recreated.
  const dbNames = await renameTab.evaluate(async () => {
    const dbs = await indexedDB.databases();
    return dbs.map((db) => db.name ?? "");
  });
  expect(dbNames.filter((name) => name.includes("deletedretry") || name.includes("deletedren"))).toEqual([]);

  // The same landing page can discover an intentional recreation while its workbench is still open.
  await renameTab.goto("/w/deletedren");
  await expectWorkspace(renameTab);
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByTestId("workspace-live-deletedren")).toHaveText("Active in another tab");
  await renameTab.goto("/");
  await expect(renameTab.getByTestId("workspace-row-deletedren")).toBeVisible();
  await expect(renameTab.getByTestId("workspace-live-deletedren")).toHaveCount(0);
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByTestId("workspace-row-deletedren")).toBeVisible();
  await renameTab.close();
});

async function installShareWritePause(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const idbProto = Object.getPrototypeOf(indexedDB) as IDBFactory;
    const subtleProto = Object.getPrototypeOf(crypto.subtle) as SubtleCrypto;
    const realOpen = idbProto.open;
    const realDigest = subtleProto.digest;
    let releasePause!: () => void;
    const waitPause = new Promise<void>((resolve) => {
      releasePause = resolve;
    });
    const host = globalThis as unknown as {
      sprocktPausedShareDb?: string;
      sprocktShareDigestPaused?: boolean;
      sprocktReleaseShareLock?: () => void;
    };
    host.sprocktReleaseShareLock = releasePause;
    let openedDb = "";
    let armedDigest = true;
    idbProto.open = function (this: IDBFactory, name: string, version?: number) {
      if (armedDigest && version !== undefined && name.startsWith("sprockt-")) {
        openedDb = name;
      }
      return version === undefined ? realOpen.call(this, name) : realOpen.call(this, name, version);
    } as IDBFactory["open"];
    subtleProto.digest = async function (
      this: SubtleCrypto,
      algorithm: AlgorithmIdentifier,
      data: BufferSource,
    ) {
      if (armedDigest && openedDb) {
        armedDigest = false;
        host.sprocktPausedShareDb = openedDb;
        host.sprocktShareDigestPaused = true;
        await waitPause;
      }
      return realDigest.call(this, algorithm, data);
    } as SubtleCrypto["digest"];
  });
}

test("cancelling a share restore after IndexedDB opens still persists the incomplete marker for landing cleanup", async ({
  page,
}) => {
  const encoded = await encodeShareFragment([{ path: "hello.txt", bytes: new TextEncoder().encode("hi\n") }]);
  if (!encoded.ok) throw new Error("the fixture fits in a link");

  await installShareWritePause(page);

  await page.goto(`/s#${encoded.fragment}`);
  await expect
    .poll(() =>
      page.evaluate(
        () => (globalThis as unknown as { sprocktPausedShareDb?: string }).sprocktPausedShareDb ?? "",
      ),
    )
    .toMatch(/^sprockt-[a-z0-9]+$/);
  const dbName = await page.evaluate(
    () => (globalThis as unknown as { sprocktPausedShareDb?: string }).sprocktPausedShareDb ?? "",
  );
  const id = dbName.slice("sprockt-".length);

  // Replace the share fragment to cancel the in-flight attempt right after IDB creation while the
  // incomplete marker flush is paused, then return to Sprockt so landing initially sees it busy.
  await page.evaluate(() => {
    location.hash = "#share=not-a-real-link";
  });
  await expect(page.getByTestId("share-error")).toBeVisible();
  await page.getByRole("button", { name: "Back to Sprockt" }).click();

  const row = page.getByTestId("workspace-list").locator("li", { hasText: id });
  await expect(row).toBeVisible();
  await expect(page.getByTestId(`workspace-live-${id}`)).toBeVisible();

  // Release the paused writer while staying on the same landing page; once the writer flushes
  // the incomplete marker and closes, the landing page must refresh automatically to expose Delete.
  await page.evaluate(() => {
    (globalThis as unknown as { sprocktReleaseShareLock?: () => void }).sprocktReleaseShareLock?.();
  });
  await expect(row.getByTestId("incomplete-import")).toBeVisible();
  await expect(page.getByTestId(`workspace-live-${id}`)).toHaveCount(0);

  await row.getByTestId("incomplete-delete").click();
  await row.getByTestId("incomplete-confirm-delete").click();
  await expect(row).toHaveCount(0);
  await expect.poll(() => storedIn(page, id)).toBe(false);
});

async function recordExclusiveMaintenanceProbes(page: Page): Promise<void> {
  await page.evaluate(() => {
    const proto = Object.getPrototypeOf(navigator.locks) as LockManager & {
      sprocktRealRequest?: LockManager["request"];
    };
    const realRequest = proto.sprocktRealRequest ?? proto.request;
    proto.sprocktRealRequest = realRequest;
    const host = globalThis as unknown as { sprocktExclusiveProbes?: string[] };
    host.sprocktExclusiveProbes = [];
    proto.request = function (
      this: LockManager,
      name: string,
      optionsOrCallback: unknown,
      maybeCallback?: unknown,
    ) {
      const hasOptions = typeof optionsOrCallback !== "function";
      const options = hasOptions ? (optionsOrCallback as LockOptions) : undefined;
      if (
        name.startsWith("bun-wasm:filesystem:indexeddb-maintenance:sprockt-") &&
        (options?.mode ?? "exclusive") === "exclusive"
      ) {
        host.sprocktExclusiveProbes?.push(name);
      }
      const callback = (hasOptions ? maybeCallback : optionsOrCallback) as LockGrantedCallback<unknown>;
      return Reflect.apply(realRequest, this, hasOptions ? [name, options!, callback] : [name, callback]);
    } as LockManager["request"];
  });
}

test("a failed starter seed exposes Retry immediately on the landing page without reloading", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByTestId("template-bun-sqlite")).toBeVisible();

  // Fail the project checkpoint (2nd "active" commit) once after the incomplete marker (1st commit) succeeds.
  await page.evaluate(() => {
    const realPut = IDBObjectStore.prototype.put;
    let activeCommits = 0;
    let armed = true;
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      if (
        armed &&
        this.name === "metadata" &&
        key === "active" &&
        this.transaction.db.name.startsWith("sprockt-")
      ) {
        activeCommits += 1;
        if (activeCommits === 2) {
          armed = false;
          this.transaction.abort();
          throw new DOMException("Simulated checkpoint failure", "AbortError");
        }
      }
      return realPut.call(this, value, key);
    };
  });

  await page.getByTestId("template-bun-sqlite").click();
  await expect(page.getByTestId("template-error")).toBeVisible();
  // Without reloading, the incomplete starter appears immediately with Retry and finishes cleanly
  // with only its own writable claim (no competing landing discovery probe before handoff).
  const retryButton = page.getByTestId("incomplete-retry");
  await expect(retryButton).toBeVisible();
  await recordExclusiveMaintenanceProbes(page);
  await retryButton.click();
  const retriedId = await expectWorkspace(page);
  await expect(page.getByTestId("file-tree")).toContainText("server.ts");
  expect(await workspaceMeta(page)).not.toHaveProperty("state");
  const retryProbes = await page.evaluate(
    () => (globalThis as unknown as { sprocktExclusiveProbes?: string[] }).sprocktExclusiveProbes ?? [],
  );
  expect(
    retryProbes.filter((name) => name === `bun-wasm:filesystem:indexeddb-maintenance:sprockt-${retriedId}`),
  ).toHaveLength(1);

  // Launching a fresh starter template from landing must also hand off with only its own claim.
  await page.goto("/");
  await expect(page.getByTestId("template-bun-sqlite")).toBeVisible();
  await recordExclusiveMaintenanceProbes(page);
  await page.getByTestId("template-bun-sqlite").click();
  const freshId = await expectWorkspace(page);
  await expect(page.getByTestId("file-tree")).toContainText("server.ts");
  const launchProbes = await page.evaluate(
    () => (globalThis as unknown as { sprocktExclusiveProbes?: string[] }).sprocktExclusiveProbes ?? [],
  );
  expect(
    launchProbes.filter((name) => name === `bun-wasm:filesystem:indexeddb-maintenance:sprockt-${freshId}`),
  ).toHaveLength(1);
});

test("a cancelled share restore settling during a failing starter Retry still refreshes on landing", async ({
  page,
}) => {
  const encoded = await encodeShareFragment([{ path: "hello.txt", bytes: new TextEncoder().encode("hi\n") }]);
  if (!encoded.ok) throw new Error("the fixture fits in a link");

  await installShareWritePause(page);

  // 1. Cancel a share restore while its writer lock is paused and return to landing.
  await page.goto(`/s#${encoded.fragment}`);
  await expect
    .poll(() =>
      page.evaluate(
        () => (globalThis as unknown as { sprocktPausedShareDb?: string }).sprocktPausedShareDb ?? "",
      ),
    )
    .toMatch(/^sprockt-[a-z0-9]+$/);
  const shareDb = await page.evaluate(
    () => (globalThis as unknown as { sprocktPausedShareDb?: string }).sprocktPausedShareDb ?? "",
  );
  const shareId = shareDb.slice("sprockt-".length);

  await page.evaluate(() => {
    location.hash = "#share=not-a-real-link";
  });
  await expect(page.getByTestId("share-error")).toBeVisible();
  await page.getByRole("button", { name: "Back to Sprockt" }).click();

  const shareRow = page.getByTestId("workspace-list").locator("li", { hasText: shareId });
  await expect(shareRow).toBeVisible();
  await expect(page.getByTestId(`workspace-live-${shareId}`)).toBeVisible();

  // 2. Create an incomplete starter seed on the same landing page by failing its 2nd commit once.
  await page.evaluate((excludedDb) => {
    const realPut = IDBObjectStore.prototype.put;
    let activeCommits = 0;
    let armed = true;
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      const dbName = this.transaction.db.name;
      if (
        armed &&
        this.name === "metadata" &&
        key === "active" &&
        dbName.startsWith("sprockt-") &&
        dbName !== excludedDb
      ) {
        activeCommits += 1;
        if (activeCommits === 2) {
          armed = false;
          this.transaction.abort();
          throw new DOMException("Simulated starter checkpoint failure", "AbortError");
        }
      }
      return realPut.call(this, value, key);
    };
  }, shareDb);

  await page.getByTestId("template-bun-sqlite").click();
  await expect(page.getByTestId("template-error")).toBeVisible();
  const starterRow = page
    .getByTestId("workspace-list")
    .locator("li")
    .filter({ has: page.getByTestId("incomplete-retry") });
  await expect(starterRow).toHaveCount(1);
  const starterTestId = (await starterRow.getAttribute("data-testid")) ?? "";
  const starterId = starterTestId.slice("workspace-row-".length);
  expect(starterId).not.toBe("");
  expect(starterId).not.toBe(shareId);

  // 3. During starter Retry, release the paused share writer and wait until it closes completely,
  // then fail the starter Retry checkpoint so the visitor stays on landing without a reload.
  await page.evaluate(
    ({ shareDbName, starterDbName }) => {
      const lockProto = Object.getPrototypeOf(navigator.locks) as LockManager & {
        sprocktRealRequest?: LockManager["request"];
      };
      const realRequest = lockProto.sprocktRealRequest ?? lockProto.request;
      lockProto.sprocktRealRequest = realRequest;
      const host = globalThis as unknown as { sprocktReleaseShareLock?: () => void };
      let armedLock = true;
      const waitShareSettled = async (): Promise<void> => {
        host.sprocktReleaseShareLock?.();
        // Taking the maintenance lock exclusively waits deterministically until the share writer
        // finishes flushing the incomplete marker, closes, and fires notifyWorkspaceWriterSettled().
        await realRequest.call(
          navigator.locks,
          `bun-wasm:filesystem:indexeddb-maintenance:${shareDbName}`,
          { mode: "exclusive" },
          () => undefined,
        );
      };
      lockProto.request = function (
        this: LockManager,
        name: string,
        optionsOrCallback: unknown,
        maybeCallback?: unknown,
      ) {
        const hasOptions = typeof optionsOrCallback !== "function";
        const callback = (hasOptions ? maybeCallback : optionsOrCallback) as LockGrantedCallback<unknown>;
        if (armedLock && name === `bun-wasm:filesystem:indexeddb:${starterDbName}`) {
          armedLock = false;
          const wrapped: LockGrantedCallback<unknown> = async (lock) => {
            if (lock) await waitShareSettled();
            return callback(lock);
          };
          return Reflect.apply(
            realRequest,
            this,
            hasOptions ? [name, optionsOrCallback as LockOptions, wrapped] : [name, wrapped],
          );
        }
        return Reflect.apply(
          realRequest,
          this,
          hasOptions ? [name, optionsOrCallback as LockOptions, callback] : [name, callback],
        );
      } as LockManager["request"];

      const realPut = IDBObjectStore.prototype.put;
      let armedFail = true;
      IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
        if (
          armedFail &&
          this.name === "metadata" &&
          key === "active" &&
          this.transaction.db.name === starterDbName
        ) {
          armedFail = false;
          this.transaction.abort();
          throw new DOMException("Simulated retry checkpoint failure", "AbortError");
        }
        return realPut.call(this, value, key);
      };
    },
    { shareDbName: shareDb, starterDbName: `sprockt-${starterId}` },
  );

  await starterRow.getByTestId("incomplete-retry").click();
  // Without reloading or refocusing, the share row must transition from busy to incomplete + Delete.
  await expect(shareRow.getByTestId("incomplete-import")).toBeVisible();
  await expect(page.getByTestId(`workspace-live-${shareId}`)).toHaveCount(0);
  await shareRow.getByTestId("incomplete-delete").click();
  await shareRow.getByTestId("incomplete-confirm-delete").click();
  await expect(shareRow).toHaveCount(0);
  await expect.poll(() => storedIn(page, shareId)).toBe(false);
});

/** Whether GitHub answers from this machine; the real-repository test needs it. */
async function githubReachable(): Promise<boolean> {
  try {
    const response = await fetch("https://api.github.com/zen", { signal: AbortSignal.timeout(5000) });
    return response.ok;
  } catch {
    return false;
  }
}

test("imports a small real public repository through the proxy code", async ({ page }) => {
  test.skip(!(await githubReachable()), "GitHub is not reachable from this machine");
  // The Worker's proxy runs here in the test process, against the real GitHub.
  const proxy = createGitHubProxy();
  const probe = await proxy(new Request("https://sprockt.dev/api/github/repo/octocat/Hello-World"));
  test.skip(probe.status === 429, "GitHub's unauthenticated API limit is used up on this machine");
  // GitHub's unauthenticated limit is shared by every job on a CI runner's address, and it can
  // run out partway through the import. That, or GitHub failing, is not a Sprockt failure.
  const trouble: string[] = [];
  await page.route("**/api/github/**", async (route) => {
    const response = await proxy(new Request(route.request().url())).catch((error: unknown) => {
      trouble.push(`network error: ${String(error)}`);
      return undefined;
    });
    if (!response) return route.abort();
    if (response.status === 429 || response.status >= 500) trouble.push(`HTTP ${response.status}`);
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
  });
  await page.goto("/github/octocat/Hello-World");
  await expect
    .poll(() => trouble.length > 0 || /\/w\/[a-z0-9]+$/.test(new URL(page.url()).pathname))
    .toBe(true);
  test.skip(trouble.length > 0, `GitHub did not serve the import: ${trouble.join(", ")}`);
  await expectWorkspace(page);
  await expect(page.getByTestId("file-tree")).toContainText("README");
  await expect(page.getByTestId("workspace-name")).toHaveText("Hello-World");
  await expect(page.getByTestId("explorer-workspace-name")).toHaveText("Hello-World");
  expect(await workspaceMeta(page)).toMatchObject({
    name: "Hello-World",
    source: { owner: "octocat", repo: "Hello-World" },
  });
});

test("hydrates project names for existing workspaces without localStorage hints", async ({ page }) => {
  await mockGitHub(page, {
    "/repo/acme/demo": repoInfo(),
    "/archive/acme/demo/main": { body: archive(DEMO) },
  });
  await page.goto("/github/acme/demo");
  const id = await expectWorkspace(page);
  await expect(page.getByTestId("workspace-name")).toHaveText("demo");

  // Simulate an existing workspace whose browser has no localStorage hint at all, and record
  // every title shown on the boot card so we verify hydration updates BootProgress before boot ends.
  await page.evaluate(() => localStorage.clear());
  await page.addInitScript(() => {
    const titles: string[] = [];
    (globalThis as Record<string, unknown>).bootCardTitles = titles;
    const record = () => {
      const text = document.querySelector('[data-testid="boot-progress"] .wb-boot-title')?.textContent;
      if (text && titles.at(-1) !== text) titles.push(text);
    };
    const observer = new MutationObserver(record);
    observer.observe(document, { childList: true, subtree: true, characterData: true });
  });
  await page.goto(`/w/${id}`);
  await expect(page.getByTestId("save-state")).toHaveText("saved");
  await expect(page.getByTestId("workspace-name")).toHaveText("demo");
  await expect(page.getByTestId("explorer-workspace-name")).toHaveText("demo");
  expect(
    await page.evaluate(() => (globalThis as Record<string, unknown>).bootCardTitles as string[]),
  ).toContain("demo");

  // An existing workspace with no workspace.json hydrates from its root package.json.
  await page.goto("/w/legacyproj");
  await expect(page.getByTestId("save-state")).toHaveText("saved");
  await page.evaluate(async () => {
    const workspace = globalThis.sprockt?.workspace;
    await workspace?.files.write("package.json", JSON.stringify({ name: "hydrated-pkg" }));
    await workspace?.runtime.filesystem.flush();
    localStorage.clear();
  });
  await expect(page.getByTestId("save-state")).toHaveText("saved");
  await page.reload();
  await expect(page.getByTestId("save-state")).toHaveText("saved");
  await expect(page.getByTestId("workspace-name")).toHaveText("hydrated-pkg");
  await expect(page.getByTestId("explorer-workspace-name")).toHaveText("hydrated-pkg");
  expect(
    await page.evaluate(() => (globalThis as Record<string, unknown>).bootCardTitles as string[]),
  ).toContain("hydrated-pkg");
});

/** A valid npm `.tgz` tarball (`package/...`), as published on GitHub Releases. */
function npmTarball(files: Readonly<Record<string, string>>): Buffer {
  const entries: TarFixtureEntry[] = Object.entries(files).map(([path, text]) => ({
    path: `package/${path}`,
    bytes: text,
  }));
  return gzipSync(buildTar(entries));
}

test("bun install fetches public GitHub Release .tgz dependencies through the same-origin proxy", async ({
  page,
}) => {
  const releaseTarball = npmTarball({
    "package.json": JSON.stringify({ name: "release-demo", version: "1.0.0", main: "index.js" }),
    "index.js": 'module.exports = { greeting: "hello-from-release-tgz" };\n',
  });
  const releaseUrl = "https://github.com/acme/release-demo/releases/download/v1.0.0/release-demo-1.0.0.tgz";
  const cdnUrl =
    "https://release-assets.githubusercontent.com/github-production-release-asset/42/asset-id?sp=r&sig=ok";

  const proxyUpstreamCalls: string[] = [];
  const proxy = createGitHubProxy({
    fetch: async (url) => {
      proxyUpstreamCalls.push(url);
      if (url === releaseUrl) {
        return new Response(null, { status: 302, headers: { location: cdnUrl } });
      }
      if (url === cdnUrl) {
        return new Response(new Uint8Array(releaseTarball), {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(releaseTarball.byteLength),
          },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const proxiedRequests: { readonly path: string; readonly cacheControl?: string }[] = [];
  const directGitHubRequests: string[] = [];
  await page.route("https://github.com/**", (route) => {
    directGitHubRequests.push(route.request().url());
    return route.abort();
  });
  await page.route("https://release-assets.githubusercontent.com/**", (route) => {
    directGitHubRequests.push(route.request().url());
    return route.abort();
  });
  await page.route("**/api/github/**", async (route) => {
    const reqUrl = route.request().url();
    proxiedRequests.push({
      path: new URL(reqUrl).pathname,
      cacheControl: route.request().headers()["cache-control"],
    });
    const response = await proxy(new Request(reqUrl, { method: route.request().method() }));
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
  });

  await page.goto("/w/reltgztest");
  await expect(page.getByTestId("save-state")).toHaveText("saved");
  await page.evaluate(async (depUrl) => {
    await globalThis.sprockt?.workspace?.files.write(
      "package.json",
      JSON.stringify({ name: "rel-consumer", dependencies: { "release-demo": depUrl } }, null, 2),
    );
    await globalThis.sprockt?.workspace?.runtime.filesystem.flush();
  }, releaseUrl);
  await expect(page.getByTestId("save-state")).toHaveText("saved");

  await runInTerminal(page, `bun install && bun -e 'console.log(require("release-demo").greeting)'`);
  await expect.poll(() => terminalText(page)).toContain("hello-from-release-tgz");
  expect(directGitHubRequests).toEqual([]);
  const expectedPath = "/api/github/release/acme/release-demo/v1.0.0/release-demo-1.0.0.tgz";
  expect(new Set(proxiedRequests.map(({ path }) => path))).toEqual(new Set([expectedPath]));
  expect(new Set(proxyUpstreamCalls)).toEqual(new Set([releaseUrl, cdnUrl]));

  proxiedRequests.length = 0;
  await runInTerminal(page, "bun install --no-cache && echo release-refreshed");
  await expect.poll(() => terminalText(page)).toMatch(/^release-refreshed$/m);
  expect(proxiedRequests).toContainEqual({ path: expectedPath, cacheControl: "no-cache" });

  proxiedRequests.length = 0;
  await runInTerminal(
    page,
    `bun -e 'await fetch(${JSON.stringify(releaseUrl)}, { headers: { accept: "application/vnd.bun.install-tarball" } }).catch(() => console.log("direct-fetch-failed"))'`,
  );
  await expect.poll(() => terminalText(page)).toMatch(/^direct-fetch-failed$/m);
  expect(directGitHubRequests).toEqual([releaseUrl]);
  expect(proxiedRequests).toEqual([]);
});

async function holdMetaNameLock(page: Page, workspaceId: string): Promise<void> {
  await page.evaluate(async (id) => {
    const acquired = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    (globalThis as Record<string, unknown>).releaseMetaLock = released.resolve;
    void navigator.locks.request(`sprockt:${id}:meta-name`, () => {
      acquired.resolve();
      return released.promise;
    });
    await acquired.promise;
  }, workspaceId);
}

async function releaseMetaNameLock(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      const release = (globalThis as Record<string, unknown>).releaseMetaLock;
      if (typeof release === "function") release();
    })
    .catch(() => undefined);
}

async function uploadFolderViaInput(page: Page, relativePath: string, content: string): Promise<void> {
  await page.getByTestId("upload-folder-input").evaluate(
    (element: HTMLInputElement, payload) => {
      const transfer = new DataTransfer();
      const fileName = payload.relativePath.slice(payload.relativePath.lastIndexOf("/") + 1);
      transfer.items.add(new File([payload.content], fileName, { type: "text/plain" }));
      element.files = transfer.files;
      const uploaded = element.files[0];
      if (uploaded) Object.defineProperty(uploaded, "webkitRelativePath", { value: payload.relativePath });
      element.dispatchEvent(new Event("change", { bubbles: true }));
    },
    { relativePath, content },
  );
}

test("uploaded folder name survives leaving and reopening even while another tab holds the naming lock", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await page.getByTestId("template-blank").click();
  const id = await expectWorkspace(page);
  await expect(page.getByTestId("workspace-name")).toHaveText("workspace");

  // Hold the per-workspace naming Web Lock in a second tab during upload and leave.
  const locker = await context.newPage();
  await locker.goto("/");
  await holdMetaNameLock(locker, id);

  try {
    await uploadFolderViaInput(page, "named-folder/index.ts", "export const ok = 1;\n");
    await expect(page.getByTestId("file-tree")).toContainText("named-folder");
    await expect(page.getByTestId("save-state")).toHaveText("saved");

    // Leave the workspace while the lock is still held.
    await page.goto("/");
    await expect(page.getByTestId("template-blank")).toBeVisible();
  } finally {
    await releaseMetaNameLock(locker);
    await locker.close();
  }

  // Reopen once the lock is released: the uploaded folder name is applied and persisted.
  await page.goto(`/w/${id}`);
  await expect(page.getByTestId("save-state")).toHaveText("saved");
  await expect(page.getByTestId("workspace-name")).toHaveText("named-folder");
  await expect(page.getByTestId("explorer-workspace-name")).toHaveText("named-folder");
  await expect.poll(() => workspaceMeta(page)).toMatchObject({ name: "named-folder" });
});
