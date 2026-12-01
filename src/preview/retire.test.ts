import { expect, test } from "bun:test";
import { PREVIEWS_OFF, retirePreviewWorker } from "./retire";

const ORIGIN = "https://ide.test";

function recorder() {
  const steps: string[] = [];
  const flag = { set: async () => void steps.push("flag") };
  return { steps, flag };
}

function registration(
  scope: string,
  states: readonly ("active" | "waiting" | "installing")[],
  steps: string[] = [],
) {
  const told: unknown[] = [];
  const worker = {
    postMessage(message: unknown) {
      told.push(message);
      steps.push("told");
    },
  } as unknown as ServiceWorker;
  const entry = {
    scope,
    active: states.includes("active") ? worker : null,
    waiting: states.includes("waiting") ? worker : null,
    installing: states.includes("installing") ? worker : null,
    unregistered: 0,
    told,
    async unregister() {
      entry.unregistered++;
      steps.push("unregistered");
      return true;
    },
  };
  return entry;
}

test("the legacy preview worker of an earlier build is flagged, told to stop and unregistered", async () => {
  const { steps, flag } = recorder();
  const preview = registration(`${ORIGIN}/__preview/`, ["active", "waiting"], steps);
  const container = { getRegistrations: async () => [preview] };
  expect(await retirePreviewWorker(container, ORIGIN, flag)).toBe(1);
  expect(preview.unregistered).toBe(1);
  expect(preview.told).toEqual([{ type: PREVIEWS_OFF }, { type: PREVIEWS_OFF }]);
  expect(steps).toEqual(["flag", "told", "told", "unregistered"]);
});

test("a worker of any other scope is left alone, and nothing is flagged", async () => {
  const { steps, flag } = recorder();
  const other = registration(`${ORIGIN}/`, ["active"], steps);
  const nested = registration(`${ORIGIN}/__preview/abc/`, ["active"], steps);
  const container = { getRegistrations: async () => [other, nested] };
  expect(await retirePreviewWorker(container, ORIGIN, flag)).toBe(0);
  expect(steps).toEqual([]);
});

test("a browser without service workers has nothing to retire", async () => {
  expect(await retirePreviewWorker(undefined, ORIGIN, recorder().flag)).toBe(0);
});

test("a flag that cannot be written does not keep the worker from being removed", async () => {
  const preview = registration(`${ORIGIN}/__preview/`, ["active"]);
  const container = { getRegistrations: async () => [preview] };
  const broken = { set: () => Promise.reject(new Error("no storage")) };
  expect(await retirePreviewWorker(container, ORIGIN, broken)).toBe(1);
  expect(preview.unregistered).toBe(1);
});
