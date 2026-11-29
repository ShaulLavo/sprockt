import { describe, expect, test } from "bun:test";
import { handleRequest, type WorkerEnv } from "./index.ts";

function env(overrides: Partial<WorkerEnv> = {}): WorkerEnv & { assetCalls: string[] } {
  const assetCalls: string[] = [];
  return {
    assetCalls,
    ASSETS: {
      fetch: async (request) => {
        const { pathname } = new URL(request.url);
        assetCalls.push(pathname);
        if (pathname === "/") return new Response("app shell");
        if (pathname === "/preview-frame") return new Response("preview frame");
        return new Response("not found", { status: 404 });
      },
    },
    ...overrides,
  };
}

describe("worker entry", () => {
  test("serves the app shell at deep links and preserves static asset misses", async () => {
    const bindings = env();
    const paths = [
      "/",
      "/w/abc123456",
      "/github/acme/demo",
      "/s",
      "/preview-frame",
      "/guests/missing.wasm",
      "/assets/missing.js",
    ];
    const responses = await Promise.all(
      paths.map((path) =>
        handleRequest(
          new Request(`https://sprockt.dev${path}`, {
            headers: { "sec-fetch-mode": "navigate" },
          }),
          bindings,
        ),
      ),
    );
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200, 200, 404, 404]);
    expect(await Promise.all(responses.map((response) => response.text()))).toEqual([
      "app shell",
      "app shell",
      "app shell",
      "app shell",
      "preview frame",
      "not found",
      "not found",
    ]);
    expect(responses.every((response) => response.headers.get("set-cookie") === null)).toBe(true);
  });

  test("serves /api/github/* from the proxy", async () => {
    const bindings = env();
    const response = await handleRequest(new Request("https://sprockt.dev/api/github/repo/-bad/x"), bindings);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("invalid-source");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(bindings.assetCalls).toEqual([]);
  });

  test("the API limiter answers 429 with a retry time before any upstream call", async () => {
    const keys: string[] = [];
    const bindings = env({
      GITHUB_API_LIMITER: {
        limit: async ({ key }) => {
          keys.push(key);
          return { success: false };
        },
      },
    });
    const request = new Request("https://sprockt.dev/api/github/refs/acme/demo/main", {
      headers: { "cf-connecting-ip": "203.0.113.7" },
    });
    const response = await handleRequest(request, bindings);
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: "rate-limited", retryAfter: 60 });
    expect(response.headers.get("retry-after")).toBe("60");
    expect(keys).toEqual(["203.0.113.7"]);
  });
});
