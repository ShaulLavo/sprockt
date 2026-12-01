import { expect, test } from "bun:test";
import { normalizePreviewPath } from "./paths";

test("normalizes relative paths, queries, fragments, and stops traversal at the server root", () => {
  expect(normalizePreviewPath("")).toBe("/");
  expect(normalizePreviewPath("   ")).toBe("/");
  expect(normalizePreviewPath("about")).toBe("/about");
  expect(normalizePreviewPath("/about?tab=1#top")).toBe("/about?tab=1#top");
  expect(normalizePreviewPath("//evil.example/path")).toBe("/evil.example/path");
  expect(normalizePreviewPath("\\\\evil.example\\path")).toBe("/evil.example/path");
  expect(normalizePreviewPath("../../../etc/passwd")).toBe("/etc/passwd");
  expect(normalizePreviewPath("/a/b/../../c")).toBe("/c");
});
