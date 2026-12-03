import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { previewOriginId } from "bun-wasm/preview-origins";
import { createServer, preview } from "vite";
import { parseLocalPreviewAuthority, previewScripts } from "./vite-plugin";

type Emit = (file: { fileName: string; source: string }) => void;

/** Runs the plugin's build hooks the way `vite build` does and returns what it published. */
async function publishedFiles(env: Record<string, unknown>): Promise<Map<string, string>> {
  const plugin = previewScripts();
  const configResolved = plugin.configResolved as unknown as (config: unknown) => void;
  const generateBundle = plugin.generateBundle as unknown as (this: { emitFile: Emit }) => Promise<void>;
  configResolved({ root: process.cwd(), env });
  const files = new Map<string, string>();
  await generateBundle.call({ emitFile: (file) => void files.set(file.fileName, file.source) });
  return files;
}

test("a build without a preview domain publishes no preview files", async () => {
  expect([...(await publishedFiles({ DEV: false })).keys()]).toEqual([]);
});

test("an isolated build publishes only the frame page and its script", async () => {
  const files = await publishedFiles({ DEV: false, VITE_SPROCKT_PREVIEW_DOMAIN: "sprockt.dev" });
  expect([...files.keys()].toSorted()).toEqual(["preview-frame.html", "preview-frame.js"]);
  expect(files.get("preview-frame.html")).toContain('data-preview-domain="sprockt.dev"');
  expect(files.get("preview-frame.js")?.length).toBeGreaterThan(0);
});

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

async function checkIdeBlocksPreviewCors(address: { port: number } | string | null | undefined) {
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
  return { port, previewHost, previewOrigin, ideResponse };
}

test("real Vite dev server excludes *.localhost from IDE CORS and isolates preview hosts", async () => {
  const server = await createServer({
    root: process.cwd(),
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  try {
    await server.listen();
    const { port, previewHost, ideResponse } = await checkIdeBlocksPreviewCors(server.httpServer?.address());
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

    // Dev server serves the /preview-frame wrapper page.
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
    root: process.cwd(),
    logLevel: "silent",
    build: { outDir },
    preview: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  try {
    const { port, previewHost, previewOrigin } = await checkIdeBlocksPreviewCors(server.httpServer.address());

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
