import { withFirstOpenLock, withWorkspaceMetaLock } from "../hint";
import { INCOMPLETE, readMetaFile, writeMetaFile, type ImportPlan, type MetaFilesystem } from "../metadata";

interface FirstOpenWorkspace {
  readonly id: string;
  readonly filesystem: MetaFilesystem;
  readonly signal: AbortSignal;
}

export type FirstOpenOutcome = "accepted" | "retry";

export function runFirstOpenPlan(
  { id, filesystem, signal }: FirstOpenWorkspace,
  run: (plan: ImportPlan) => Promise<FirstOpenOutcome>,
): Promise<void> {
  return withFirstOpenLock(
    id,
    async () => {
      const meta = await withWorkspaceMetaLock(id, () => readMetaFile(filesystem), signal);
      const plan = meta?.pendingImport;
      if (!plan || meta.state === INCOMPLETE || signal.aborted) return;
      if ((await run(plan)) !== "accepted" || signal.aborted) return;

      await withWorkspaceMetaLock(
        id,
        async () => {
          const current = await readMetaFile(filesystem);
          if (!current || current.state === INCOMPLETE || signal.aborted) return;
          const { pendingImport, ...remaining } = current;
          if (JSON.stringify(pendingImport) === JSON.stringify(plan))
            await writeMetaFile(filesystem, remaining);
        },
        signal,
      );
    },
    signal,
  );
}
