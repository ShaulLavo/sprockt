import { expect, test } from "bun:test";
import { createQuickOpenSession, runQuickOpenListing } from "./quick-open-state";

test("Enter pressed before the first listing lands submits once that listing arrives", () => {
  const session = createQuickOpenSession();
  const first = session.beginListing();
  expect(session.submit(false)).toBe("wait");
  expect(session.finishListing(first)).toEqual({ accept: true, submit: true });
  // After the first listing, Enter submits immediately.
  expect(session.submit(false)).toBe("now");
});

test("changing the query clears a pending Enter before the first listing arrives", () => {
  const session = createQuickOpenSession();
  const first = session.beginListing();
  expect(session.submit(false)).toBe("wait");
  session.cancelPending();
  expect(session.finishListing(first)).toEqual({ accept: true, submit: false });
});

test("a failed first listing disarms a pending Enter so a later listing does not auto-submit", () => {
  const session = createQuickOpenSession();
  const first = session.beginListing();
  expect(session.submit(false)).toBe("wait");
  session.failListing(first);

  const retry = session.beginListing();
  expect(session.finishListing(retry)).toEqual({ accept: true, submit: false });
});

test("closing the dialog ignores late listings and never submits", () => {
  const session = createQuickOpenSession();
  const first = session.beginListing();
  expect(session.submit(false)).toBe("wait");
  session.close();
  expect(session.finishListing(first)).toEqual({ accept: false, submit: false });
});

test("commands-only queries submit immediately without waiting for the file listing", () => {
  const session = createQuickOpenSession();
  const first = session.beginListing();
  expect(session.submit(true)).toBe("now");
  expect(session.finishListing(first)).toEqual({ accept: true, submit: false });
});

test("a superseded earlier listing is ignored while the newest listing still honors an unchanged pending Enter", () => {
  const session = createQuickOpenSession();
  const first = session.beginListing();
  expect(session.submit(false)).toBe("wait");
  const second = session.beginListing();
  expect(session.finishListing(first)).toEqual({ accept: false, submit: false });
  expect(session.finishListing(second)).toEqual({ accept: true, submit: true });
});

test("aborting a superseded listing does not disarm pending Enter for its replacement", async () => {
  const session = createQuickOpenSession();
  const landed: { readonly paths: readonly string[]; readonly submit: boolean }[] = [];
  const second = Promise.withResolvers<readonly string[]>();

  const cancelFirst = runQuickOpenListing(
    session,
    ({ signal }) =>
      new Promise<readonly string[]>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
          once: true,
        });
      }),
    (paths, submit) => landed.push({ paths, submit }),
  );
  expect(session.submit(false)).toBe("wait");

  // Supersede the first listing (e.g. pathRevision changed) and let its abort rejection flush.
  cancelFirst();
  const cancelSecond = runQuickOpenListing(
    session,
    () => second.promise,
    (paths, submit) => landed.push({ paths, submit }),
  );
  await Promise.resolve();

  second.resolve(["src/app.ts"]);
  await Promise.resolve();
  expect(landed).toEqual([{ paths: ["src/app.ts"], submit: true }]);
  cancelSecond();
});

test("canceling an already-fulfilled listing before its continuation runs does not consume deferred Enter", async () => {
  const session = createQuickOpenSession();
  const landed: { readonly paths: readonly string[]; readonly submit: boolean }[] = [];
  const first = Promise.withResolvers<readonly string[]>();
  const second = Promise.withResolvers<readonly string[]>();

  const cancelFirst = runQuickOpenListing(
    session,
    () => first.promise,
    (paths, submit) => landed.push({ paths, submit }),
  );
  expect(session.submit(false)).toBe("wait");

  // Resolve the first listing and immediately cancel it before its async continuation runs.
  first.resolve(["stale.ts"]);
  cancelFirst();
  await Promise.resolve();
  await Promise.resolve();
  expect(landed).toEqual([]);

  const cancelSecond = runQuickOpenListing(
    session,
    () => second.promise,
    (paths, submit) => landed.push({ paths, submit }),
  );
  second.resolve(["fresh.ts"]);
  await Promise.resolve();
  await Promise.resolve();
  expect(landed).toEqual([{ paths: ["fresh.ts"], submit: true }]);
  cancelSecond();
});

test("a non-aborted listing failure still disarms pending Enter", async () => {
  const session = createQuickOpenSession();
  const landed: { readonly paths: readonly string[]; readonly submit: boolean }[] = [];
  const first = Promise.withResolvers<readonly string[]>();

  const cancelFirst = runQuickOpenListing(
    session,
    () => first.promise,
    (paths, submit) => landed.push({ paths, submit }),
  );
  expect(session.submit(false)).toBe("wait");

  first.reject(new Error("boom"));
  await Promise.resolve();
  await Promise.resolve();

  const cancelSecond = runQuickOpenListing(
    session,
    async () => ["src/app.ts"],
    (paths, submit) => landed.push({ paths, submit }),
  );
  await Promise.resolve();
  expect(landed).toEqual([{ paths: ["src/app.ts"], submit: false }]);
  cancelFirst();
  cancelSecond();
});
