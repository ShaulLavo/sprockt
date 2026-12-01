import { createSubscribable, type Subscribable } from "@shaulavo/workbench/core";
import { parseRoute, routePath, type Route } from "./routes";

const route = createSubscribable<Route>(parseRoute(location.pathname));

addEventListener("popstate", () => route.set(parseRoute(location.pathname)));

export const currentRoute: Subscribable<Route> = route;

/** Client-side navigation: the page is not reloaded, so a running workspace survives only if kept. */
export function navigate(to: Route): void {
  history.pushState(null, "", routePath(to));
  route.set(to);
}
