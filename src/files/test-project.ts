// Unit-test fixture for code that works on the project's `RootedFilesystem`: Waffle's in-process
// test filesystem (`@waffle-os/runtime/testing/filesystem`, the production kernel over a
// `MessageChannel`) with `/workspace` bound as the IDE binds it. `host` is the whole namespace
// at `/`, for arranging a test and checking what storage holds afterwards.
import type { RootedFilesystem } from "@waffle-os/runtime";
import { createTestFilesystem, type TestFilesystem } from "@waffle-os/runtime/testing/filesystem";
import { mkdirp, publishFile, readOrUndefined, removeTree } from "../lib/fs/rooted";
import { walkFiles } from "./path-index";
import type { ProjectRoot } from "./project-files";

export interface TestProjectSetup {
  /** Symbolic links: absolute path of the link to its target, as written in the link. */
  readonly links?: Readonly<Record<string, string>>;
  /** Directories that exist besides `/workspace`. */
  readonly directories?: readonly string[];
  /** Files that exist, by absolute path. */
  readonly files?: Readonly<Record<string, string>>;
}

export interface TestProject {
  readonly filesystem: TestFilesystem;
  /** The namespace at `/`. */
  readonly host: RootedFilesystem;
  /** A fresh binding of `/workspace`, as the IDE binds it (absolute links refused). */
  bindProject(): ProjectRoot;
  text(absolute: string): Promise<string>;
  hasFile(absolute: string): Promise<boolean>;
  exists(absolute: string): Promise<boolean>;
  writeRaw(absolute: string, content: string): Promise<void>;
  removeRaw(absolute: string): Promise<void>;
  mkdirRaw(absolute: string): Promise<void>;
  addSymlink(absolute: string, target: string): Promise<void>;
  /** Every regular file, as sorted absolute paths. */
  allFiles(): Promise<readonly string[]>;
  dispose(): Promise<void>;
}

const decoder = new TextDecoder();

function relative(absolute: string): string {
  if (!absolute.startsWith("/")) throw new Error(`Not an absolute path: ${absolute}`);
  return absolute.slice(1);
}

function parentOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

/** Binds `path` on first use; `reacquire` drops the binding so the next use binds again. */
function bindRoot(filesystem: TestFilesystem, path = "/workspace"): ProjectRoot {
  let bound: Promise<RootedFilesystem> | undefined;
  return {
    current: () => (bound ??= filesystem.root(path, { absoluteSymlinks: "reject" })),
    reacquire() {
      void bound?.then((root) => root.close()).catch(() => {});
      bound = undefined;
    },
  };
}

/** An empty project on a disk volume (durable receipts and `reconcile` as in a browser). */
export async function createTestProject(setup: TestProjectSetup = {}): Promise<TestProject> {
  const filesystem = await createTestFilesystem({ storage: "disk" });
  const host = await filesystem.root("/");

  async function writeRaw(absolute: string, content: string): Promise<void> {
    const path = relative(absolute);
    const parent = parentOf(path);
    if (parent) await mkdirp(host, parent);
    await publishFile(host, path, content, { durability: "visible" });
  }

  async function addSymlink(absolute: string, target: string): Promise<void> {
    const path = relative(absolute);
    const parent = parentOf(path);
    if (parent) await mkdirp(host, parent);
    await host.symlink(target, path);
  }

  await mkdirp(host, "workspace");
  await Promise.all((setup.directories ?? []).map((directory) => mkdirp(host, relative(directory))));
  await Promise.all(Object.entries(setup.files ?? {}).map(([path, content]) => writeRaw(path, content)));
  await Promise.all(Object.entries(setup.links ?? {}).map(([path, target]) => addSymlink(path, target)));

  const roots: ProjectRoot[] = [];
  return {
    filesystem,
    host,
    bindProject() {
      const root = bindRoot(filesystem);
      roots.push(root);
      return root;
    },
    async text(absolute) {
      const stored = await readOrUndefined(host, relative(absolute));
      if (!stored) throw new Error(`No file at ${absolute}`);
      return decoder.decode(stored.bytes);
    },
    async hasFile(absolute) {
      return (await readOrUndefined(host, relative(absolute))) !== undefined;
    },
    async exists(absolute) {
      try {
        await host.stat(relative(absolute), { follow: false });
        return true;
      } catch {
        return false;
      }
    },
    writeRaw,
    removeRaw: (absolute) => removeTree(host, relative(absolute)),
    mkdirRaw: (absolute) => mkdirp(host, relative(absolute)),
    addSymlink,
    async allFiles() {
      const files = await walkFiles(host, "", { prune: false });
      return files.map((path) => `/${path}`);
    },
    async dispose() {
      for (const root of roots) root.reacquire();
      await filesystem.dispose();
    },
  };
}

/**
 * `root` with some operations replaced. A `RootedFilesystem` keeps its methods on its prototype,
 * so the rest are forwarded to it rather than copied.
 */
export function decorateRoot(root: RootedFilesystem, overrides: Partial<RootedFilesystem>): RootedFilesystem {
  return new Proxy(root, {
    get(target, key) {
      if (Object.hasOwn(overrides, key)) return overrides[key as keyof RootedFilesystem];
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** `project` with every root it hands out decorated. */
export function decorateProject(
  project: ProjectRoot,
  decorate: (root: RootedFilesystem) => RootedFilesystem,
): ProjectRoot {
  return {
    current: async () => decorate(await project.current()),
    reacquire: () => project.reacquire(),
  };
}

/**
 * What `promise` rejects with; fails when it resolves. Use it instead of `expect(promise).rejects`:
 * Bun waits on that without delivering `MessagePort` messages, so a call into the test filesystem
 * never settles under it.
 */
export async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected the promise to reject, but it resolved");
}
