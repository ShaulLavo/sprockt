import { afterEach, expect, spyOn, test } from "bun:test";
import { type CatalogApi, removeWorkspace } from "./catalog";

type RemoveResult = Awaited<ReturnType<CatalogApi["remove"]>>;

function api(remove: CatalogApi["remove"]): CatalogApi {
  const unused = () => Promise.reject(new Error("not used"));
  return { list: unused, open: unused, remove };
}

const errno = (code: number) => Object.assign(new Error(`errno ${code}`), { errno: code });
const warn = spyOn(console, "warn").mockImplementation(() => {});
afterEach(() => warn.mockClear());

test("a delete the browser holds back counts as deleted and is never waited for", async () => {
  // `settled` never settles, as when Firefox leaves the storage delete pending.
  const queued: RemoveResult = { status: "queued", settled: new Promise<never>(() => {}) };
  expect(
    await removeWorkspace(
      "a",
      api(async () => queued),
    ),
  ).toBe("deleted");
});

test("a held-back delete that later fails is logged, not left unhandled", async () => {
  const failed = Promise.withResolvers<never>();
  const queued = { status: "queued", settled: failed.promise } as RemoveResult;
  expect(
    await removeWorkspace(
      "a",
      api(async () => queued),
    ),
  ).toBe("deleted");
  failed.reject(new Error("storage refused"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(warn).toHaveBeenCalledTimes(1);
  expect(String(warn.mock.calls[0]?.[0])).toContain("queued workspace storage delete failed");
});

test("a workspace open in a tab is busy, and one already gone is missing", async () => {
  expect(
    await removeWorkspace(
      "a",
      api(() => Promise.reject(errno(16))),
    ),
  ).toBe("busy");
  expect(
    await removeWorkspace(
      "a",
      api(() => Promise.reject(errno(2))),
    ),
  ).toBe("missing");
  expect(
    await removeWorkspace(
      "a",
      api(async () => ({ status: "deleted" })),
    ),
  ).toBe("deleted");
});

test("any other failure is the caller's to show", async () => {
  const failure = new Error("quota");
  await expect(
    removeWorkspace(
      "a",
      api(() => Promise.reject(failure)),
    ),
  ).rejects.toBe(failure);
});
