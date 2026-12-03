// Builds the preview scripts that cannot be ordinary chunks and routes local preview-subdomain
// requests (`<id>-<port>-pv.localhost:<port>`) to the same Worker handler used in production.
import { readFile } from "node:fs/promises";
import { join, normalize, resolve, sep } from "node:path";
import type { IncomingHttpHeaders } from "node:http";
import { build, type Connect, type Plugin } from "vite";
import { handlePreviewHostRequest, type PreviewHostsEnv } from "../../worker/preview.ts";
import { framePageHtml } from "./frame-page-html";
import { previewDomain } from "./kind";
import { FRAME_PAGE_PATH, FRAME_PAGE_SCRIPT_PATH } from "./paths";

/** The one script of the page that shows an isolated preview in a tab of its own. */
const FRAME_PAGE_ENTRY = "src/preview/frame-page.ts";

/** Where the pinned bun-wasm package keeps the preview hosts' files (wrangler.preview.jsonc). */
const PREVIEW_HOST_FILES = "node_modules/bun-wasm/dist/package/preview-origin";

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
  // The script is one file: a second chunk would be dropped here.
  if (files.length !== 1) throw new Error(`Building ${entry} produced ${files.length} files, not one`);
  return files[0].code;
}

export function previewScripts(): Plugin {
  let root = process.cwd();
  let domain: string | undefined;
  let devScript: Promise<string> | undefined;
  return {
    name: "sprockt:preview-scripts",
    configResolved(config) {
      root = config.root;
      const settings = {
        DEV: config.env.DEV === true,
        VITE_SPROCKT_PREVIEW_DOMAIN: config.env.VITE_SPROCKT_PREVIEW_DOMAIN,
      };
      // A malformed domain fails the build here, not in a visitor's browser.
      domain = previewDomain(settings);
    },
    async generateBundle() {
      // Only a build with isolated previews has the page; the hosts serve it at `/preview-frame`.
      if (domain === undefined) return;
      const script = await bundle(root, FRAME_PAGE_ENTRY, true);
      this.emitFile({ type: "asset", fileName: FRAME_PAGE_SCRIPT_PATH.slice(1), source: script });
      this.emitFile({
        type: "asset",
        fileName: `${FRAME_PAGE_PATH.slice(1)}.html`,
        source: framePageHtml(domain),
      });
    },
    configureServer(server) {
      server.watcher.on("change", () => {
        devScript = undefined;
      });
      const devDomain = domain ?? "localhost";
      server.middlewares.use((request, response, next) => {
        const path = request.url?.split("?")[0] ?? "";
        if (path === FRAME_PAGE_PATH) {
          response.setHeader("content-type", "text/html; charset=utf-8");
          response.setHeader("cache-control", "no-store");
          return void response.end(framePageHtml(devDomain));
        }
        if (path !== FRAME_PAGE_SCRIPT_PATH) return next();
        devScript ??= bundle(root, FRAME_PAGE_ENTRY, false);
        const send = (code: string): void => {
          response.setHeader("content-type", "text/javascript; charset=utf-8");
          response.setHeader("cache-control", "no-store");
          response.end(code);
        };
        // Connect reports errors through its `next` callback; there is no promise to return.
        // oxlint-disable-next-line promise/no-callback-in-promise
        devScript.then(send).catch(next);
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
