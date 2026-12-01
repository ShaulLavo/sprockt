import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { previewOriginId } from "bun-wasm/preview-origins";
import { isolatedPreviewHosts, previewScripts } from "./vite-plugin";

type NextFn = (error?: unknown) => void;
type Middleware = (request: IncomingMessage, response: ServerResponse, next: NextFn) => void;

function captureMiddleware(register: (use: (middleware: Middleware) => void) => void): Middleware {
  let captured: Middleware | undefined;
  register((middleware) => {
    captured = middleware;
  });
  if (!captured) throw new Error("Expected plugin to register middleware");
  return captured;
}

async function runMiddleware(
  middleware: Middleware,
  options: {
    readonly host: string;
    readonly url: string;
    readonly localPort?: number;
    readonly headers?: Record<string, string>;
  },
): Promise<{
  readonly nextCalled: boolean;
  readonly urlAfter: string;
  readonly statusCode: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}> {
  const headers: Record<string, string> = {};
  let nextCalled = false;
  let body = "";
  const request = {
    method: "GET",
    url: options.url,
    headers: { host: options.host, ...options.headers },
    socket: { localPort: options.localPort ?? 4173 },
  } as unknown as IncomingMessage;

  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const response = {
    statusCode: 200,
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = String(value);
    },
    end(chunk?: string | Uint8Array) {
      if (typeof chunk === "string") body += chunk;
      else if (chunk) body += Buffer.from(chunk).toString("utf8");
      resolveDone();
    },
  } as unknown as ServerResponse;

  middleware(request, response, (error) => {
    if (error) throw error instanceof Error ? error : new Error(String(error));
    nextCalled = true;
    resolveDone();
  });

  await done;
  return {
    nextCalled,
    urlAfter: request.url ?? "",
    statusCode: response.statusCode,
    headers,
    body,
  };
}

test("isolatedPreviewHosts routes preview subdomains to worker/preview and never calls next", async () => {
  const plugin = isolatedPreviewHosts();
  const root = process.cwd();
  const configResolved = plugin.configResolved as ((config: { root: string }) => void) | undefined;
  configResolved?.({ root });

  const configurePreviewServer = plugin.configurePreviewServer as
    | ((server: { middlewares: { use: (fn: Middleware) => void } }) => void)
    | undefined;
  const middleware = captureMiddleware((use) => configurePreviewServer?.({ middlewares: { use } }));

  // IDE host passes straight through to Vite/static/API handlers.
  const ide = await runMiddleware(middleware, { host: "localhost:4199", url: "/api/github/repo/a/b" });
  expect(ide.nextCalled).toBe(true);

  // Unknown *.localhost subdomain gets 404 from preview worker, never falls through to IDE routes.
  const unknownSub = await runMiddleware(middleware, {
    host: "not-a-preview.localhost:4199",
    url: "/api/github/repo/a/b",
  });
  expect(unknownSub.nextCalled).toBe(false);
  expect(unknownSub.statusCode).toBe(404);

  // Real preview host serves the bun-wasm preview origin refusal on top-level navigation and
  // scopes frame-ancestors on the relay page to the incoming request port.
  const id = await previewOriginId("http://localhost:4199", "test-identity");
  const previewHost = `${id}-3000-pv.localhost:4199`;
  const direct = await runMiddleware(middleware, {
    host: previewHost,
    url: "/about",
    localPort: 4199,
    headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
  });
  expect(direct.nextCalled).toBe(false);
  expect(direct.statusCode).toBe(403);
  expect(direct.body).toContain("only works inside its IDE tab");

  const relay = await runMiddleware(middleware, {
    host: previewHost,
    url: "/__bunwasm-preview/relay.html",
    localPort: 4199,
    headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" },
  });
  expect(relay.nextCalled).toBe(false);
  expect(relay.statusCode).toBe(200);
  expect(relay.headers["content-security-policy"]).toContain("http://localhost:4199");
});

test("previewScripts rewrites /preview-frame to /preview-frame.html in vite preview preserving query", async () => {
  const plugin = previewScripts();
  const configurePreviewServer = plugin.configurePreviewServer as
    | ((server: { middlewares: { use: (fn: Middleware) => void } }) => void)
    | undefined;
  const middleware = captureMiddleware((use) => configurePreviewServer?.({ middlewares: { use } }));

  const rewritten = await runMiddleware(middleware, {
    host: "localhost:4173",
    url: "/preview-frame?url=http%3A%2F%2Fexample",
  });
  expect(rewritten.nextCalled).toBe(true);
  expect(rewritten.urlAfter).toBe("/preview-frame.html?url=http%3A%2F%2Fexample");

  const untouched = await runMiddleware(middleware, { host: "localhost:4173", url: "/w/abc123" });
  expect(untouched.nextCalled).toBe(true);
  expect(untouched.urlAfter).toBe("/w/abc123");
});
