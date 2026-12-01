// Shared process, view-binding, and handle types bridging Waffle bash-web shells with Sprockt's
// workspace-owned TerminalStore and the Playwright fixture.
import type { SessionState } from "bash-web/session";

export type { SessionState };

/** A terminal's size in character cells. */
export interface TerminalSize {
  readonly columns: number;
  readonly rows: number;
}

/** Workspace-owned shell process contract (independent of whether a Ghostty view is mounted). */
export interface TerminalProcess {
  readonly lastExit: number;
  /** Replaces the current draft and resolves with the command's shell exit status. */
  submit(command: string): Promise<number>;
  /** Sends raw input bytes or UTF-8 string, as if typed. */
  input(data: string | Uint8Array): void;
  /** Sends Ctrl+C to the foreground job in this shell. */
  interrupt(): void;
  /** Whether a foreground command is currently running in this shell. */
  isRunning(): boolean;
  /** Resizes the underlying shell PTY. */
  resize(cols: number, rows: number): void;
  /** Signals that the view has completed its initial render pass. */
  markRendered(): void;
  /** Stops the shell process and releases its worker resources. */
  dispose(): Promise<void>;
}

/** Optional UI view callbacks attached while a Ghostty renderer is mounted for a session. */
export interface TerminalViewBinding {
  lines(): string[];
  screenSize(): TerminalSize;
  focus(): void;
  getSelection(): string | undefined;
  paste(text: string): void;
  clearScreen(): void;
}

export interface TerminalHandle {
  /** The text on screen, one string per row, for tests and diagnostics. */
  lines(): string[];
  /** The screen's size and the size the shell was last told, for tests and diagnostics. */
  size(): { readonly screen: TerminalSize; readonly shell: TerminalSize };
  focus(): void;
  /** Replaces the current draft and resolves with the command's shell exit status. */
  submit(command: string): Promise<number>;
  /** Sends raw input, as if typed. */
  input(data: string): void;
  /** Sends Ctrl+C to the foreground job in this shell. */
  interrupt(): void;
  /** Whether a foreground command is currently running in this shell. */
  isRunning(): boolean;
  /** Clears the terminal viewport and scrollback. */
  clear(): void;
  /** Currently selected text in the terminal, if any. */
  getSelection(): string | undefined;
  /** Pastes text through Ghostty's bracketed-paste encoder. */
  paste(text: string): void;
  dispose(): Promise<void>;
}
