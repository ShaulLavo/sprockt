// Real Waffle `MemoryBackend` test harness for `createProjectFiles`, exercising Waffle's actual
// `RootedFilesystem` kernel semantics (`bindRoot`, `requireDir`, `noCreateInSymlink`, `ifVersion`,
// `exclusive`, confined absolute symlinks, no-replace `move`) directly in-process.
import {
  RootedFilesystemError,
  type DurableWriteError,
  type FilesystemVersion,
  type RootedDurableWriteReceipt,
  type RootedFilesystem,
  type RootedFilesystemErrorCode,
  type RootedMutationOptions,
  type RootedPathStat,
  type RootedWriteOptions,
} from "@waffle-os/runtime";
import { FilesystemError, MemoryBackend } from "@waffle-os/runtime/adapter/host";
import type { LookedUpEntry, ProjectFilesystem } from "./project-files";

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const EMPTY_BYTES = new Uint8Array();

const ROOTED_ERRNO_CODES: Readonly<Record<number, RootedFilesystemErrorCode>> = {
  2: "permission-denied",
  20: "exists",
  28: "invalid-path",
  31: "not-file",
  32: "symbolic-link",
  44: "missing",
  54: "not-directory",
  59: "stale-dir",
  63: "outside-root",
  72: "conflict",
  76: "stale-root",
};

function wrapRootedError(error: unknown): unknown {
  if (error instanceof FilesystemError) {
    const code = ROOTED_ERRNO_CODES[error.errno];
    if (code) return new RootedFilesystemError(code, error);
  }
  return error;
}

function execRooted<T>(action: () => T): Promise<T> {
  try {
    return Promise.resolve(action());
  } catch (error) {
    return Promise.reject(wrapRootedError(error));
  }
}

function decodeRootedReadFrame(frame: Uint8Array): {
  readonly bytes: Uint8Array;
  readonly version: FilesystemVersion;
} {
  const start = 1 + (frame[0] ?? 0);
  const version = decoder.decode(frame.subarray(1, start)) as FilesystemVersion;
  return { bytes: frame.subarray(start), version };
}

function toBytes(data: string | Uint8Array): Uint8Array {
  return typeof data === "string" ? encoder.encode(data) : new Uint8Array(data);
}

function writeArgs(path: string, binding: unknown, options?: RootedWriteOptions): unknown[] {
  return [
    path,
    false,
    options?.exclusive === true,
    binding,
    options?.follow === true,
    options?.ifVersion,
    options?.ifSize,
    options?.ifSingleLink === true,
    options?.requireDir,
    options?.noCreateInSymlink === true,
  ];
}

function noop(): void {}

export interface WaffleTestSetup {
  /** Symbolic links: absolute path of the link to its target, as written in the link. */
  readonly links?: Readonly<Record<string, string>>;
  /** Directories that exist besides `/workspace`. */
  readonly directories?: readonly string[];
  /** Files that exist, by real absolute path. */
  readonly files?: Readonly<Record<string, string>>;
  /** Hold `flush()` until `finishFlushes()` is called (default false). */
  readonly manualFlush?: boolean;
  /** Optional hook to simulate durable-checkpoint failure or OWNER_LOST on `writeFileDurable`. */
  readonly onDurableWrite?: (
    path: string,
    appliedVersion: FilesystemVersion,
  ) => DurableWriteError | undefined;
  /** Optional hook run BEFORE `writeFileDurable` applies the live mutation (e.g. OWNER_LOST). */
  readonly beforeDurableWrite?: (path: string) => DurableWriteError | undefined;
}

export function createWaffleTestFilesystem(setup: WaffleTestSetup = {}) {
  const backend = new MemoryBackend();
  const mem = backend.fs;

  function exec(operation: string, args: unknown[], bytes: Uint8Array = EMPTY_BYTES): unknown {
    return backend.execute(operation, args as never, bytes);
  }

  exec("mkdirp", ["/workspace"]);
  for (const dir of setup.directories ?? []) exec("mkdirp", [dir]);
  for (const [path, initialText] of Object.entries(setup.files ?? {})) {
    const parent = path.slice(0, path.lastIndexOf("/"));
    if (parent) exec("mkdirp", [parent]);
    exec("writeFile", [path, false, false], encoder.encode(initialText));
  }

  function addSymlink(absolute: string, target: string): void {
    const parent = absolute.slice(0, absolute.lastIndexOf("/"));
    if (parent) exec("mkdirp", [parent]);
    const root = mem.preopen("/");
    const resolved = mem.resolve(root, absolute.replace(/^\/+/, ""), false, false);
    if (typeof resolved === "number") throw new Error(`resolve failed for ${absolute}: ${resolved}`);
    const errno = mem.symlink(resolved, target);
    if (errno !== 0) throw new Error(`symlink failed for ${absolute}: ${errno}`);
  }

  function addSocket(absolute: string): void {
    const parent = absolute.slice(0, absolute.lastIndexOf("/"));
    if (parent) exec("mkdirp", [parent]);
    const root = mem.preopen("/");
    const resolved = mem.resolve(root, absolute.replace(/^\/+/, ""), false, false);
    if (typeof resolved === "number") throw new Error(`resolve failed for ${absolute}: ${resolved}`);
    const created = mem.create(resolved, "socket", true);
    if (typeof created !== "number") throw new Error(`socket create failed: ${created.error}`);
  }

  for (const [linkPath, target] of Object.entries(setup.links ?? {})) {
    addSymlink(linkPath, target);
  }

  const flushes: PromiseWithResolvers<void>[] = [];
  let generation = 0;
  let operation = 0n;

  function buildRooted(rootPath: string, binding: unknown): RootedFilesystem {
    return {
      path: rootPath,
      stat: (path, options) =>
        execRooted(
          () => exec("rootedStat", [binding, path, options?.follow !== false]) as RootedPathStat | undefined,
        ),
      readFile: (path, options) =>
        execRooted(() => {
          const frame = exec("rootedReadFile", [binding, path, options?.follow !== false]) as
            | Uint8Array
            | undefined;
          return frame === undefined ? undefined : decodeRootedReadFrame(frame);
        }),
      mkdirp: (path, options?: RootedMutationOptions) =>
        execRooted(() => {
          exec("mkdirp", [path, binding, options?.requireDir, options?.noCreateInSymlink === true]);
        }),
      writeFile: (path, data, options) =>
        execRooted(
          () => exec("writeFile", writeArgs(path, binding, options), toBytes(data)) as FilesystemVersion,
        ),
      writeFileDurable: async (path, data, options): Promise<RootedDurableWriteReceipt> => {
        const preError = setup.beforeDurableWrite?.(path);
        if (preError) throw preError;
        const version = await execRooted(
          () => exec("writeFile", writeArgs(path, binding, options), toBytes(data)) as FilesystemVersion,
        );
        const postError = setup.onDurableWrite?.(path, version);
        if (postError) throw postError;
        generation += 1;
        operation += 1n;
        return { ownerId: "test-owner", operation, generation, version };
      },
      remove: (path, condition) =>
        execRooted(() => exec("remove", [path, false, binding, condition?.ifVersion]) as boolean),
      move: (from, to, options) =>
        execRooted(() => {
          const errno = exec("move", [
            from,
            to,
            binding,
            options?.requireDir,
            options?.noCreateInSymlink === true,
          ]);
          if (typeof errno === "number" && errno !== 0) throw new FilesystemError(errno);
        }),
    };
  }

  const filesystem: ProjectFilesystem = {
    bindRoot: (rootPath) =>
      execRooted(() => {
        const binding = exec("bindRoot", [rootPath]);
        return buildRooted(rootPath, binding);
      }),
    listFiles: (path) => Promise.resolve(exec("listFiles", [path]) as string[]),
    lookup: (path) => Promise.resolve(exec("lookup", [path]) as LookedUpEntry | undefined),
    flush() {
      if (!setup.manualFlush) return Promise.resolve();
      const next = Promise.withResolvers<void>();
      flushes.push(next);
      return next.promise;
    },
  };

  function text(absolute: string): string {
    const bytes = exec("readFile", [absolute]) as Uint8Array | undefined;
    if (!bytes) throw new Error(`Missing file in Waffle backend: ${absolute}`);
    return decoder.decode(bytes);
  }

  function hasFile(absolute: string): boolean {
    return exec("readFile", [absolute]) !== undefined;
  }

  function writeRaw(absolute: string, content: string): void {
    const parent = absolute.slice(0, absolute.lastIndexOf("/"));
    if (parent) exec("mkdirp", [parent]);
    exec("writeFile", [absolute, false, false], encoder.encode(content));
  }

  function removeRaw(absolute: string): void {
    exec("remove", [absolute]);
  }

  function mkdirRaw(absolute: string): void {
    exec("mkdirp", [absolute]);
  }

  function fileCount(): number {
    return (exec("listFiles", ["/"]) as string[]).length;
  }

  function allFiles(): string[] {
    return (exec("listFiles", ["/"]) as string[]).toSorted();
  }

  async function finishFlushes(): Promise<void> {
    for (const flush of flushes.splice(0)) flush.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  return {
    backend,
    mem,
    filesystem,
    flushes,
    text,
    hasFile,
    writeRaw,
    removeRaw,
    mkdirRaw,
    fileCount,
    allFiles,
    addSymlink,
    addSocket,
    finishFlushes,
    dispose: noop,
  };
}
