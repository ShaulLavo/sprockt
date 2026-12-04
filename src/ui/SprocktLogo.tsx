// The Sprockt brand mark: an 8-tooth sprocket gear outline in currentColor with `< >` code
// brackets in the active theme accent (biro blue in light, cornflower blue in dark). The gear is
// rotationally exact (every tooth the same, 45 degrees apart) and the brackets share its stroke
// weight and sit well clear of the valleys, so the mark holds together at 16px.
import type { ReactNode } from "react";

const SPROCKT_GEAR_PATH =
  "M10.25 5.22L10.56 2.91A9.2 9.2 0 0 1 13.44 2.91L13.75 5.22A7 7 0 0 1 15.55 5.97L17.41 4.56A9.2 9.2 0 0 1 19.44 6.59L18.03 8.45A7 7 0 0 1 18.78 10.25L21.09 10.56A9.2 9.2 0 0 1 21.09 13.44L18.78 13.75A7 7 0 0 1 18.03 15.55L19.44 17.41A9.2 9.2 0 0 1 17.41 19.44L15.55 18.03A7 7 0 0 1 13.75 18.78L13.44 21.09A9.2 9.2 0 0 1 10.56 21.09L10.25 18.78A7 7 0 0 1 8.45 18.03L6.59 19.44A9.2 9.2 0 0 1 4.56 17.41L5.97 15.55A7 7 0 0 1 5.22 13.75L2.91 13.44A9.2 9.2 0 0 1 2.91 10.56L5.22 10.25A7 7 0 0 1 5.97 8.45L4.56 6.59A9.2 9.2 0 0 1 6.59 4.56L8.45 5.97A7 7 0 0 1 10.25 5.22Z";

const SPROCKT_BRACKETS_PATH = "M10.55 9.8 8.7 12l1.85 2.2M13.45 9.8 15.3 12l-1.85 2.2";

export const SPROCKT_LOGO_INNER =
  `<path d="${SPROCKT_GEAR_PATH}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>` +
  `<path d="${SPROCKT_BRACKETS_PATH}" fill="none" stroke="var(--accent, #1a4be0)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`;

export function SprocktLogo(props: { readonly class?: string }): ReactNode {
  return (
    <svg className={props.class} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d={SPROCKT_GEAR_PATH} stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      <path
        d={SPROCKT_BRACKETS_PATH}
        stroke="var(--accent, #1a4be0)"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
