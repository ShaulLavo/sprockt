// A fake workspace catalog for importer and seeding tests: each workspace is its own Waffle test
// filesystem (a volume), with one exclusive writer at a time, as `workspaces.open` gives.
import type { RootedFilesystem } from "@waffle-os/runtime";
import { createTestFilesystem, type TestFilesystem } from "@waffle-os/runtime/testing/filesystem";
import { walkFiles } from "../files/path-index";
import { decorateRoot } from "../files/test-project";
import { mkdirp, publishFile, readEntries, readOrUndefined } from "../lib/fs/rooted";
import { parseMeta, WORKSPACE_META_PATH, type WorkspaceMeta } from "../workspace/metadata";
import type { NewWorkspaceDeps } from "./new-workspace";

const PROJECT = "workspace";
const decoder = new TextDecoder();

interface Faults {
  createNew?: Error;
  /** Thrown by a project file's publication. */
  write?: Error;
  /** Thrown by a metadata read. */
  readMeta?: Error;
  /** Thrown by removing anything below the project. */
  remove?: Error;
  dispose?: Error;
}

interface Workspace {
  readonly filesystem: TestFilesystem;
  locked: boolean;
}

/**
 * A catalog of workspaces, each its own Waffle test filesystem (a volume), with an exclusive
 * writer lease per workspace. `existing` keys are volume-relative paths: the metadata at
 * `WORKSPACE_META_PATH`, project files under `workspace/`.
 */
export async function catalog(existing: Record<string, Record<string, string>> = {}) {
  const workspaces = new Map<string, Workspace>();
  const log: string[] = [];
  const faults: Faults = {};
  const hooks: {
    beforeWrite?: () => void;
    afterReadMeta?: () => void;
    beforeRemove?: () => void;
    /** After the metadata of `id` was written, with whether its writer still held it. */
    afterMetaWrite?: (id: string, meta: WorkspaceMeta | undefined, held: boolean) => void;
  } = {};
  const openCalls: string[] = [];
  let created = 0;

  async function addWorkspace(id: string, contents: Record<string, string>): Promise<Workspace> {
    const filesystem = await createTestFilesystem({ storage: "disk" });
    const root = await filesystem.root("/");
    await mkdirp(root, PROJECT);
    await Promise.all(
      Object.entries(contents).map(async ([path, text]) => {
        const parent = path.slice(0, path.lastIndexOf("/"));
        if (parent) await mkdirp(root, parent);
        await publishFile(root, path, text, { durability: "visible" });
      }),
    );
    await root.close();
    const workspace = { filesystem, locked: false };
    workspaces.set(id, workspace);
    return workspace;
  }

  await Promise.all(Object.entries(existing).map(([id, contents]) => addWorkspace(id, contents)));

  /** The volume root, recording the steps a writer takes and failing where `faults` say. */
  function instrumented(id: string, workspace: Workspace, root: RootedFilesystem): RootedFilesystem {
    return decorateRoot(root, {
      replaceFile: (async (path, stage, options) => {
        const name = typeof path === "string" ? path : decoder.decode(path);
        if (name.startsWith(`${PROJECT}/`)) {
          hooks.beforeWrite?.();
          if (faults.write) throw faults.write;
        }
        const published = await root.replaceFile(path, stage, options);
        if (name === WORKSPACE_META_PATH) {
          const meta = parseMeta(await readText(root, name));
          log.push(`meta ${meta?.state ?? "complete"}`);
          hooks.afterMetaWrite?.(id, meta, workspace.locked);
        } else if (log.at(-1) !== "files") log.push("files");
        return published;
      }) as RootedFilesystem["replaceFile"],
      async readFile(path, options) {
        const result = await root.readFile(path, options);
        if (path === WORKSPACE_META_PATH) {
          if (faults.readMeta) throw faults.readMeta;
          hooks.afterReadMeta?.();
        }
        return result;
      },
      async unlink(path, options) {
        log.push("remove");
        hooks.beforeRemove?.();
        if (faults.remove) throw faults.remove;
        return root.unlink(path, options);
      },
      async sync() {
        log.push("sync");
        return root.sync();
      },
    });
  }

  async function writer(id: string, workspace: Workspace) {
    workspace.locked = true;
    const root = await workspace.filesystem.root("/");
    return {
      root: instrumented(id, workspace, root),
      async dispose() {
        workspace.locked = false;
        await root.close();
        log.push(`close ${id}`);
        if (faults.dispose) throw faults.dispose;
      },
    };
  }

  const deps: NewWorkspaceDeps = {
    async createNew(_name, signal) {
      if (faults.createNew) throw faults.createNew;
      created += 1;
      const id = `ws${created}`;
      const workspace = await addWorkspace(id, {});
      signal?.throwIfAborted();
      return { id, writer: await writer(id, workspace) };
    },
    async openExisting(id) {
      openCalls.push(id);
      const workspace = workspaces.get(id);
      if (!workspace) return "missing";
      if (workspace.locked) return "busy";
      return writer(id, workspace);
    },
  };

  /** Every file of workspace `id`: project files by project path, the metadata by its own. */
  async function files(id: string): Promise<Record<string, string>> {
    const workspace = workspaces.get(id);
    if (!workspace) throw new Error(`No workspace ${id}`);
    const root = await workspace.filesystem.root("/");
    try {
      const paths = await walkFiles(root, "", { prune: false });
      const texts = await Promise.all(paths.map((path) => readText(root, path)));
      const listing: Record<string, string> = {};
      paths.forEach((path, index) => {
        const key = path.startsWith(`${PROJECT}/`) ? path.slice(PROJECT.length + 1) : path;
        listing[key] = texts[index] ?? "";
      });
      return listing;
    } finally {
      await root.close();
    }
  }

  /** The folders below the project of workspace `id`, sorted. */
  async function dirs(id: string): Promise<string[]> {
    const workspace = workspaces.get(id);
    if (!workspace) throw new Error(`No workspace ${id}`);
    const root = await workspace.filesystem.root("/");
    const found: string[] = [];
    const visit = async (path: string): Promise<void> => {
      const children = (await readEntries(root, path)).filter((entry) => entry.kind === "directory");
      await Promise.all(
        children.map((entry) => {
          const child = `${path}/${decoder.decode(entry.name)}`;
          found.push(child.slice(PROJECT.length + 1));
          return visit(child);
        }),
      );
    };
    try {
      await visit(PROJECT);
      return found.toSorted();
    } finally {
      await root.close();
    }
  }

  return {
    deps,
    log,
    openCalls,
    faults,
    hooks,
    files,
    dirs,
    has: (id: string) => workspaces.has(id),
    isLocked: (id: string) => workspaces.get(id)?.locked ?? false,
    setLocked(id: string, locked: boolean) {
      const workspace = workspaces.get(id);
      if (workspace) workspace.locked = locked;
    },
  };
}

async function readText(root: RootedFilesystem, path: string): Promise<string> {
  const stored = await readOrUndefined(root, path);
  if (!stored) throw new Error(`No file at ${path}`);
  return decoder.decode(stored.bytes);
}
