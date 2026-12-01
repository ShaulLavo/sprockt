import { expect, test } from "bun:test";
import { previewDomain, previewKind, resolveRuntimePreviewDomain } from "./kind";

test("a production build without a preview domain has no previews", () => {
  expect(previewKind({ DEV: false })).toBe("none");
  expect(previewKind({ DEV: false, VITE_SPROCKT_PREVIEW_DOMAIN: "" })).toBe("none");
  expect(previewKind({ DEV: false, VITE_SPROCKT_PREVIEW_DOMAIN: "  " })).toBe("none");
});

test("the dev server defaults to isolated localhost previews", () => {
  expect(previewKind({ DEV: true })).toBe("isolated");
  expect(previewDomain({ DEV: true })).toBe("localhost");
  expect(previewDomain({ DEV: true, VITE_SPROCKT_PREVIEW_DOMAIN: "sprockt.dev" })).toBe("sprockt.dev");
});

test("a build that names a preview domain has isolated previews", () => {
  expect(previewKind({ DEV: false, VITE_SPROCKT_PREVIEW_DOMAIN: "sprockt.dev" })).toBe("isolated");
  expect(previewKind({ DEV: false, VITE_SPROCKT_PREVIEW_DOMAIN: "localhost" })).toBe("isolated");
  expect(previewKind({ DEV: false, VITE_SPROCKT_PREVIEW_DOMAIN: "localhost:4174" })).toBe("isolated");
});

test("the preview domain is a host name, in one spelling", () => {
  expect(previewDomain({ DEV: false, VITE_SPROCKT_PREVIEW_DOMAIN: " Sprockt.DEV " })).toBe("sprockt.dev");
  expect(previewDomain({ DEV: false })).toBeUndefined();
});

test("port-agnostic localhost resolves against the runtime host port while fixed domains stay unchanged", () => {
  expect(resolveRuntimePreviewDomain("localhost", "4173")).toBe("localhost:4173");
  expect(resolveRuntimePreviewDomain("localhost", "")).toBe("localhost");
  expect(resolveRuntimePreviewDomain("localhost:4174", "4173")).toBe("localhost:4174");
  expect(resolveRuntimePreviewDomain("sprockt.dev", "4173")).toBe("sprockt.dev");
});

test("a preview domain that is not a host name fails the build instead of shipping", () => {
  for (const domain of [
    "https://sprockt.dev",
    "sprockt.dev/",
    "*.sprockt.dev",
    "sprockt dev",
    ".sprockt.dev",
  ]) {
    expect(() => previewKind({ DEV: false, VITE_SPROCKT_PREVIEW_DOMAIN: domain })).toThrow("not a host name");
  }
});
