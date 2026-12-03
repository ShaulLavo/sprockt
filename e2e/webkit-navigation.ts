// WebKit bug 325840 (https://bugs.webkit.org/show_bug.cgi?id=325840): every document here is
// cross-origin isolated (COOP same-origin + COEP require-corp), so a page's first navigation
// switches browsing context group and continues in a new process. When the response overtakes
// the old process's load-start message, WebKit cancels its own process-swapped navigation;
// Playwright misses the cancellation and `goto` waits on about:blank until the test times out
// (about 1 in 150 such navigations on Playwright 1.64.1 and 1.65.2).
//
// A pass-through route for the document URL, held only while `goto` runs, makes Playwright
// intercept the document request, which admits that message before the request reaches the
// server. Same workaround as Waffle's tests/browser-navigation.ts and bun-wasm's
// web/tests/navigate-test-page.ts. It covers `goto` on every page of a context it is applied to
// (the fixture's and the two a landing test makes), not navigations the app starts itself.
// Remove once Playwright ships
// https://github.com/WebKit/WebKit/pull/75569.
//
// No `times: 1`: in Playwright 1.64.1 an expiring route that falls back to another handler makes
// that handler's `route.continue()` reject. The exact-URL matcher and the removal bound it instead.
import type { BrowserContext, Page, Route } from "@playwright/test";

type Goto = Page["goto"];

const resume = (route: Route) => route.fallback();

function admitDocumentRequests(page: Page, baseURL: string): void {
  const goto: Goto = page.goto.bind(page);
  page.goto = async (target, options) => {
    const url = new URL(target, baseURL);
    if (!/^https?:$/.test(url.protocol)) return goto(target, options);
    url.hash = "";
    const matches = (candidate: URL) => candidate.href === url.href;
    await page.route(matches, resume);
    try {
      return await goto(target, options);
    } finally {
      await page.unroute(matches, resume).catch(() => {});
    }
  };
}

/** In WebKit, applies the bug 325840 workaround to `goto` on every page of `context`. */
export function admitWebKitDocumentRequests(context: BrowserContext, baseURL: string | undefined): void {
  if (!baseURL || context.browser()?.browserType().name() !== "webkit") return;
  for (const page of context.pages()) admitDocumentRequests(page, baseURL);
  context.on("page", (page) => admitDocumentRequests(page, baseURL));
}
