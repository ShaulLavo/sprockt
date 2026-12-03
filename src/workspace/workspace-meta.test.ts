import { describe, expect, test } from "bun:test";
import { createTestFilesystem } from "@waffle-os/runtime/testing/filesystem";
import { mkdirp, publishFile } from "../lib/fs/rooted";
import {
  deriveGitHubWorkspaceName,
  normalizeWorkspaceName,
  parseMeta,
  readMetaFile,
  serializeMeta,
  WORKSPACE_META_PATH,
  type WorkspaceMeta,
} from "./metadata";
import {
  createWorkspaceMeta,
  deriveUploadFolderName,
  formatRelativeTime,
  isPlaceholderWorkspaceName,
  mergeDerivedWorkspaceName,
  packageJsonName,
  updateWorkspaceMetaName,
  zipFilename,
} from "./workspace-meta";

describe("workspace metadata", () => {
  test("disk readers agree on the saved name and validate startup intent field by field", async () => {
    const raw = JSON.stringify({
      name: "My  Project",
      createdAt: "2026-11-25T18:00:00.000Z",
      lastOpened: "invalid",
      state: "importing",
      source: { kind: "github", owner: "acme", repo: "demo", ref: "feature/x", commit: 42 },
      detected: { framework: "vite", packageManager: "bogus", devScript: "dev", port: 5173 },
      pendingImport: {
        install: { command: "bun", args: ["install", 123] },
        dev: { command: "bun", args: ["run", "dev"] },
        port: 65536,
      },
    });
    const expected = {
      name: "My  Project",
      template: "github",
      created: "2026-11-25T18:00:00.000Z",
      lastOpened: "2026-11-25T18:00:00.000Z",
      state: "importing",
      source: { kind: "github", owner: "acme", repo: "demo", ref: "feature/x", subdir: "" },
      detected: { framework: "vite", devScript: "dev", port: 5173 },
      pendingImport: { install: undefined, dev: { command: "bun", args: ["run", "dev"] }, port: undefined },
    } satisfies WorkspaceMeta;
    expect(parseMeta(raw)).toEqual(expected);
    const volume = await createTestFilesystem({ storage: "disk" });
    try {
      const root = await volume.root("/");
      await mkdirp(root, ".sprockt");
      await publishFile(root, WORKSPACE_META_PATH, raw, { durability: "visible" });
      expect(await readMetaFile(root)).toEqual(expected);
    } finally {
      await volume.dispose();
    }
  });

  test("keeps a valid startup plan and unfinished marker through a metadata name repair", () => {
    const raw = JSON.stringify({
      state: "importing",
      template: "hono",
      pendingImport: { dev: { command: "bun", args: ["run", "--cwd", "apps/web", "dev"] }, port: 3000 },
    });
    const renamed = updateWorkspaceMetaName(parseMeta(raw), "Workspace");
    expect(renamed).toMatchObject({
      name: "Workspace",
      state: "importing",
      template: "hono",
      pendingImport: { dev: { command: "bun", args: ["run", "--cwd", "apps/web", "dev"] }, port: 3000 },
    });
    expect(parseMeta(serializeMeta(renamed))).toEqual(renamed);
  });

  test("creates, serializes, and parses workspace.json cleanly", () => {
    const now = new Date("2026-11-25T18:00:00.000Z");
    const meta = createWorkspaceMeta({ name: "  my   app  ", template: "vite-react", now });
    expect(meta).toEqual({
      name: "my app",
      template: "vite-react",
      created: "2026-11-25T18:00:00.000Z",
      lastOpened: "2026-11-25T18:00:00.000Z",
    });
    expect(parseMeta(serializeMeta(meta))).toEqual(meta);
  });

  test("rejects unreadable JSON and recovers individual fields from partial records", () => {
    expect(parseMeta("{broken")).toBeUndefined();
    expect(parseMeta("[]")).toBeUndefined();
    expect(parseMeta(JSON.stringify({ name: "   ", created: "2026-11-25T00:00:00Z" }))).toEqual({
      created: "2026-11-25T00:00:00Z",
      lastOpened: "2026-11-25T00:00:00Z",
    });
    expect(parseMeta(JSON.stringify({ name: "app" }))).toEqual({ name: "app" });
  });

  test("normalizes names and truncates long input", () => {
    expect(normalizeWorkspaceName("   ")).toBeUndefined();
    expect(normalizeWorkspaceName("  hello\t\nworld  ")).toBe("hello world");
    expect(normalizeWorkspaceName("a".repeat(80))?.length).toBe(64);
  });

  test("formats relative timestamps across ranges", () => {
    const now = new Date("2026-11-25T18:00:00.000Z");
    expect(formatRelativeTime("2026-11-25T17:59:40.000Z", now)).toBe("Just now");
    expect(formatRelativeTime("2026-11-25T17:45:00.000Z", now)).toBe("15 m ago");
    expect(formatRelativeTime("2026-11-25T16:00:00.000Z", now)).toBe("2 h ago");
    expect(formatRelativeTime("2026-11-24T12:00:00.000Z", now)).toBe("Yesterday");
    expect(formatRelativeTime("2026-11-22T12:00:00.000Z", now)).toBe("3 d ago");
    expect(formatRelativeTime("2026-11-10T12:00:00.000Z", now)).toBe("Nov 10");
    expect(formatRelativeTime("not-a-date", now)).toBe("");
  });

  test("parses incomplete state, createdAt fallback, and preserves extra fields on rename", () => {
    const imported = parseMeta(
      JSON.stringify({
        name: "bash-web",
        createdAt: "2026-11-25T18:00:00.000Z",
        state: "importing",
        source: { kind: "github", owner: "ShaulLavo", repo: "bash-web", ref: "main" },
      }),
    );
    expect(imported).toEqual({
      name: "bash-web",
      template: "github",
      created: "2026-11-25T18:00:00.000Z",
      lastOpened: "2026-11-25T18:00:00.000Z",
      state: "importing",
      source: { kind: "github", owner: "ShaulLavo", repo: "bash-web", ref: "main", subdir: "" },
    });

    const renamed = updateWorkspaceMetaName(
      parseMeta(
        JSON.stringify({
          name: "old",
          template: "github",
          created: "2026-11-25T18:00:00.000Z",
          lastOpened: "2026-11-25T18:00:00.000Z",
          detected: { framework: "vite" },
        }),
      ),
      "new-name",
    );
    expect(renamed.name).toBe("new-name");
    expect(renamed.defaultName).toBeUndefined();
    expect(renamed).toMatchObject({
      name: "new-name",
      detected: { framework: "vite" },
    });
  });

  test("derives clean names for GitHub imports, package.json, folder uploads, and ZIP filenames", () => {
    expect(deriveGitHubWorkspaceName("bash-web")).toBe("bash-web");
    expect(deriveGitHubWorkspaceName("demo", "apps/web")).toBe("web");
    expect(deriveGitHubWorkspaceName("demo", "apps/web/")).toBe("web");
    expect(deriveGitHubWorkspaceName("demo", "/")).toBe("demo");

    expect(packageJsonName(JSON.stringify({ name: "my-project" }))).toBe("my-project");
    expect(packageJsonName(new TextEncoder().encode(JSON.stringify({ name: "@scope/pkg" })))).toBe(
      "@scope/pkg",
    );
    expect(packageJsonName(JSON.stringify({ name: "   " }))).toBeUndefined();
    expect(packageJsonName("{invalid")).toBeUndefined();

    expect(
      deriveUploadFolderName([
        { path: "my-app/package.json", hasData: true },
        { path: "my-app/src/index.ts", hasData: true },
      ]),
    ).toBe("my-app");
    expect(deriveUploadFolderName([{ path: "empty-dir", hasData: false }])).toBe("empty-dir");
    expect(deriveUploadFolderName([{ path: "single-file.ts", hasData: true }])).toBeUndefined();
    expect(
      deriveUploadFolderName([
        { path: "a/index.ts", hasData: true },
        { path: "b/index.ts", hasData: true },
      ]),
    ).toBeUndefined();

    expect(zipFilename("bash-web")).toBe("bash-web.zip");
    expect(zipFilename("@shaulavo/bash-web")).toBe("@shaulavo-bash-web.zip");
    expect(zipFilename("///")).toBe("workspace.zip");
  });

  test("falls back to GitHub source when workspace.json lacks a name and only flags explicit placeholders", () => {
    const parsed = parseMeta(
      JSON.stringify({
        created: "2026-11-25T18:00:00.000Z",
        source: { kind: "github", owner: "acme", repo: "mono", ref: "main", subdir: "apps/web" },
      }),
    );
    expect(parsed?.name).toBe("web");

    // Legacy workspace.json without `defaultName` is never treated as a replaceable placeholder.
    const legacyBlank = createWorkspaceMeta({ name: "workspace", template: "blank" });
    expect(isPlaceholderWorkspaceName(legacyBlank)).toBe(false);

    // Newly seeded blank workspaces mark `defaultName: true`; explicit rename clears it.
    const seededBlank = createWorkspaceMeta({ name: "workspace", template: "blank", defaultName: true });
    expect(isPlaceholderWorkspaceName(seededBlank)).toBe(true);
    const explicitRename = updateWorkspaceMetaName(seededBlank, "workspace");
    expect(isPlaceholderWorkspaceName(explicitRename)).toBe(false);
    expect(explicitRename.defaultName).toBeUndefined();

    const derived = mergeDerivedWorkspaceName(seededBlank, "cool-app", new Date(), undefined);
    expect(derived.name).toBe("cool-app");
    expect(isPlaceholderWorkspaceName(derived)).toBe(false);
    expect(derived.defaultName).toBeUndefined();

    // Merging onto an incomplete JSON object (missing `created`) fills required fields so it parses back.
    const repaired = mergeDerivedWorkspaceName(
      parseMeta(JSON.stringify({ source: { kind: "share", template: "blank" }, extra: 42 })),
      "recovered-app",
      new Date("2026-11-27T12:00:00.000Z"),
      undefined,
    );
    expect(parseMeta(serializeMeta(repaired))).toEqual(repaired);
    expect(repaired).toMatchObject({
      name: "recovered-app",
      template: "blank",
      created: "2026-11-27T12:00:00.000Z",
      lastOpened: "2026-11-27T12:00:00.000Z",
      extra: 42,
    });

    // Renaming partial metadata missing `created` preserves valid `template`, `lastOpened`, `state`, and `source`.
    const partialRenamed = updateWorkspaceMetaName(
      parseMeta(
        JSON.stringify({
          name: "old",
          template: "github",
          lastOpened: "2026-11-20T08:00:00.000Z",
          state: "importing",
          source: { kind: "github", owner: "acme", repo: "demo", ref: "main", subdir: "" },
        }),
      ),
      "renamed",
      new Date("2026-11-27T12:00:00.000Z"),
    );
    expect(partialRenamed).toEqual({
      name: "renamed",
      template: "github",
      created: "2026-11-27T12:00:00.000Z",
      lastOpened: "2026-11-20T08:00:00.000Z",
      state: "importing",
      source: { kind: "github", owner: "acme", repo: "demo", ref: "main", subdir: "" },
    });
    expect(parseMeta(serializeMeta(partialRenamed))).toEqual(partialRenamed);
  });
});
