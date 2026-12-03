// WebKit sometimes never commits a page's first navigation into this app. Every document is
// cross-origin isolated (COOP same-origin + COEP require-corp), so leaving about:blank switches
// browsing context group: WebKit makes a provisional page in a new process for it. In about 1 of
// 150 such navigations it tears that page down within milliseconds and reissues the request from
// the old process, which receives the full response and never reports or commits it, so `goto`
// waits until the test times out. Measured on Playwright 1.64.1 and 1.65.2 (WebKit 2370, 2388)
// with a 50-byte COOP/COEP page; never without those headers, and never on a navigation between
// two isolated documents. Upstream: https://bugs.webkit.org/show_bug.cgi?id=327297.
//
// A page's own goto from about:blank is retried when it has not committed in time; nothing else
// is touched. Remove this once WebKit commits these navigations reliably.
import { errors, type BrowserContext, type Page, type Response } from "@playwright/test";

/** A hang cap, not a speed target: such a navigation commits in well under a second. */
const COMMIT_CAP_MS = 20_000;
const ATTEMPTS = 3;

type Goto = Page["goto"];
type GotoOptions = NonNullable<Parameters<Goto>[1]>;

function stalled(page: Page, error: unknown): boolean {
  return error instanceof errors.TimeoutError && page.url() === "about:blank";
}

async function firstNavigation(
  page: Page,
  goto: Goto,
  url: string,
  options: GotoOptions,
  onStall: (url: string, attempt: number) => void,
  attempt = 1,
): Promise<Response | null> {
  try {
    const response = await goto(url, { ...options, waitUntil: "commit", timeout: COMMIT_CAP_MS });
    const state = options.waitUntil ?? "load";
    if (state !== "commit") await page.waitForLoadState(state, { timeout: options.timeout });
    return response;
  } catch (error) {
    if (attempt === ATTEMPTS || !stalled(page, error)) throw error;
    onStall(url, attempt);
    return firstNavigation(page, goto, url, options, onStall, attempt + 1);
  }
}

function guard(page: Page, onStall: (url: string, attempt: number) => void): void {
  const goto: Goto = page.goto.bind(page);
  page.goto = (url, options = {}) => {
    if (page.url() !== "about:blank") return goto(url, options);
    return firstNavigation(page, goto, url, options, onStall);
  };
}

/** Retries the first navigation of every page in `context` that WebKit leaves uncommitted. */
export function retryStalledFirstNavigations(
  context: BrowserContext,
  onStall: (url: string, attempt: number) => void,
): void {
  for (const page of context.pages()) guard(page, onStall);
  context.on("page", (page) => guard(page, onStall));
}
