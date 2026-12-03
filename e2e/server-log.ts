// CI diagnostics for page navigations that never get a response (see the `browser` job). When
// SPROCKT_E2E_SERVER_LOG names a file, the preview server appends one line per connection,
// parsed request, finished or aborted response and close, and flags event-loop stalls. Off
// otherwise. Logging is best-effort: a failing log file is reported once and then dropped, so it
// never fails the run.

import { mkdirSync, openSync, writeSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { dirname } from "node:path";
import type { Plugin } from "vite";

const LAG_TICK_MS = 100;
const LAG_REPORT_MS = 300;

export function e2eServerLog(): Plugin {
  return {
    name: "sprockt:e2e-server-log",
    configurePreviewServer(server) {
      const file = process.env.SPROCKT_E2E_SERVER_LOG;
      const http = server.httpServer;
      if (!file || !http) return;
      const log = openLog(file);
      if (!log) return;
      http.on("listening", () => log(`listening ${JSON.stringify(http.address())}`));
      watchEventLoop(log);
      http.on("connection", (socket: Socket) => {
        const id = `${socket.remoteAddress}:${socket.remotePort}`;
        log(`conn ${id}`);
        socket.on("close", (hadError: boolean) => log(`close ${id} err=${hadError}`));
      });
      // Ahead of Vite's own listener, so requests its host check rejects are logged too.
      http.prependListener("request", (request: IncomingMessage, response: ServerResponse) => {
        const id = `${request.socket.remoteAddress}:${request.socket.remotePort}`;
        const target = `${request.headers.host ?? ""}${request.url ?? ""}`;
        log(`req ${id} ${request.method} ${target}`);
        response.on("finish", () => log(`done ${id} ${response.statusCode} ${target}`));
        response.on("close", () => response.writableFinished || log(`abort ${id} ${target}`));
      });
    },
  };
}

/**
 * Opens `file` for appending and returns a line logger, or undefined when it cannot be opened.
 * The descriptor stays open for the life of the process; the first failed write disables it.
 */
function openLog(file: string): ((line: string) => void) | undefined {
  let fd: number | undefined;
  try {
    mkdirSync(dirname(file), { recursive: true });
    fd = openSync(file, "a");
  } catch (error) {
    console.warn(`[e2e-server-log] disabled: ${String(error)}`);
    return undefined;
  }
  return (line) => {
    if (fd === undefined) return;
    try {
      writeSync(fd, `${new Date().toISOString()} ${line}\n`);
    } catch (error) {
      fd = undefined;
      console.warn(`[e2e-server-log] disabled: ${String(error)}`);
    }
  };
}

/** Logs every timer tick that arrives more than LAG_REPORT_MS late. */
function watchEventLoop(log: (line: string) => void): void {
  let last = Date.now();
  setInterval(() => {
    const now = Date.now();
    if (now - last > LAG_REPORT_MS) log(`lag ${now - last - LAG_TICK_MS}ms`);
    last = now;
  }, LAG_TICK_MS).unref();
}
