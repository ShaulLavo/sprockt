import type { RootedFilesystem } from "@waffle-os/runtime";
import { INCOMPLETE, readMetaFile, updateMetaFile, type ImportPlan } from "../metadata";

interface FirstOpenWorkspace {
  /** The workspace volume's root, where its metadata lives. */
  readonly filesystem: RootedFilesystem;
  readonly signal: AbortSignal;
}

export type FirstOpenOutcome = "accepted" | "retry";

/**
 * Runs the workspace's first-open plan once. Only the tab that owns the workspace runs it, so
 * nothing else runs it at the same time; the plan is removed with a conditional write, so a
 * change someone else made to the metadata meanwhile is kept.
 */
export async function runFirstOpenPlan(
  { filesystem, signal }: FirstOpenWorkspace,
  run: (plan: ImportPlan) => Promise<FirstOpenOutcome>,
): Promise<void> {
  const meta = await readMetaFile(filesystem);
  const plan = meta?.pendingImport;
  if (!plan || meta.state === INCOMPLETE || signal.aborted) return;
  if ((await run(plan)) !== "accepted" || signal.aborted) return;
  await updateMetaFile(filesystem, (current) => {
    if (!current || current.state === INCOMPLETE || signal.aborted) return undefined;
    const { pendingImport, ...remaining } = current;
    return JSON.stringify(pendingImport) === JSON.stringify(plan) ? remaining : undefined;
  });
}
