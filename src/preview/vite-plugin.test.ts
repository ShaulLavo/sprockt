import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { previewOriginId } from "bun-wasm/preview-origins";
import { createServer, preview } from "vite";
import { isolatedPreviewHosts, parseLocalPreviewAuthority, previewScripts } from "./vite-plugin";

test("parseLocalPreviewAuthority omits canonical HTTP port 80 and preserves explicit ports", () => {
  expect(parseLocalPreviewAuthority("sub.localhost", 80)).toEqual({
    host: "sub.localhost",
    hostname: "sub.localhost",
    port: "",
  });
  expect(parseLocalPreviewAuthority("sub.localhost:80", 80)).toEqual({
    host: "sub.localhost",
    hostname: "sub.localhost",
    port: "",
  });
  expect(parseLocalPreviewAuthority("sub.localhost:4199", 4199)).toEqual({
    host: "sub.localhost:4199",
    hostname: "sub.localhost",
    port: "4199",
  });
  expect(parseLocalPreviewAuthority("sub.localhost", 4199)).toEqual({
    host: "sub.localhost:4199",
    hostname: "sub.localhost",
    port: "4199",
  });
});

test("real Vite dev server excludes *.localhost from IDE CORS and isolates preview hosts", async () => {
  const server = await createServer({
    root: process.cwd(),
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  try {
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    const port = address.port;
    const id = await previewOriginId(`http://localhost:${port}`, "test-identity");
    const previewHost = `${id}-3000-pv.localhost:${port}`;
    const previewOrigin = `http://${previewHost}`;

    // IDE responses must NOT grant CORS access to *.localhost preview origins.
    const ideResponse = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { host: `localhost:${port}`, origin: previewOrigin },
    });
    expect(ideResponse.status).toBe(200);
    expect(ideResponse.headers.get("access-control-allow-origin")).toBeNull();
    expect(ideResponse.headers.get("cross-origin-opener-policy")).toBe("same-origin");

    // Unknown *.localhost subdomain gets 404 from preview worker and never reaches IDE routes or COOP/COEP.
    const unknownSub = await fetch(`http://127.0.0.1:${port}/api/github/repo/a/b`, {
      headers: { host: `not-a-preview.localhost:${port}` },
    });
    expect(unknownSub.status).toBe(404);
    expect(unknownSub.headers.get("cross-origin-opener-policy")).toBeNull();

    // Real preview host refuses direct top-level navigation and serves the relay framed to this port.
    const direct = await fetch(`http://127.0.0.1:${port}/about`, {
      headers: {
        host: previewHost,
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
    });
    expect(direct.status).toBe(403);
    expect(await direct.text()).toContain("only works inside its IDE tab");

    const relay = await fetch(`http://127.0.0.1:${port}/__bunwasm-preview/relay.html`, {
      headers: {
        host: previewHost,
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "iframe",
      },
    });
    expect(relay.status).toBe(200);
    expect(relay.headers.get("content-security-policy")).toContain(`http://localhost:${port}`);

    // Dev server serves /preview-frame wrapper and /preview-sw.js inert retirement worker.
    const framePage = await fetch(`http://127.0.0.1:${port}/preview-frame`, {
      headers: { host: `localhost:${port}` },
    });
    expect(framePage.status).toBe(200);
    expect(framePage.headers.get("content-type")).toContain("text/html");
    expect(await framePage.text()).toContain("/preview-frame.js");
  } finally {
    await server.close();
  }
});

test("real Vite preview server excludes *.localhost from IDE CORS, routes preview hosts, and rewrites /preview-frame", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sprockt-vite-preview-"));
  const outDir = join(dir, "dist");
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "index.html"), "<!doctype html><title>IDE</title>");
  await writeFile(join(outDir, "preview-frame.html"), "<!doctype html><title>Frame</title>");

  const server = await preview({
    configFile: false,
    root: process.cwd(),
    logLevel: "silent",
    build: { outDir },
    plugins: [isolatedPreviewHosts(), previewScripts()],
    preview: { host: "127.0.0.1", port: 0, strictPort: false, cors: false },
  });
  try {
    const address = server.httpServer.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    const port = address.port;
    const id = await previewOriginId(`http://localhost:${port}`, "test-identity");
    const previewHost = `${id}-3000-pv.localhost:${port}`;
    const previewOrigin = `http://${previewHost}`;

    // IDE responses must NOT grant CORS access to *.localhost preview origins in vite preview.
    const ideResponse = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { host: `localhost:${port}`, origin: previewOrigin },
    });
    expect(ideResponse.status).toBe(200);
    expect(ideResponse.headers.get("access-control-allow-origin")).toBeNull();

    // /preview-frame rewrites to /preview-frame.html preserving query string.
    const frameResponse = await fetch(
      `http://127.0.0.1:${port}/preview-frame?url=${encodeURIComponent(previewOrigin)}`,
      { headers: { host: `localhost:${port}` } },
    );
    expect(frameResponse.status).toBe(200);
    expect(await frameResponse.text()).toContain("<title>Frame</title>");

    // Preview host serves relay page with frame-ancestors bound to this preview port.
    const relay = await fetch(`http://127.0.0.1:${port}/__bunwasm-preview/relay.html`, {
      headers: {
        host: previewHost,
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "iframe",
      },
    });
    expect(relay.status).toBe(200);
    expect(relay.headers.get("content-security-policy")).toContain(`http://localhost:${port}`);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
