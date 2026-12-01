// Self-contained one-release transition helper: removes any legacy same-origin `/__preview/`
// service worker left by an earlier build on this origin.
import { PREVIEW_PREFIX } from "./paths";

export const PREVIEWS_OFF = "previews-off";
export const RETIRED_CACHE = "sprockt-preview-worker";
export const RETIRED_KEY = "/__preview/__retired";

export interface RetiredFlagSetter {
  set(): Promise<void>;
}

function defaultRetiredFlag(storage: CacheStorage | undefined): RetiredFlagSetter {
  return {
    async set() {
      const cache = await storage?.open(RETIRED_CACHE);
      await cache?.put(RETIRED_KEY, new Response("retired"));
    },
  };
}

type Registration = Pick<
  ServiceWorkerRegistration,
  "scope" | "active" | "waiting" | "installing" | "unregister"
>;

export interface WorkerRegistrations {
  getRegistrations(): Promise<readonly Registration[]>;
}

async function retire(registration: Registration): Promise<void> {
  // Told first: a worker stays in charge of the pages it already controls after it is
  // unregistered, and this makes it stop answering them too.
  for (const worker of [registration.active, registration.waiting, registration.installing]) {
    // A service worker takes no target origin: it is this origin's own worker.
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    worker?.postMessage({ type: PREVIEWS_OFF });
  }
  await registration.unregister();
}

/** Removes this origin's legacy preview worker, if an earlier build left one. Resolves with how many. */
export async function retirePreviewWorker(
  container: WorkerRegistrations | undefined = navigator.serviceWorker,
  origin: string = location.origin,
  flag: RetiredFlagSetter = defaultRetiredFlag(globalThis.caches),
): Promise<number> {
  if (!container) return 0;
  const scope = `${origin}${PREVIEW_PREFIX}/`;
  const stale = (await container.getRegistrations()).filter((registration) => registration.scope === scope);
  if (stale.length === 0) return 0;
  // Before the worker is told or removed: whatever happens to it next, the flag is already there.
  await flag.set().catch(() => {});
  await Promise.all(stale.map(retire));
  return stale.length;
}
