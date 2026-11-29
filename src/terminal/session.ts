// Shared handle and geometry types bridging Waffle bash-web shells with Sprockt's TerminalStore
// and diagnostics (debugHandle.terminalLines / terminalSize).
import type { SessionState } from "bash-web/session";

export type { SessionState };

/** A terminal's size in character cells. */
export interface TerminalSize {
  readonly columns: number;
  readonly rows: number;
}

export interface TerminalHandle {
  /** The text on screen, one string per row, for tests and diagnostics. */
  lines(): string[];
  /** The screen's size and the size the shell was last told, for tests and diagnostics. */
  size(): { readonly screen: TerminalSize; readonly shell: TerminalSize };
  focus(): void;
  /** Replaces the current draft, reports foreground execution, and resolves with the shell exit status. */
  submit(command: string, onStart?: () => void): Promise<number>;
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
