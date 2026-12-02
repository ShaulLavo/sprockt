// Autosave: unsaved edits are saved about a second after the last keystroke, and at once when the
// page is hidden, the editor loses focus or another file is shown. A phone with no keyboard has no
// Ctrl+S, so without this an edit would never reach the disk or the preview.

/** How long after the last edit autosave waits, in milliseconds. */
export const AUTOSAVE_DELAY = 1000;

/** What autosave reads of a draft to decide whether it may write it. */
export interface AutosaveEntry {
  readonly path: string;
  readonly dirty: boolean;
  readonly conflict: boolean;
  readonly missing: boolean;
}

export interface AutosaveBuffers {
  paths(): readonly string[];
  get(path: string): AutosaveEntry | undefined;
  /** Runs the autosave for `path`; `canWrite` is re-checked right before committing. */
  save(path: string, canWrite: () => boolean): Promise<void>;
}

export interface AutosaveTimers {
  set(run: () => void, delay: number): unknown;
  clear(handle: unknown): void;
}

export interface AutosaveOptions {
  readonly buffers: AutosaveBuffers;
  /** The person's setting; read each time, so turning it off stops a pending save. */
  enabled(): boolean;
  /** False once another tab owns the workspace: nothing can be written then. */
  writable(): boolean;
  /** A detached draft (moved aside) has no file of its own to save to. */
  isDetached(path: string): boolean;
  readonly delay?: number;
  readonly timers?: AutosaveTimers;
  /** A save that threw (storage refused it). The draft stays unsaved. */
  onError?(error: unknown): void;
}

export interface Autosave {
  /** An edit was made: the idle wait starts again. */
  edited(): void;
  /** Saves every draft autosave may write, now. Resolves when those saves have settled. */
  flush(): Promise<void>;
  dispose(): void;
}

const browserTimers: AutosaveTimers = {
  set: (run, delay) => setTimeout(run, delay),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Unsaved, with no conflict waiting for the person and a file to write to. A deleted file is not
 * written again behind the person's back: they save it on purpose if they want it back.
 */
export function autosavable(entry: AutosaveEntry, isDetached: (path: string) => boolean): boolean {
  if (!entry.dirty || entry.conflict || entry.missing) return false;
  return !isDetached(entry.path);
}

export function createAutosave(options: AutosaveOptions): Autosave {
  const timers = options.timers ?? browserTimers;
  const delay = options.delay ?? AUTOSAVE_DELAY;
  let pending: unknown;
  let disposed = false;

  function cancel(): void {
    if (pending === undefined) return;
    timers.clear(pending);
    pending = undefined;
  }

  const allowed = () => !disposed && options.enabled() && options.writable();

  const stillWanted = (path: string) => {
    if (!allowed()) return false;
    const entry = options.buffers.get(path);
    return entry !== undefined && autosavable(entry, options.isDetached);
  };

  function savablePaths(): string[] {
    return options.buffers.paths().filter((path) => {
      const entry = options.buffers.get(path);
      return entry !== undefined && autosavable(entry, options.isDetached);
    });
  }

  interface Running {
    again: boolean;
    done: Promise<void>;
  }
  const running = new Map<string, Running>();

  async function saveWhileWanted(path: string, state: Running): Promise<void> {
    try {
      do {
        state.again = false;
        // oxlint-disable-next-line no-await-in-loop -- one autosave per document at a time
        await options.buffers
          .save(path, () => stillWanted(path))
          .catch((error: unknown) => options.onError?.(error));
      } while (state.again && allowed());
    } finally {
      running.delete(path);
    }
  }

  function runForPath(path: string): Promise<void> {
    const current = running.get(path);
    if (current) {
      current.again = true;
      return current.done;
    }
    const state: Running = { again: false, done: Promise.resolve() };
    running.set(path, state);
    state.done = saveWhileWanted(path, state);
    return state.done;
  }

  async function flush(): Promise<void> {
    cancel();
    if (!allowed()) return;
    await Promise.all(savablePaths().map(runForPath));
  }

  return {
    edited() {
      if (disposed || !options.enabled()) return;
      cancel();
      pending = timers.set(() => {
        pending = undefined;
        void flush();
      }, delay);
    },
    flush,
    dispose() {
      cancel();
      disposed = true;
    },
  };
}

/** The setting is per browser, not per workspace. Anything but "off" means on. */
export const AUTOSAVE_SETTING_KEY = "sprockt:editor-autosave";

type SettingStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function loadAutosaveSetting(storage: SettingStore): boolean {
  try {
    return storage.getItem(AUTOSAVE_SETTING_KEY) !== "off";
  } catch {
    return true;
  }
}

export function storeAutosaveSetting(storage: SettingStore, enabled: boolean): void {
  try {
    if (enabled) storage.removeItem(AUTOSAVE_SETTING_KEY);
    else storage.setItem(AUTOSAVE_SETTING_KEY, "off");
  } catch {
    // Storage blocked or full: the setting holds for this page only.
  }
}
