// Tagged GitHub Release assets need the same-origin proxy because their CDN redirect lacks CORS.
import type { BunPackageUrlRewriter } from "bun-wasm";
import {
  encodeRefPath,
  isOwnerName,
  isRefName,
  isReleaseAssetName,
  isRepoName,
} from "../importer/github/names";

export const DEFAULT_GITHUB_PROXY_PREFIX = "/api/github";

export interface GitHubReleaseTarball {
  readonly owner: string;
  readonly repo: string;
  readonly tag: string;
  readonly asset: string;
}

function decodeSegments(pathname: string): string[] | undefined {
  try {
    return pathname
      .split("/")
      .filter((segment) => segment !== "")
      .map((segment) => decodeURIComponent(segment));
  } catch {
    return undefined;
  }
}

/**
 * Parses a public tagged GitHub Release `.tgz` URL (`https://github.com/<owner>/<repo>/releases/download/<tag>/<asset>.tgz`),
 * returning `undefined` for any other host, mutable `/releases/latest/download/` URL, query
 * string, credentials, or invalid path component.
 */
export function parseGitHubReleaseTarballUrl(input: string): GitHubReleaseTarball | undefined {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return undefined;
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "github.com" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== ""
  ) {
    return undefined;
  }
  const segments = decodeSegments(url.pathname);
  if (!segments || segments.length < 6) return undefined;
  const [owner = "", repo = "", releases, download, ...rest] = segments;
  if (releases !== "releases" || download !== "download" || rest.length < 2) return undefined;
  const asset = rest.at(-1) ?? "";
  const tag = rest.slice(0, -1).join("/");
  if (!isOwnerName(owner) || !isRepoName(repo) || !isRefName(tag) || !isReleaseAssetName(asset)) {
    return undefined;
  }
  return { owner, repo, tag, asset };
}

export const rewriteGitHubReleaseTarballUrl: BunPackageUrlRewriter = ({ kind, url }) => {
  if (kind !== "tarball") return undefined;
  const release = parseGitHubReleaseTarballUrl(url);
  if (!release) return undefined;
  const owner = encodeURIComponent(release.owner);
  const repo = encodeURIComponent(release.repo);
  const asset = encodeURIComponent(release.asset);
  return {
    url: `${DEFAULT_GITHUB_PROXY_PREFIX}/release/${owner}/${repo}/${encodeRefPath(release.tag)}/${asset}`,
    credentials: "omit",
  };
};
