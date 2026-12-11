import { describe, expect, test } from "bun:test";
import { parseGitHubReleaseTarballUrl, rewriteGitHubReleaseTarballUrl } from "./release-fetch";

describe("parseGitHubReleaseTarballUrl", () => {
  test("parses valid public tagged GitHub Release .tgz URLs, including slash tags", () => {
    expect(
      parseGitHubReleaseTarballUrl(
        "https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.23/waffle-base-0.0.23.tgz",
      ),
    ).toEqual({
      owner: "waffle-computer",
      repo: "kernel",
      tag: "programs-v0.0.23",
      asset: "waffle-base-0.0.23.tgz",
    });

    expect(
      parseGitHubReleaseTarballUrl(
        "https://github.com/acme/mono/releases/download/packages/v1.0.0+build/pkg-1.0.0+build.tgz",
      ),
    ).toEqual({
      owner: "acme",
      repo: "mono",
      tag: "packages/v1.0.0+build",
      asset: "pkg-1.0.0+build.tgz",
    });
  });

  test.each([
    "https://registry.npmjs.org/react/-/react-19.3.1.tgz",
    "https://github.com/waffle-computer/kernel/releases/latest/download/waffle-base.tgz",
    "http://github.com/acme/demo/releases/download/v1/pkg.tgz",
    "https://github.com:8443/acme/demo/releases/download/v1/pkg.tgz",
    "https://user:pass@github.com/acme/demo/releases/download/v1/pkg.tgz",
    "https://github.com/acme/demo/releases/download/v1/pkg.tgz?token=1",
    "https://github.com/acme/demo/releases/download/v1/pkg.zip",
    "https://github.com/acme/demo/releases/download/v1/.hidden.tgz",
    "https://github.com/acme/demo/releases/download/v1/..%2Fpkg.tgz",
    "https://github.com/acme/demo/archive/refs/tags/v1.tgz",
    "https://github.com/-bad/demo/releases/download/v1/pkg.tgz",
    "not-a-url",
  ])("rejects %s", (url) => {
    expect(parseGitHubReleaseTarballUrl(url)).toBeUndefined();
  });
});

const releaseUrl = "https://github.com/acme/demo/releases/download/packages/v1+build/demo-1.0.0.tgz";

test("rewrites a tagged package tarball to the same-origin proxy without credentials", () => {
  expect(rewriteGitHubReleaseTarballUrl({ kind: "tarball", url: releaseUrl })).toEqual({
    url: "/api/github/release/acme/demo/packages/v1%2Bbuild/demo-1.0.0.tgz",
    credentials: "omit",
  });
});

test("leaves metadata and mutable release URLs to Bun", () => {
  expect(rewriteGitHubReleaseTarballUrl({ kind: "metadata", url: releaseUrl })).toBeUndefined();
  expect(
    rewriteGitHubReleaseTarballUrl({
      kind: "tarball",
      url: "https://github.com/acme/demo/releases/latest/download/demo.tgz",
    }),
  ).toBeUndefined();
});
