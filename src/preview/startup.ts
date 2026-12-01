// What the preview does when the app loads, on every page. Kept apart from the transport so the
// landing page does not load the transport's code for it.
import { retirePreviewWorker } from "./retire";

/**
 * Removes any legacy mounted preview service worker that an earlier build on this origin may have
 * left behind. Retained for one isolated-only release, then deleted with `retire.ts` and `sw-off.ts`.
 */
export function retirePreviewsIfOff(): void {
  retirePreviewWorker().catch((error: unknown) => console.error("Removing the preview worker failed", error));
}
