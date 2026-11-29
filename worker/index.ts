import { parseRoute } from "../src/routing/routes.ts";
import { createGitHubProxy, GITHUB_PROXY_PREFIX, type GitHubProxyEnv } from "./github-proxy.ts";

/** The static assets binding (`assets.binding` in wrangler.jsonc). */
export interface AssetsBinding {
  fetch(request: Request): Promise<Response>;
}

export interface WorkerEnv extends GitHubProxyEnv {
  readonly ASSETS: AssetsBinding;
}

const github = createGitHubProxy();

export async function handleRequest(request: Request, env: WorkerEnv): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname.startsWith(`${GITHUB_PROXY_PREFIX}/`)) return github(request, env);
  const method = request.method;
  if ((method === "GET" || method === "HEAD") && parseRoute(url.pathname).kind !== "not-found") {
    return env.ASSETS.fetch(new Request(new URL("/", url), request));
  }
  return env.ASSETS.fetch(request);
}

export default { fetch: handleRequest };
