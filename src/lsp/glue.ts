// The page-side wiring between the Singapore editor and a language server process on Waffle,
// bridged onto @shaulavo/workbench/editor/lsp's createWorkbenchLspPlugin.
import type { LspServerStatus, Subscribable } from "@shaulavo/workbench/core";
import { createWorkbenchLspPlugin, type SingaporeLspAdapter } from "@shaulavo/workbench/editor/lsp";
import {
  LspServerExitedError,
  fileUriToPath,
  pathToFileUri,
  type LspManagedTransport,
} from "@singapore-editor/lsp";
import { createStdioLspTransport } from "@singapore-editor/lsp/stdio";
import {
  LspConnectionPool,
  type LanguageServerConnectionContext,
  type LanguageServerDefinitionTarget,
  type LanguageServerPlugin,
} from "@singapore-editor/lsp/editor";
import type { Runtime } from "@waffle-os/runtime";

export type GuestServer = {
  /** The absolute path the server program is installed at. */
  readonly executable: string;
  readonly args: readonly string[];
  /** The workspace directory in the Waffle filesystem. Also the server's root URI. */
  readonly rootPath: string;
  readonly env: Readonly<Record<string, string>>;
};

const STDERR_TAIL_BYTES = 4096;

const idleStatus: LspServerStatus = { state: "idle", errorCount: 0, warningCount: 0 };
const IDLE_LSP_STATUS: Subscribable<LspServerStatus> = {
  getSnapshot: () => idleStatus,
  subscribe: () => () => {},
};

/** Keeps the end of the server's stderr, for the message shown when it exits. */
function createStderrTail() {
  const decoder = new TextDecoder();
  let text = "";
  return {
    push(bytes: Uint8Array): undefined {
      text = (text + decoder.decode(bytes, { stream: true })).slice(-STDERR_TAIL_BYTES);
    },
    text: () => text,
  };
}

/**
 * Starts the server process and returns the transport of this one run. `onStart` receives the
 * function that kills this run, which the connection then restarts as it would after a crash.
 */
export function connectLanguageServer(
  runtime: Runtime,
  server: GuestServer,
  onStart?: (kill: () => void) => void,
): LspManagedTransport {
  const stderr = createStderrTail();
  const stdio = createStdioLspTransport({ stop: () => void command.kill() });
  const command = runtime.spawn(server.executable, server.args, {
    programs: "guest",
    onLeaderExit: "stop",
    cwd: server.rootPath,
    env: server.env,
    stdin: stdio.stdin,
    stdout: { limitBytes: 0, onChunk: (bytes) => void stdio.stdout(bytes) },
    stderr: { limitBytes: 0, onChunk: stderr.push },
  });
  void command.result.then(
    ({ exit }) =>
      stdio.exited(
        new LspServerExitedError({
          outcome: exit?.kind ?? "killed",
          exitCode: exit?.kind === "exited" ? exit.code : null,
          exitSignal: exit?.kind === "signaled" ? String(exit.code) : null,
          stderrTail: stderr.text(),
        }),
      ),
    (error: unknown) => stdio.exited(error),
  );
  onStart?.(() => void command.kill());
  return stdio.transport;
}

export type LanguageServerHost = {
  /** Open the file at this absolute Waffle path and select the range. False when it cannot. */
  openFile(path: string, range: LanguageServerDefinitionTarget["range"]): boolean;
  /** The server answered `initialize`; called again after every restart. */
  onConnected?(context: LanguageServerConnectionContext): void;
  /** A server process started; `kill` ends it, and the connection restarts it. */
  onStart?(kill: () => void): void;
};

function createSprocktLspAdapter(
  runtime: Runtime,
  server: GuestServer,
  host: LanguageServerHost,
): SingaporeLspAdapter {
  return {
    status: IDLE_LSP_STATUS,
    pathToUri: pathToFileUri,
    uriToPath: fileUriToPath,
    createTransport: () => connectLanguageServer(runtime, server, host.onStart),
    openLocation(location) {
      const zeroLine = Math.max(0, location.line - 1);
      const zeroChar = Math.max(0, location.column - 1);
      return host.openFile(location.path, {
        start: { line: zeroLine, character: zeroChar },
        end: { line: zeroLine, character: zeroChar },
      });
    },
  };
}

export function createGuestLanguageServerPlugin(
  runtime: Runtime,
  name: string,
  server: GuestServer,
  host: LanguageServerHost,
): { plugin: LanguageServerPlugin; dispose(): void } {
  const pool = new LspConnectionPool();
  const plugin = createWorkbenchLspPlugin({
    adapter: createSprocktLspAdapter(runtime, server, host),
    languageId: name,
    name,
    rootUri: pathToFileUri(server.rootPath),
    reconnect: { delaysMs: [250, 1000, 4000] },
    connectionProvider: pool.provider(`${name}:${server.rootPath}`),
    // Document ids are project-relative paths (or NUL-prefixed detached drafts, which LSP skips).
    documentSync: {
      uriForDocument: (snapshot) => {
        const id = snapshot.documentId;
        if (!id || id.startsWith("\0")) return null;
        return pathToFileUri(id.startsWith("/") ? id : `${server.rootPath}/${id}`);
      },
    },
    onConnected: host.onConnected,
  });
  return { plugin, dispose: () => pool.dispose() };
}
