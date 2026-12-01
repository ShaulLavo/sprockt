// Builds the preview scripts that cannot be ordinary chunks and routes local preview-subdomain
// requests (`<id>-<port>-pv.localhost:<port>`) to the same Worker handler used in production.
import { readFile } from "node:fs/promises";
import { join, normalize, resolve, sep } from "node:path";
import type { IncomingHttpHeaders } from "node:http";
import { build, type Connect, type Plugin } from "vite";
import { handlePreviewHostRequest, type PreviewHostsEnv } from "../../worker/preview.ts";
import { framePageHtml } from "./frame-page-html";
import { previewDomain, type PreviewKind } from "./kind";
import { FRAME_PAGE_PATH, FRAME_PAGE_SCRIPT_PATH, SERVICE_WORKER_PATH } from "./paths";

type Entries = Readonly<Record<string, string>>;

const ENTRIES_OFF: Entries = { [SERVICE_WORKER_PATH]: "src/preview/sw-off.ts" };

/** Isolated previews: the page that shows one in a tab of its own has one script. */
const ENTRIES_ISOLATED: Entries = { ...ENTRIES_OFF, [FRAME_PAGE_SCRIPT_PATH]: "src/preview/frame-page.ts" };

/** Where the pinned bun-wasm package keeps the preview hosts' files (wrangler.preview.jsonc). */
const PREVIEW_HOST_FILES = "node_modules/bun-wasm/dist/package/preview-origin";

/**
 * What a build publishes at the preview scripts' addresses. Isolated previews are served by their
 * own hosts; `/preview-sw.js` carries the inert retirement worker (`sw-off.ts`) for browsers that
 * still hold a legacy mounted worker.
 */
export function publishedEntries(kind: PreviewKind): Entries {
  return kind === "isolated" ? ENTRIES_ISOLATED : ENTRIES_OFF;
}

function previewAssetPath(root: string, pathname: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  const file = normalize(join(root, decoded));
  return file === root || file.startsWith(root + sep) ? file : undefined;
}

function toWebHeaders(raw: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
      continue;
    }
    headers.set(name, value);
  }
  return headers;
}

export function parseLocalPreviewAuthority(
  hostHeader: string | undefined,
  fallbackPort: number | undefined,
): { readonly host: string; readonly hostname: string; readonly port: string } | undefined {
  const raw = (hostHeader ?? "").trim().toLowerCase();
  if (!raw) return undefined;
  const parsed = URL.parse(`http://${raw}`);
  if (!parsed) return undefined;
  // HTTP default port 80 is omitted in canonical browser origins (`http://localhost`).
  const fallback = fallbackPort && fallbackPort !== 80 ? String(fallbackPort) : "";
  const port = parsed.port || fallback;
  const host = port ? `${parsed.hostname}:${port}` : parsed.hostname;
  return { host, hostname: parsed.hostname, port };
}

function localPreviewHostsEnv(root: string, port: string): PreviewHostsEnv {
  const assetsRoot = resolve(root, PREVIEW_HOST_FILES);
  const suffix = port ? `:${port}` : "";
  return {
    ASSETS: {
      async fetch(request) {
        const named = previewAssetPath(assetsRoot, new URL(request.url).pathname);
        if (!named) return new Response("Not found\n", { status: 404 });
        try {
          const bytes = await readFile(named);
          return new Response(bytes);
        } catch {
          return new Response("Not found\n", { status: 404 });
        }
      },
    },
    PREVIEW_DOMAIN: `localhost${suffix}`,
    IDE_ORIGINS: `http://localhost${suffix},http://127.0.0.1${suffix}`,
  };
}

async function writePreviewHostResponse(
  webRequest: Request,
  env: PreviewHostsEnv,
  response: Parameters<Connect.NextHandleFunction>[1],
): Promise<void> {
  const answer = await handlePreviewHostRequest(webRequest, env);
  response.statusCode = answer.status;
  for (const [name, value] of answer.headers) response.setHeader(name, value);
  response.end(Buffer.from(await answer.arrayBuffer()));
}

function createPreviewHostMiddleware(getRoot: () => string): Connect.NextHandleFunction {
  return (request, response, next) => {
    const parsed = parseLocalPreviewAuthority(request.headers.host, request.socket.localPort);
    if (!parsed || !parsed.hostname.endsWith(".localhost")) return next();
    const webRequest = new Request(`http://${parsed.host}${request.url ?? "/"}`, {
      method: request.method ?? "GET",
      headers: toWebHeaders(request.headers),
    });
    const env = localPreviewHostsEnv(getRoot(), parsed.port);
    // Connect reports errors through its `next` callback; there is no promise to return.
    // oxlint-disable-next-line promise/no-callback-in-promise
    void writePreviewHostResponse(webRequest, env, response).catch(next);
  };
}

/**
 * Serves isolated preview subdomains (`*.localhost:<port>`) through `worker/preview.ts` in both
 * `vite dev` and `vite preview`. Must be registered before `crossOriginIsolation()` and
 * `githubProxy()` so preview hosts never inherit IDE headers or reach IDE routes.
 */
export function isolatedPreviewHosts(): Plugin {
  let root = process.cwd();
  const middleware = createPreviewHostMiddleware(() => root);
  return {
    name: "sprockt:isolated-preview-hosts",
    configResolved(config) {
      root = config.root;
    },
    configureServer: (server) => void server.middlewares.use(middleware),
    configurePreviewServer: (server) => void server.middlewares.use(middleware),
  };
}

async function bundle(root: string, entry: string, minify: boolean): Promise<string> {
  const result = await build({
    configFile: false,
    root,
    logLevel: "warn",
    build: {
      write: false,
      target: "esnext",
      minify,
      lib: { entry: resolve(root, entry), formats: ["iife"], name: "sprocktPreview" },
    },
  });
  const [output] = Array.isArray(result) ? result : [result];
  const files = output && "output" in output ? output.output : [];
  // Each script is one file: a second chunk would be dropped here, and a split worker entry is
  // evaluated twice by WebKit (see `worker` in vite.config.ts).
  if (files.length !== 1) throw new Error(`Building ${entry} produced ${files.length} files, not one`);
  return files[0].code;
}

/** Test-only legacy worker fixture emitted strictly in `--mode e2e` to exercise stale-SW retirement. */
const E2E_LEGACY_SW_FILE = "__preview/e2e-legacy-sw.js";
const E2E_LEGACY_SW_SOURCE = [
  "self.addEventListener('install', () => self.skipWaiting());",
  "self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));",
  "self.addEventListener('fetch', (e) => {",
  "  if (new URL(e.request.url).pathname === '/__preview/legacy-check') {",
  "    e.respondWith(new Response('stale-mounted-preview', {",
  "      status: 200,",
  "      headers: {",
  "        'content-type': 'text/html; charset=utf-8',",
  "        'cross-origin-embedder-policy': 'require-corp',",
  "        'cross-origin-resource-policy': 'same-origin',",
  "      },",
  "    }));",
  "  }",
  "});",
  "",
].join("\n");

export function previewScripts(): Plugin {
  let root = process.cwd();
  let kind: PreviewKind = "none";
  let domain: string | undefined;
  let isE2eMode = false;
  const cache = new Map<string, Promise<string>>();
  return {
    name: "sprockt:preview-scripts",
    configResolved(config) {
      root = config.root;
      isE2eMode = config.mode === "e2e";
      const settings = {
        DEV: config.env.DEV === true,
        VITE_SPROCKT_PREVIEW_DOMAIN: config.env.VITE_SPROCKT_PREVIEW_DOMAIN,
      };
      // A malformed domain fails the build here, not in a visitor's browser.
      domain = previewDomain(settings);
      kind = domain === undefined ? "none" : "isolated";
    },
    async generateBundle() {
      const published = publishedEntries(kind);
      const paths = Object.keys(published);
      const sources = await Promise.all(paths.map((path) => bundle(root, published[path] ?? "", true)));
      for (const [index, path] of paths.entries()) {
        this.emitFile({ type: "asset", fileName: path.slice(1), source: sources[index] ?? "" });
      }
      // The page is a file of its own name, which the hosts serve at `/preview-frame`.
      if (kind === "isolated" && domain)
        this.emitFile({
          type: "asset",
          fileName: `${FRAME_PAGE_PATH.slice(1)}.html`,
          source: framePageHtml(domain),
        });
      if (isE2eMode) {
        this.emitFile({ type: "asset", fileName: E2E_LEGACY_SW_FILE, source: E2E_LEGACY_SW_SOURCE });
      }
    },
    configureServer(server) {
      server.watcher.on("change", () => cache.clear());
      const devDomain = domain ?? "localhost";
      server.middlewares.use((request, response, next) => {
        const path = request.url?.split("?")[0] ?? "";
        if (path === FRAME_PAGE_PATH) {
          response.setHeader("content-type", "text/html; charset=utf-8");
          response.setHeader("cache-control", "no-store");
          return void response.end(framePageHtml(devDomain));
        }
        const entry = ENTRIES_ISOLATED[path];
        if (!entry) return next();
        const built = cache.get(path) ?? bundle(root, entry, false);
        cache.set(path, built);
        const send = (code: string): void => {
          response.setHeader("content-type", "text/javascript; charset=utf-8");
          response.setHeader("cache-control", "no-store");
          response.end(code);
        };
        // Connect reports errors through its `next` callback; there is no promise to return.
        // oxlint-disable-next-line promise/no-callback-in-promise
        built.then(send).catch(next);
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use((request, _response, next) => {
        if (!request.url) return next();
        const queryIndex = request.url.indexOf("?");
        const pathname = queryIndex === -1 ? request.url : request.url.slice(0, queryIndex);
        if (pathname === FRAME_PAGE_PATH) {
          const query = queryIndex === -1 ? "" : request.url.slice(queryIndex);
          request.url = `${FRAME_PAGE_PATH}.html${query}`;
        }
        next();
      });
    },
  };
}
