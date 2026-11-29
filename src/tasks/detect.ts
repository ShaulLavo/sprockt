// Turns the project detection of `importer/detect` into the one shell command that brings a
// project's dev server up, and gives that detection a read-only view of the workspace's files.
import type { FileService } from "../files/service";
import {
  detectProjectTargetsInFs,
  type ProjectDetection,
  type ProjectTargetsDetection,
  type WorkspaceTarget,
} from "../importer/detect/detect";
import type { ProjectReader } from "../lib/fs/types";

export type { WorkspaceTarget };

export async function detectWorkspaceTargets(
  files: Pick<FileService, "readBytes" | "readdir">,
): Promise<ProjectTargetsDetection> {
  const project: ProjectReader = {
    readFile: files.readBytes,
    readdir: async (path) => (await files.readdir(path)) ?? [],
  };
  return detectProjectTargetsInFs(project);
}

export async function detectWorkspace(files: FileService): Promise<ProjectDetection> {
  return (await detectWorkspaceTargets(files)).detection;
}

export const shellWord = (word: string) =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

/** How the dev-server task starts a project. */
export interface DevStart {
  /** A prerequisite that has to finish successfully before the dev command can start. */
  readonly setup?: string;
  /** The dev command. */
  readonly script: string;
  /**
   * What to run again when a source file changes, for a command that does not pick edits up by
   * itself. Undefined when it does (a dev script: Vite, `bun --hot`, whatever the project chose).
   */
  readonly rerun: string | undefined;
  /** Stable id of the target this command runs, carried across tab handovers. */
  readonly targetId?: string;
}

function startCommandText(command: ProjectDetection["dev"]): string | undefined {
  if (!command) return undefined;
  // Run workspace-subdir commands inside a subshell so an interactive dev terminal stays at `/workspace`.
  if (
    command.command === "bun" &&
    command.args.length === 4 &&
    command.args[0] === "run" &&
    command.args[1] === "--cwd"
  ) {
    const dir = command.args[2];
    const script = command.args[3];
    if (dir && script) return `(cd ${shellWord(dir)} && bun run ${shellWord(script)})`;
  }
  return [command.command].concat(command.args).map(shellWord).join(" ");
}

/**
 * How to bring the dev server up, installing dependencies first when the project declares some
 * and has none installed. Undefined when nothing can be started.
 *
 * A project without a dev script is started from its entry file with plain `bun <file>`, which
 * serves what it loaded and never looks at the file again, so the task runs it again on a change.
 */
export function devStart(detection: ProjectDetection, hasNodeModules: boolean): DevStart | undefined {
  const start = startCommandText(detection.dev);
  if (!start || !detection.dev) return undefined;
  const install = detection.install && !hasNodeModules;
  const bareEntry = detection.devScript === undefined && detection.dev.command === "bun";
  return {
    ...(install ? { setup: "bun install" } : {}),
    script: start,
    rerun: bareEntry ? start : undefined,
  };
}

/** How to start one chosen monorepo/workspace target (or root entry / script). */
export function devStartForTarget(
  detection: ProjectDetection,
  target: WorkspaceTarget,
  hasNodeModules: boolean,
): DevStart {
  const start =
    startCommandText(target.command) ??
    [target.command.command].concat(target.command.args).map(shellWord).join(" ");
  const install = detection.install && !hasNodeModules;
  return {
    ...(install ? { setup: "bun install" } : {}),
    script: start,
    rerun: target.bareEntry ? start : undefined,
    targetId: target.id,
  };
}
