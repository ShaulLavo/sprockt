// CI diagnostics for page navigations that never get a response (see the `browser` job). When
// SPROCKT_E2E_SERVER_LOG names a file, the preview server appends one line per connection,
// request, response and close, flags event-loop stalls, and samples the kernel's TCP table for
// its port so a hung navigation shows whether the request reached the server at all. Off
// otherwise.

import { mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import type { AddressInfo, Socket } from "node:net";
import { dirname } from "node:path";
import type { Plugin } from "vite";

const LAG_TICK_MS = 100;
const LAG_REPORT_MS = 300;
const SOCKET_SAMPLE_MS = 1_000;
const TCP_TABLES = [
  { path: "/proc/net/tcp", family: "4" },
  { path: "/proc/net/tcp6", family: "6" },
];
const TIME_WAIT = "06";
// Kernel socket states (include/net/tcp_states.h), by their hex code in /proc/net/tcp.
const TCP_STATES: Record<string, string> = {
  "01": "ESTAB",
  "02": "SYN_SENT",
  "03": "SYN_RECV",
  "04": "FIN_WAIT1",
  "05": "FIN_WAIT2",
  "06": "TIME_WAIT",
  "07": "CLOSE",
  "08": "CLOSE_WAIT",
  "09": "LAST_ACK",
  "0A": "LISTEN",
  "0B": "CLOSING",
};

export function e2eServerLog(): Plugin {
  return {
    name: "sprockt:e2e-server-log",
    configurePreviewServer(server) {
      const file = process.env.SPROCKT_E2E_SERVER_LOG;
      const http = server.httpServer;
      if (!file || !http) return;
      mkdirSync(dirname(file), { recursive: true });
      // Left open for the life of the process, so a late timer or socket event never hits a closed fd.
      const fd = openSync(file, "a");
      const log = (line: string) => void writeSync(fd, `${new Date().toISOString()} ${line}\n`);
      http.on("listening", () => {
        log(`listening ${JSON.stringify(http.address())}`);
        watchSockets((http.address() as AddressInfo).port, log);
      });
      watchEventLoop(log);
      http.on("connection", (socket: Socket) => {
        const id = `${socket.remoteAddress}:${socket.remotePort}`;
        log(`conn ${id}`);
        socket.on("close", (hadError: boolean) => log(`close ${id} err=${hadError}`));
      });
      server.middlewares.use((request, response, next) => {
        const id = `${request.socket.remoteAddress}:${request.socket.remotePort}`;
        const target = `${request.headers.host ?? ""}${request.url ?? ""}`;
        log(`req ${id} ${request.method} ${target}`);
        response.on("finish", () => log(`done ${id} ${response.statusCode} ${target}`));
        response.on("close", () => response.writableFinished || log(`abort ${id} ${target}`));
        next();
      });
    },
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

/**
 * Logs the sockets on `port`, both ends, whenever the set changes. The LISTEN row's rx queue is
 * the accept backlog; TIME_WAIT is left out. Linux only: elsewhere nothing is logged.
 */
function watchSockets(port: number, log: (line: string) => void): void {
  const hexPort = `:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  let previous = "";
  setInterval(() => {
    const current = TCP_TABLES.flatMap(({ path, family }) => tcpRows(path, family, hexPort)).join(" ");
    if (current === previous) return;
    previous = current;
    log(`tcp ${current}`);
  }, SOCKET_SAMPLE_MS).unref();
}

/**
 * One `<family><state>:<local port>><remote port>:<tx queue>:<rx queue>` entry per socket in
 * `path` with `hexPort` on either end, such as `6ESTAB:51234>4173:00000000:00000000`.
 */
function tcpRows(path: string, family: string, hexPort: string): string[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter(
      ([, local, remote, state]) =>
        state !== TIME_WAIT && (local?.endsWith(hexPort) || remote?.endsWith(hexPort)),
    )
    .map(([, local = "", remote = "", state = "", queues = ""]) => {
      const name = TCP_STATES[state] ?? state;
      return `${family}${name}:${portOf(local)}>${portOf(remote)}:${queues}`;
    });
}

/** The decimal port of a `/proc/net/tcp` address such as `0100007F:104D`. */
function portOf(address: string): number {
  return Number.parseInt(address.slice(address.lastIndexOf(":") + 1), 16);
}
