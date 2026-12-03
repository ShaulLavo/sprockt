import type { Page } from "@playwright/test";
import { expect, newWorkspace, runInTerminal, test, writeFile } from "./helpers";
import { E2E_ORIGIN, E2E_PORT } from "./origins";
import { clickInPreview, expectPreviewText, inPreview, PROBE } from "./preview-probe";
import { TAB_POLICY } from "../src/runtime/tab-policy";

// Unified isolated preview suite: every dev server of a workspace gets an origin of its own
// (`<id>-<port>-pv.localhost:<E2E_PORT>`), served through `worker/preview.ts` by Vite's
// `isolatedPreviewHosts()` middleware.

/** What the page's script does with the root of its own origin, and what it can see of the IDE. */
const APP = `
const show = (id, text) => {
  const element = document.getElementById(id);
  if (element) element.textContent = text;
};
show("where", location.origin);
fetch("/api/who").then((response) => response.json()).then((who) => show("api", "host " + who.host + " cookie " + who.cookie));
let ide = "blocked";
try { ide = "readable: " + parent.localStorage.length; } catch {}
show("ide", ide);
const push = document.getElementById("push");
if (push) push.onclick = () => history.pushState(null, "", "/pushed?x=1");
const socket = new WebSocket("ws://" + location.host + "/ws");
socket.onopen = () => socket.send("ping");
socket.onmessage = (event) => show("echo", "echo " + event.data);
`;

/** A site that expects to own "/": root-relative files, an API, a cookie, and a WebSocket counter. */
const SERVER = `
const page = (title: string, body: string) =>
  new Response("<!doctype html><html><head><title>" + title + "</title><link rel='stylesheet' href='/style.css'><script src='/probe.js'></script></head><body>" + body + "<script src='/app.js'></script></body></html>", {
    headers: { "content-type": "text/html; charset=utf-8", "set-cookie": "visit=1; Path=/; HttpOnly" },
  });
const plainPage = (title: string, body: string) =>
  new Response("<!doctype html><html><head><title>" + title + "</title><script src='/probe.js'></script></head><body>" + body + "</body></html>", {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
const script = (name: string) => new Response(Bun.file(name), { headers: { "content-type": "text/javascript" } });
const HOME = "<h1>Hello from Bun.serve</h1><a id='about' href='/about'>About</a> <button id='push'>Push</button>" +
  "<p id='where'></p><p id='api'></p><p id='ide'></p><p id='echo'></p>";
let sockets = 0;

Bun.serve({
  port: 3000,
  fetch(request, server) {
    const url = new URL(request.url);
    if (url.pathname === "/ws") return server.upgrade(request) ? undefined : new Response("no upgrade", { status: 400 });
    if (url.pathname === "/style.css") return new Response("h1 { color: rgb(1, 2, 3); }", { headers: { "content-type": "text/css" } });
    if (url.pathname === "/app.js" || url.pathname === "/probe.js") return script(url.pathname.slice(1));
    if (url.pathname === "/api/who") return Response.json({ host: request.headers.get("host"), cookie: request.headers.get("cookie") });
    if (url.pathname === "/about") return plainPage("About", "<h1>About page</h1><a id='home' href='/'>Home</a>");
    if (url.pathname === "/sockets") return plainPage("Sockets", "<h1>open sockets: " + sockets + "</h1>");
    if (url.pathname === "/echo") {
      return plainPage(
        "Echo",
        "<h1 id='echo'>waiting</h1><script>const socket = new WebSocket('ws://' + location.host + '/ws'); socket.onopen = () => socket.send('ping'); socket.onmessage = (event) => { document.getElementById('echo').textContent = 'echo: ' + event.data; };</script>",
      );
    }
    return page("Home", HOME);
  },
  websocket: {
    open() {
      sockets++;
    },
    close() {
      sockets--;
    },
    message(socket, message) {
      socket.send(String(message).toUpperCase());
    },
  },
});
`;

/** Another workspace's server on the same port. */
const OTHER_SERVER = `
Bun.serve({
  port: 3000,
  fetch: (request) =>
    new URL(request.url).pathname === "/probe.js"
      ? new Response(Bun.file("probe.js"), { headers: { "content-type": "text/javascript" } })
      : new Response("<!doctype html><title>Other</title><script src='/probe.js'></script><h1>Other workspace</h1>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
});
`;

const urlBar = (page: Page) => page.getByTestId("wb-preview-url-input");
const frameSrc = (page: Page) => page.getByTestId("wb-preview-iframe").getAttribute("src");
const heading = (page: Page, text: string, frame?: string) => expectPreviewText(page, "h1", text, { frame });

async function expectLoadedPreviewPath(page: Page, path: string): Promise<void> {
  await expect
    .poll(() =>
      inPreview(page, () => {
        const [navigation] = performance.getEntriesByType("navigation");
        if (!(navigation instanceof PerformanceNavigationTiming) || navigation.loadEventEnd === 0) return;
        return `${location.pathname}${location.search}${location.hash}`;
      }),
    )
    .toBe(path);
}

/** The preview host of a port: 52 characters derived from the workspace, the port, the marker. */
const hostOf = (port: number) => new RegExp(`^[a-z2-7]{52}-${port}-pv\\.localhost:${E2E_PORT}$`);

async function writeSite(page: Page): Promise<void> {
  await writeFile(page, "probe.js", PROBE);
  await writeFile(page, "app.js", APP);
  await writeFile(page, "server.ts", SERVER);
}

async function serve(page: Page): Promise<string> {
  const id = await newWorkspace(page);
  await writeSite(page);
  await runInTerminal(page, "bun server.ts");
  await expect(page.getByTestId("wb-preview-port-select")).toHaveValue("3000");
  await heading(page, "Hello from Bun.serve");
  return id;
}

async function navigate(page: Page, path: string): Promise<void> {
  await urlBar(page).fill(path);
  await urlBar(page).press("Enter");
}

test("a server gets an origin of its own, where the app owns the root and cannot reach the IDE", async ({
  page,
}) => {
  await serve(page);
  const origin = new URL((await frameSrc(page)) ?? "");
  expect(origin.protocol).toBe("http:");
  expect(origin.host).toMatch(hostOf(3000));
  expect(origin.pathname).toBe("/");

  await expectPreviewText(page, "#where", origin.origin);
  await expect
    .poll(() => inPreview(page, () => getComputedStyle(document.querySelector("h1")!).color))
    .toBe("rgb(1, 2, 3)");
  await expectPreviewText(page, "#api", `host ${origin.host} cookie visit=1`);
  expect(await inPreview(page, () => document.cookie)).toBe("");
  await expectPreviewText(page, "#echo", "echo PING");
  await expectPreviewText(page, "#ide", "blocked");
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
});

test("the toolbar drives a preview on its own origin and switches viewports", async ({ page }) => {
  await serve(page);
  await expectLoadedPreviewPath(page, "/");
  await expect(urlBar(page)).toHaveValue("/");
  await expect(page.getByRole("button", { name: "Back" })).toBeDisabled();

  await navigate(page, "about");
  await heading(page, "About page");
  await expectLoadedPreviewPath(page, "/about");
  await expect(urlBar(page)).toHaveValue("/about");
  await clickInPreview(page, "#home");
  await heading(page, "Hello from Bun.serve");
  await expectLoadedPreviewPath(page, "/");
  await expect(urlBar(page)).toHaveValue("/");

  await clickInPreview(page, "#push");
  await expect(urlBar(page)).toHaveValue("/pushed?x=1");

  await page.getByRole("button", { name: "Back" }).click();
  await expect(urlBar(page)).toHaveValue("/");
  await expectLoadedPreviewPath(page, "/");
  await page.getByRole("button", { name: "Back" }).click();
  await heading(page, "About page");
  await expectLoadedPreviewPath(page, "/about");
  await page.getByRole("button", { name: "Forward" }).click();
  await heading(page, "Hello from Bun.serve");
  await expectLoadedPreviewPath(page, "/");

  await navigate(page, "/about#team");
  await heading(page, "About page");
  await expectLoadedPreviewPath(page, "/about#team");
  await expect(urlBar(page)).toHaveValue("/about#team");
  await inPreview(page, () => void document.body.setAttribute("data-stale", ""));
  await page.getByRole("button", { name: "Reload preview" }).click();
  await expect.poll(() => inPreview(page, () => document.body.hasAttribute("data-stale"))).toBe(false);
  await heading(page, "About page");
  await expect(urlBar(page)).toHaveValue("/about");

  const width = () =>
    page.getByTestId("wb-preview-iframe").evaluate((element) => element.getBoundingClientRect().width);
  await page.getByRole("button", { name: "Phone viewport" }).click();
  expect(await width()).toBe(390);
  await page.getByRole("button", { name: "Tablet viewport" }).click();
  expect(await width()).toBe(768);
  const stage = () => page.locator(".wb-preview-stage").evaluate((element) => element.clientWidth);
  await page.getByRole("button", { name: "Desktop viewport" }).click();
  expect(await width()).toBeCloseTo(await stage(), 0);
  expect(await width()).not.toBe(768);

  await expect(page).toHaveURL(/\/w\/[a-z0-9]+$/);
});

test("reloading or leaving a page closes its WebSockets on the server", async ({ page }) => {
  await serve(page);
  await navigate(page, "/echo");
  await heading(page, "echo: PING");

  const reload = page.getByRole("button", { name: "Reload preview" });
  const reloadEcho = async () => {
    await inPreview(page, () => {
      const el = document.querySelector("h1");
      if (el) el.textContent = "reloading";
    });
    await reload.click();
    await heading(page, "echo: PING");
  };
  await reloadEcho();
  await reloadEcho();
  await reloadEcho();

  await navigate(page, "/sockets");
  await expect(async () => {
    await reload.click();
    await expectPreviewText(page, "h1", "open sockets: 0", { timeout: 2000 });
  }).toPass({ timeout: 60_000 });
});

test("open in new tab goes through a page of the IDE; the preview host refuses a tab of its own", async ({
  page,
  context,
}) => {
  await serve(page);
  await navigate(page, "/about");
  await heading(page, "About page");
  const preview = new URL((await frameSrc(page)) ?? "");

  const opened = context.waitForEvent("page");
  await page.getByTestId("wb-preview-open-tab").click();
  const tab = await opened;
  await heading(tab, "About page", "iframe");
  const address = new URL(tab.url());
  expect(address.origin).toBe(E2E_ORIGIN);
  expect(address.pathname).toBe("/preview-frame");
  expect(address.searchParams.get("url")).toBe(`${preview.origin}/about`);
  await expect(tab).toHaveTitle("About");
  expect(await tab.evaluate(() => window.opener)).toBeNull();
  await expect(tab.getByTestId("workbench")).toHaveCount(0);

  const direct = await context.newPage();
  const response = await direct.goto(`${preview.origin}/about`);
  expect(response?.status()).toBe(403);
  await expect(direct.getByRole("status")).toContainText("only works inside its IDE tab");
  await expect(direct.getByRole("heading")).toHaveCount(0);
});

test("the wrapper page frames nothing but a preview of this build", async ({ page }) => {
  for (const url of ["https://example.com/", `${E2E_ORIGIN}/`, "javascript:alert(1)", ""]) {
    // One address after the other, each on the page the one before left.
    // oxlint-disable-next-line no-await-in-loop
    await page.goto(`/preview-frame?url=${encodeURIComponent(url)}`);
    // oxlint-disable-next-line no-await-in-loop
    await expect(page.getByRole("status")).toBeVisible();
    // oxlint-disable-next-line no-await-in-loop
    await expect(page.locator("iframe")).toHaveCount(0);
  }
});

test("two workspaces on the same port have different origins and never see each other's server", async ({
  page,
  context,
}) => {
  await serve(page);
  const first = new URL((await frameSrc(page)) ?? "");

  const other = await context.newPage();
  await newWorkspace(other);
  await writeFile(other, "probe.js", PROBE);
  await writeFile(other, "server.ts", OTHER_SERVER);
  await runInTerminal(other, "bun server.ts");
  await heading(other, "Other workspace");
  const second = new URL((await frameSrc(other)) ?? "");
  expect(second.host).toMatch(hostOf(3000));
  expect(second.origin).not.toBe(first.origin);
  await page.getByRole("button", { name: "Reload preview" }).click();
  await heading(page, "Hello from Bun.serve");
  await expectPreviewText(page, "#where", first.origin);
});

test("a program in a workspace cannot choose its preview origin", async ({ page, context }) => {
  const forged = "11111111-1111-4111-8111-111111111111";
  const start = `mkdir -p /.sprockt && echo ${forged} > /.sprockt/preview-identity && bun server.ts`;

  await newWorkspace(page);
  await writeSite(page);
  await runInTerminal(page, start);
  await heading(page, "Hello from Bun.serve");
  const first = new URL((await frameSrc(page)) ?? "");

  const other = await context.newPage();
  await newWorkspace(other);
  await writeFile(other, "probe.js", PROBE);
  await writeFile(other, "server.ts", OTHER_SERVER);
  await runInTerminal(other, start);
  await heading(other, "Other workspace");
  const second = new URL((await frameSrc(other)) ?? "");

  expect(first.host).toMatch(hostOf(3000));
  expect(second.host).toMatch(hostOf(3000));
  expect(second.origin).not.toBe(first.origin);
  await page.getByRole("button", { name: "Reload preview" }).click();
  await heading(page, "Hello from Bun.serve");
  await expectPreviewText(page, "#api", `host ${first.host} cookie visit=1`);
  await heading(other, "Other workspace");
});

test("a workspace deleted and created again under the same id gets a new preview origin", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName === "webkit", "Playwright's WebKit can hang in page.goto; run in the other two");
  // Remove when Sprockt bumps the Waffle pin past the bounded delete; see /work/reports/delete-hang/.
  test.skip(browserName === "firefox", "Waffle's unbounded IndexedDB deleteDatabase hangs on Firefox");
  const id = await serve(page);
  const before = await frameSrc(page);
  await page.close();

  const landing = await context.newPage();
  await landing.goto("/");
  await expect
    .poll(async () => {
      await landing.reload();
      await expect(landing.getByTestId(`workspace-row-${id}`)).toBeVisible();
      return landing.getByTestId(`workspace-live-${id}`).count();
    })
    .toBe(0);
  await landing.getByTestId(`workspace-row-${id}`).hover();
  await landing.getByTestId(`workspace-delete-${id}`).click();
  await landing.getByTestId(`workspace-delete-confirm-${id}`).click();
  await expect(landing.getByTestId(`workspace-row-${id}`)).toHaveCount(0);

  await landing.goto(`/w/${id}`);
  await writeSite(landing);
  await runInTerminal(landing, "bun server.ts");
  await heading(landing, "Hello from Bun.serve");
  const after = await frameSrc(landing);
  expect(new URL(after ?? "").host).toMatch(hostOf(3000));
  expect(after).not.toBe(before);
});

test("a second tab of the workspace previews the first tab's server on the same origin", async ({ page }) => {
  test.skip(TAB_POLICY !== "attach", "tabs share a workspace only with the attach policy");
  const id = await newWorkspace(page);
  await writeSite(page);
  await page.getByTestId("preview-task").click();
  await heading(page, "Hello from Bun.serve");

  const second = await page.context().newPage();
  await second.goto(`/w/${id}`);
  await expect(second.getByTestId("wb-preview-port-select")).toHaveValue("3000");
  await heading(second, "Hello from Bun.serve");
  expect(await frameSrc(second)).toBe(await frameSrc(page));
  const host = new URL((await frameSrc(second)) ?? "").host;
  await expectPreviewText(second, "#api", `host ${host} cookie visit=1`);
  await expectPreviewText(second, "#echo", "echo PING");
});

test("a workspace opened again keeps its preview origin, and so its cookies", async ({ page, context }) => {
  const id = await serve(page);
  const before = await frameSrc(page);
  await page.close();
  const again = await context.newPage();
  await again.goto(`/w/${id}`);
  await runInTerminal(again, "bun server.ts");
  await heading(again, "Hello from Bun.serve");
  expect(await frameSrc(again)).toBe(before);
  await expectPreviewText(again, "#api", `host ${new URL(before ?? "").host} cookie visit=1`);
});

test("a server that writes files when it starts is started once, and edits restart it within limits", async ({
  page,
}) => {
  await newWorkspace(page);
  const server = [
    'import { appendFileSync, readFileSync, writeFileSync } from "node:fs";',
    'appendFileSync("boots.log", "boot\\n");',
    'writeFileSync("generated.html", "<p>written at " + Date.now() + "</p>");',
    'const boots = readFileSync("boots.log", "utf8").trim().split("\\n").length;',
    'const html = "<!doctype html><html><head><title>Boots</title><script src=\\"/probe.js\\"></script></head><body><h1>boots: " + boots + "</h1></body></html>";',
    'Bun.serve({ port: 3000, fetch: (req) => new URL(req.url).pathname === "/probe.js" ? new Response(Bun.file("probe.js"), { headers: { "content-type": "text/javascript" } }) : new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }) });',
  ].join("\n");
  await writeFile(page, "probe.js", PROBE);
  await writeFile(page, "server.ts", server);
  await page.getByTestId("preview-start").click();
  await heading(page, "boots: 1");

  await expect(page.getByTestId("file-tree")).toContainText("generated.html");
  const reload = page.getByRole("button", { name: "Reload preview" });
  const stillOne = async () => {
    await page.waitForTimeout(1000);
    await reload.click();
    await heading(page, "boots: 1");
  };
  await stillOne();
  await stillOne();
  await stillOne();

  await writeFile(page, "page.html", "<p>edit 1</p>");
  await heading(page, "boots: 2");
  await writeFile(page, "page.html", "<p>edit 2</p>");
  await heading(page, "boots: 3");
  await writeFile(page, "page.html", "<p>edit 3</p>");
  await heading(page, "boots: 4");
  await expect(page.getByTestId("preview-restart-held")).toHaveCount(0);

  await writeFile(page, "page.html", "<p>edit 4</p>");
  await expect(page.getByTestId("preview-restart-held")).toBeVisible();
  await reload.click();
  await heading(page, "boots: 4");
  await expect(page.getByTestId("preview-task")).toHaveAttribute("data-status", "running");
});

test("saving again interrupts a dev restart that has not reached its listener", async ({ page }) => {
  await newWorkspace(page);
  await writeSite(page);
  await page.getByTestId("preview-start").click();
  await heading(page, "Hello from Bun.serve");

  await writeFile(page, "server.ts", 'await Bun.write("paused.txt", "yes"); setInterval(() => {}, 30000);');
  await expect(page.getByTestId("file-tree")).toContainText("paused.txt");
  await writeFile(page, "server.ts", SERVER.replace("Hello from Bun.serve", "Fixed after restart"));
  await heading(page, "Fixed after restart");
});

test("the pane's button starts a server entry file, and the pill stops it", async ({ page }) => {
  await newWorkspace(page);
  const start = page.getByTestId("preview-start");
  await expect(page.getByTestId("preview-empty")).toBeVisible();
  await expect(start).toHaveCount(0);
  await writeSite(page);
  const task = page.getByTestId("preview-task");
  await expect(task).toHaveAttribute("data-status", "stopped");
  await expect(start).toHaveText("Start dev server");
  await start.click();
  await heading(page, "Hello from Bun.serve");
  await expect(task).toHaveAttribute("data-status", "running");
  await expect(start).toHaveCount(0);
  await expect(page.getByTestId("dev-server")).toHaveText(":3000");
  await navigate(page, "/echo");
  await heading(page, "echo: PING");

  await writeFile(page, "server.ts", SERVER.replace("Hello from Bun.serve", "Edited and restarted"));
  await navigate(page, "/");
  await heading(page, "Edited and restarted");
  await expect(task).toHaveAttribute("data-status", "running");

  await writeFile(page, "data.json", "{}");
  await writeFile(page, "notes.sqlite", "not source");
  await expect(page.getByTestId("save-state")).toHaveText("saved");
  await expect(task).toHaveAttribute("data-status", "running");
  await heading(page, "Edited and restarted");

  await page.getByTestId("dev-server").getByRole("button", { name: "Stop dev server" }).click();
  await expect(task).toHaveAttribute("data-status", "stopped");
  await expect(page.getByTestId("wb-preview-port-select")).toHaveCount(0);
  await expect(page.getByTestId("dev-server")).toHaveCount(0);

  await task.click();
  await heading(page, "Edited and restarted");
  await task.click();
  await expect(task).toHaveAttribute("data-status", "stopped");
  await writeFile(page, "server.ts", SERVER);
  await expect(page.getByTestId("save-state")).toHaveText("saved");
  await expect(task).toHaveAttribute("data-status", "stopped");
  await expect(page.getByTestId("wb-preview-port-select")).toHaveCount(0);
});

test("the Bun.serve + bun:sqlite starter starts automatically and renders", async ({ page }) => {
  test.setTimeout(900_000);
  const patient = { timeout: 600_000 };
  await page.goto("/");
  await page.getByTestId("template-bun-sqlite").click();
  await expect(page).toHaveURL(/\/w\/[a-z0-9-]+$/);

  await expect(page.getByTestId("file-tree")).toContainText("server.ts");
  await writeFile(page, "probe.js", PROBE);
  const serverSrc = await page.evaluate(() => globalThis.sprockt?.workspace?.files.read("server.ts"));
  expect(serverSrc).toContain("</head>");
  expect(serverSrc).toContain("const url = new URL(request.url);");
  const withScript = serverSrc!.replace("</head>", '<script src="/probe.js"></script></head>');
  const patched = withScript.replace(
    "const url = new URL(request.url);",
    'const url = new URL(request.url);\n    if (url.pathname === "/probe.js") return new Response(Bun.file("probe.js"), { headers: { "content-type": "text/javascript" } });',
  );
  expect(withScript).not.toBe(serverSrc);
  expect(patched).not.toBe(withScript);
  await writeFile(page, "server.ts", patched);

  await expect(page.getByTestId("wb-preview-port-select")).toHaveValue("5173", patient);
  await expectPreviewText(page, "h1", "Bun.serve + bun:sqlite", patient);
  await expect
    .poll(() => inPreview(page, () => document.body.textContent ?? ""))
    .toContain("SQLite persists inside IndexedDB");
  await expect(page.getByTestId("preview-task")).toHaveAttribute("data-status", "running");
});

test("a starter retries first-open after the dev terminal fails before accepting the job", async ({
  page,
}) => {
  // The retry runs the starter's cold `bun install`, like the starter tests around it. Firefox keeps
  // a Playwright context's IndexedDB on disk, so on a disk with slow fsync that install takes minutes.
  test.setTimeout(900_000);
  const patient = { timeout: 600_000 };
  const shell = "**/guests/**/shell-engine.wasm";
  await page.route(shell, (route) => route.fulfill({ status: 503 }));
  await page.goto("/");
  await page.getByTestId("template-bun-sqlite").click();
  await expect(page).toHaveURL(/\/w\/[a-z0-9-]+$/);
  await expect(page.getByTestId("preview-task-output")).toContainText(/shell|wasm|503/i);
  await expect(page.getByTestId("preview-task")).toHaveAttribute("data-status", "stopped");

  await page.unroute(shell);
  await page.reload();
  await expect(page.getByTestId("wb-preview-port-select")).toHaveValue("5173", patient);
  await expect(page.getByTestId("preview-task")).toHaveAttribute("data-status", "running");
});

test("the Vite + React catalog starter starts automatically on its own preview origin", async ({ page }) => {
  test.setTimeout(900_000);
  const patient = { timeout: 600_000 };
  await page.goto("/");
  await page.getByTestId("template-vite-react").click();
  await expect(page).toHaveURL(/\/w\/[a-z0-9-]+$/);

  await expect(page.getByTestId("file-tree")).toContainText("index.html");
  const indexHtml = await page.evaluate(() => globalThis.sprockt?.workspace?.files.read("index.html"));
  expect(indexHtml).toContain("</head>");
  await writeFile(page, "public/probe.js", PROBE);
  await writeFile(
    page,
    "index.html",
    indexHtml!.replace("</head>", '<script src="/probe.js"></script></head>'),
  );

  await expect(page.getByTestId("wb-preview-port-select")).toHaveValue("5173", patient);
  await expectPreviewText(page, "h1", "Hello from bun.wasm", patient);
  await clickInPreview(page, "button");
  await expectPreviewText(page, "button", "count is 1");
});

test("the Vite + React starter starts automatically before opening Preview on a phone", async ({
  page,
  context,
  browserName,
}) => {
  test.setTimeout(900_000);
  const patient = { timeout: 600_000 };
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const started = performance.now();
  await page.getByTestId("template-vite-react").click();
  await expect(page).toHaveURL(/\/w\/[a-z0-9-]+$/);
  const workspaceUrl = page.url();

  await expect(page.getByTestId("wb-preview-iframe")).toBeHidden();
  await expect
    .poll(() => page.evaluate(() => globalThis.sprockt?.workspace?.files.read("index.html")))
    .toContain("</head>");
  const indexHtml = await page.evaluate(() => globalThis.sprockt?.workspace?.files.read("index.html"));
  expect(indexHtml).toContain("</head>");
  await writeFile(page, "public/probe.js", PROBE);
  await writeFile(
    page,
    "index.html",
    indexHtml!.replace("</head>", '<script src="/probe.js"></script></head>'),
  );
  await expect(page.getByTestId("dev-server")).toHaveText(":5173", patient);
  await page.getByTestId("mobile-pane-preview").click();
  await expectPreviewText(page, "h1", "Hello from bun.wasm", patient);
  await test.info().attach("starter-cold-boot", {
    body: JSON.stringify({ clickToPreviewMs: Math.round(performance.now() - started) }),
    contentType: "application/json",
  });
  await expect(page.getByTestId("wb-preview-port-select")).toHaveValue("5173");
  await clickInPreview(page, "button");
  await expectPreviewText(page, "button", "count is 1");
  await expect(page.getByTestId("preview-task")).toHaveAttribute("data-status", "running");
  await page.getByTestId("wb-preview-reload").click();
  await expectPreviewText(page, "button", "count is 0");

  // Reopen the workspace and confirm first-open auto-start was consumed (Start dev server is shown).
  let reopened = page;
  if (browserName === "firefox") {
    reopened = await context.newPage();
    await reopened.setViewportSize({ width: 390, height: 844 });
    await page.close();
    await reopened.goto(workspaceUrl);
  } else {
    await reopened.reload();
  }
  await reopened.getByTestId("mobile-pane-preview").click();
  await expect(reopened.getByTestId("preview-start")).toBeVisible(patient);
});

test("a tab that takes the workspace over is not left following the old tab's dev server", async ({
  page,
  context,
}) => {
  test.skip(TAB_POLICY === "attach", "a second tab takes over only with the takeover policy");
  const id = await newWorkspace(page);
  await writeSite(page);
  await expect(page.getByTestId("save-state")).toHaveText("saved");
  await page.getByTestId("preview-task").click();
  await heading(page, "Hello from Bun.serve");

  const second = await context.newPage();
  await second.goto(`/w/${id}`);
  await second.getByTestId("take-over").click();
  await expect(page.getByTestId("workbench")).toHaveAttribute("data-stage", "moved");

  const task = second.getByTestId("preview-task");
  await expect(task).toHaveAttribute("data-status", "stopped");
  await expect(task).toBeEnabled();
  await expect(second.getByTestId("wb-preview-port-select")).toHaveCount(0);
  await task.click();
  await heading(second, "Hello from Bun.serve");
  await expect(task).toHaveAttribute("data-status", "running");
  await expect(task).toBeEnabled();
});

test("on a phone the toolbar keeps open in new tab, and fades only where it overflows", async ({ page }) => {
  await serve(page);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId("mobile-pane-preview").click();
  const scroller = page.locator(".wb-preview-toolbar-scroll");
  await expect(page.getByTestId("wb-preview-open-tab")).toBeInViewport({ ratio: 1 });
  await expect(scroller).toHaveAttribute("data-fade", "");

  await page.setViewportSize({ width: 280, height: 844 });
  await expect(scroller).toHaveAttribute("data-fade", "end");
  await expect(page.getByTestId("wb-preview-open-tab")).toBeInViewport({ ratio: 1 });
  await scroller.evaluate((element) => element.scrollTo({ left: element.scrollWidth }));
  await expect(scroller).toHaveAttribute("data-fade", "start");
});

test("a dev command that fails leaves its output on screen", async ({ page }) => {
  await newWorkspace(page);
  await writeFile(page, "package.json", JSON.stringify({ scripts: { dev: "bun not-there.ts" } }));
  await writeFile(page, "node_modules/.keep", "");
  await expect(page.getByTestId("save-state")).toHaveText("saved");
  const task = page.getByTestId("preview-task");
  await task.click();
  await expect(page.getByTestId("preview-task-output")).toContainText("not-there.ts");
  await expect(task).toHaveAttribute("data-status", "stopped");
  await expect(page.getByTestId("preview-task-output")).toContainText("not-there.ts");
  expect(await page.getByTestId("preview-task-output").textContent()).not.toContain("\u001B");
  await expect(page.getByTestId("dev-server")).toHaveCount(0);
  await expect(page.getByTestId("preview-start")).toBeVisible();

  await writeFile(page, "package.json", JSON.stringify({ scripts: { test: "bun test" } }));
  await expect(page.getByTestId("preview-start")).toHaveCount(0);
});

test("same-preview redirects land on the target path and update the address bar", async ({ page }) => {
  await newWorkspace(page);
  await writeFile(page, "probe.js", PROBE);
  const server = [
    'const script = "<script src=\\"/probe.js\\"></script>";',
    "Bun.serve({ port: 3000, fetch(req) {",
    "  const { pathname } = new URL(req.url);",
    '  if (pathname === "/probe.js") return new Response(Bun.file("probe.js"), { headers: { "content-type": "text/javascript" } });',
    '  if (pathname === "/go") return Response.redirect("/dest?from=go", 302);',
    '  if (pathname === "/dest") return new Response(`<!doctype html><head><title>Dest</title>${script}</head><body><h1>Reached Dest</h1></body>`, { headers: { "content-type": "text/html; charset=utf-8" } });',
    '  return new Response(`<!doctype html><head><title>Start</title>${script}</head><body><h1>Start</h1><a id="go" href="/go">Go</a></body>`, { headers: { "content-type": "text/html; charset=utf-8" } });',
    "} });",
  ].join("\n");
  await writeFile(page, "server.ts", server);
  await runInTerminal(page, "bun server.ts");
  await expect(page.getByTestId("wb-preview-port-select")).toHaveValue("3000", { timeout: 20_000 });
  await expectPreviewText(page, "h1", "Start");

  await clickInPreview(page, "#go");
  await expectPreviewText(page, "h1", "Reached Dest");
  await expect(urlBar(page)).toHaveValue("/dest?from=go");
});

test("transition retirement: an active legacy /__preview/ worker is unregistered on startup", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByTestId("new-workspace")).toBeVisible();

  const worker = await page.request.get("/preview-sw.js");
  expect(worker.status()).toBe(200);
  const source = await worker.text();
  expect(source).toContain("unregister");
  expect(source).not.toContain("preview-socket");
  expect(source).not.toContain("fetch");

  // 1. Register an active legacy worker at scope `/__preview/` (emitted only in `--mode e2e`)
  //    and confirm it actively intercepts `/__preview/legacy-check`.
  await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.register("/__preview/e2e-legacy-sw.js", {
      scope: "/__preview/",
    });
    if (reg.active?.state === "activated") return;
    const candidate = reg.installing ?? reg.waiting ?? reg.active;
    if (!candidate) return;
    await new Promise<void>((resolve, reject) => {
      if (candidate.state === "activated") return resolve();
      candidate.addEventListener("statechange", () => {
        if (candidate.state === "activated") resolve();
        else if (candidate.state === "redundant") reject(new Error("Legacy SW became redundant"));
      });
    });
  });
  await expect
    .poll(() =>
      page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope)),
    )
    .toEqual([expect.stringContaining("/__preview/")]);

  const readLegacyCheckIframe = () =>
    page.evaluate(async () => {
      const iframe = document.createElement("iframe");
      iframe.src = "/__preview/legacy-check";
      document.body.append(iframe);
      await new Promise<void>((resolve) => {
        iframe.addEventListener("load", () => resolve(), { once: true });
      });
      const text = iframe.contentDocument?.body?.textContent ?? "";
      iframe.remove();
      return text;
    });

  const legacyBody = await readLegacyCheckIframe();
  expect(legacyBody).toBe("stale-mounted-preview");

  // 2. Reload the app so startup invokes `retirePreviewsIfOff()`, unregistering the active
  //    `/__preview/` worker and stopping it from answering `/__preview/legacy-check`.
  await page.reload();
  await expect(page.getByTestId("new-workspace")).toBeVisible();
  await expect
    .poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length))
    .toBe(0);

  const afterBody = await readLegacyCheckIframe();
  expect(afterBody).not.toContain("stale-mounted-preview");
});
