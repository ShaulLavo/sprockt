import { createIsolatedPreviewTransport } from "./isolated";
import { buildPreviewDomain } from "./kind";
import { createInactivePreviewTransport, type PreviewTransport } from "./transport";

/**
 * The preview transport of a workspace, as this build allows (see `previewDomain`).
 *
 * The preview identity is the Waffle-issued workspace id. The catalog issues a fresh id on
 * every create and guest programs cannot change it, so a workspace created again after a
 * delete always gets new preview origins, never the ones its predecessor's pages left their
 * cookies and storage on.
 */
export function createPreviewTransport(workspace: string): PreviewTransport {
  const domain = buildPreviewDomain();
  if (!domain) return createInactivePreviewTransport();
  return createIsolatedPreviewTransport({ domain, identity: workspace });
}
