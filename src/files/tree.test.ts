import { expect, test } from "bun:test";
import { buildTree, isHeavyPath, toProjectPath } from "./tree";

test("a watch name below the project root is its project path, with or without a leading slash", () => {
  expect(toProjectPath("src/main.ts")).toBe("src/main.ts");
  expect(toProjectPath("/package.json")).toBe("package.json");
  expect(toProjectPath("")).toBe("");
  expect(toProjectPath(".")).toBe("");
});

test("names inside node_modules and .git are no project paths, but the folders themselves are", () => {
  expect(toProjectPath("node_modules/react/index.js")).toBeUndefined();
  expect(toProjectPath(".git/index")).toBeUndefined();
  expect(toProjectPath("apps/web/node_modules/a")).toBeUndefined();
  expect(toProjectPath("node_modules")).toBe("node_modules");
});

test("files become a tree with directories first, each level sorted by name", () => {
  const tree = buildTree(["src/main.ts", "package.json", "src/lib/util.ts", "README.md", "src/app.ts"]);
  expect(tree.map((node) => `${node.kind}:${node.name}`)).toEqual([
    "directory:src",
    "file:package.json",
    "file:README.md",
  ]);
  const src = tree[0];
  expect(src?.children.map((node) => node.path)).toEqual(["src/lib", "src/app.ts", "src/main.ts"]);
  expect(src?.children[0]?.children.map((node) => node.path)).toEqual(["src/lib/util.ts"]);
});

test("a directory listed through several files appears once", () => {
  const tree = buildTree(["a/one", "a/two"]);
  expect(tree).toHaveLength(1);
  expect(tree[0]?.children).toHaveLength(2);
});

test("no files gives an empty tree", () => {
  expect(buildTree([])).toEqual([]);
});

test("node_modules and .git are heavy at any depth, similar names are not", () => {
  expect(isHeavyPath("node_modules/react/index.js")).toBe(true);
  expect(isHeavyPath("packages/app/node_modules/x")).toBe(true);
  expect(isHeavyPath(".git/HEAD")).toBe(true);
  expect(isHeavyPath("src/node_modules.ts")).toBe(false);
  expect(isHeavyPath(".github/workflows/ci.yml")).toBe(false);
});
