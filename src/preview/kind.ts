/** The build settings that decide which preview transport a build has. */
export interface PreviewBuild {
  /** True under `vite dev`. */
  readonly DEV: boolean;
  /** The domain every preview host ends with, for example `sprockt.dev` or `localhost`. */
  readonly VITE_SPROCKT_PREVIEW_DOMAIN?: string | undefined;
}

export type PreviewKind = "isolated" | "none";

/** A host name with an optional port, and nothing else: no scheme, path or wildcard. */
const DOMAIN = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/;

/** The preview domain a build names, or undefined when it names none. A malformed one throws. */
export function previewDomain(build: PreviewBuild): string | undefined {
  const configured = build.VITE_SPROCKT_PREVIEW_DOMAIN?.trim().toLowerCase();
  const domain = configured || (build.DEV ? "localhost" : undefined);
  if (!domain) return undefined;
  if (!DOMAIN.test(domain)) throw new Error(`VITE_SPROCKT_PREVIEW_DOMAIN is not a host name: ${domain}`);
  return domain;
}

/**
 * Resolves a port-agnostic `localhost` preview domain against the current host's port so dev,
 * `vite preview`, and E2E builds work on any ephemeral port while production domains stay fixed.
 */
export function resolveRuntimePreviewDomain(domain: string, hostPort?: string): string {
  if (domain === "localhost" && hostPort) return `localhost:${hostPort}`;
  return domain;
}

/**
 * - `isolated` previews give every server an origin of its own under the preview domain.
 *   Dev defaults to `localhost`; production builds require `VITE_SPROCKT_PREVIEW_DOMAIN`.
 * - Any production build without `VITE_SPROCKT_PREVIEW_DOMAIN` has no preview transport.
 */
export function previewKind(build: PreviewBuild): PreviewKind {
  return previewDomain(build) === undefined ? "none" : "isolated";
}

function running(): PreviewBuild {
  return {
    DEV: import.meta.env.DEV,
    VITE_SPROCKT_PREVIEW_DOMAIN: import.meta.env.VITE_SPROCKT_PREVIEW_DOMAIN,
  };
}

/** What the running build has. Only for code Vite bundles; the build plugin reads its config. */
export function buildPreviewKind(): PreviewKind {
  return previewKind(running());
}

/** The running build's preview domain; only an `isolated` build has one. */
export function buildPreviewDomain(): string | undefined {
  return previewDomain(running());
}
