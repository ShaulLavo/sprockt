import { expect, test } from "bun:test";
import { isInsideProject, isWorkspaceId, projectPath, ProjectPathError, projectRelative } from "./paths";

test("a Waffle-issued workspace id is a route id; anything that could leave a URL segment is not", () => {
  expect(isWorkspaceId(crypto.randomUUID())).toBe(true);
  expect(isWorkspaceId("")).toBe(false);
  expect(isWorkspaceId("../escape")).toBe(false);
  expect(isWorkspaceId("-leading-dash")).toBe(false);
  expect(isWorkspaceId("Upper")).toBe(false);
  expect(isWorkspaceId("a".repeat(64))).toBe(false);
});

test("a plain relative path maps into the project; anything else is refused", () => {
  expect(projectPath("src/main.ts")).toBe("/workspace/src/main.ts");
  expect(projectPath("a b/ü.txt")).toBe("/workspace/a b/ü.txt");
  for (const bad of ["", "/abs", "..", "a/../b", "a/./b", "a//b", "a/", "a\0"]) {
    expect(() => projectPath(bad)).toThrow(ProjectPathError);
  }
});

test("inside the project means the project root or below it", () => {
  expect(isInsideProject("/workspace")).toBe(true);
  expect(isInsideProject("/workspace/x")).toBe(true);
  expect(isInsideProject("/workspace-other")).toBe(false);
  expect(isInsideProject("/")).toBe(false);
  expect(isInsideProject("/home/guest")).toBe(false);
});

test("only paths inside the project have a project-relative form", () => {
  expect(projectRelative("/workspace/src/main.ts")).toBe("src/main.ts");
  expect(projectRelative("/workspace")).toBe("");
  expect(projectRelative("/workspace-other/file")).toBeUndefined();
  expect(projectRelative("/bin/bun")).toBeUndefined();
});
