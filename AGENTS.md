# Sprockt: notes for agents

Read `ARCHITECTURE.md` first: module map, seams, deploy, testing and known gaps.

## Fix platform gaps in the package that owns them

Sprockt is a thin app. Its filesystem, processes, terminal, runtime, editor and UI shell come
from our packages, so when one of them is missing something or has a bug, fix it in the package.
Do not add a check, retry, timeout, copy or fallback to Sprockt to cover for it.

| Gap in                                                                          | Owning repo                                                                    |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Files, paths, locks, watch, persistence, storage, processes, PTY, sockets       | `ShaulLavo/waffle` (`@waffle-os/runtime`, `@waffle-os/base`, `@waffle-os/git`) |
| JavaScript runtime, package installs, dev servers, serving ports to the browser | `ShaulLavo/bun-wasm`                                                           |
| Shell behavior                                                                  | `ShaulLavo/bash-web`                                                           |
| Terminal rendering, VT state, scrollback, clear                                 | `ShaulLavo/ghostty-webgpu`                                                     |
| Editor core, highlighting, find, LSP client                                     | `ShaulLavo/singapore`                                                          |
| Workbench layout, panels, explorer tree                                         | `ShaulLavo/workbench`                                                          |
| Keyboard shortcuts                                                              | `ShaulLavo/hotkeys`                                                            |
| Grammars                                                                        | `ShaulLavo/tree-sitter-x`, `ShaulLavo/tree-sitter-md`                          |
| TypeScript language server                                                      | `ShaulLavo/tsrs`                                                               |

The fix lands in the owning repo with a conformance test that fails without it. Sprockt then
bumps its pin and deletes any local copy. If Sprockt is blocked meanwhile, mark the affected
test as skipped with a link to the owning-repo PR rather than writing a workaround.

Code stays in Sprockt only when it is Sprockt's own product behavior: which workspace opens,
landing and import flows, templates, copy, the sprockt.dev deploy, and the glue that wires
packages together.

## Hard invariant: previews and cookies

Public previews are served on `<id>-<port>-pv.sprockt.dev`, under the same registrable domain
as the IDE. The owner accepted that for V1 (2026-11-26) because nothing on `sprockt.dev` reads
a cookie.

**If Sprockt ever adds user accounts, logins, GitHub OAuth or session cookies on `sprockt.dev`,
previews MUST first move to a dedicated preview-only registrable domain, and that domain must
be submitted to the Public Suffix List.**

Why: preview code can set `Domain=sprockt.dev` cookies that reach the IDE and every other
preview.

Until then, nothing of ours on `sprockt.dev` may set or trust a cookie. The preview domain is
one setting per place (`VITE_SPROCKT_PREVIEW_DOMAIN` for the IDE build, `PREVIEW_DOMAIN` and
the route in `wrangler.preview.jsonc`); details in `ARCHITECTURE.md`, "Deploy".

## Previews

- All builds with previews (`vite dev`, `agent:browser`, E2E, and production) use `isolated`
  previews (`<id>-<port>-pv.<domain>`), separating previewed code from the IDE and from other
  workspaces. Local builds use `VITE_SPROCKT_PREVIEW_DOMAIN=localhost`; production builds set
  `VITE_SPROCKT_PREVIEW_DOMAIN=sprockt.dev`.

## Live verification

Before calling any UI, starter, LSP, terminal, preview, or mobile change done, drive the real
running app using `.agents/skills/verify-sprockt/SKILL.md` and `bun run agent:browser`:

- Build locally with `VITE_SPROCKT_PREVIEW_DOMAIN=localhost bun run build` (or pass `--url` for a live preview).
- Run `bun run agent:browser look --doctor` and the scenarios covering every surface you touched
  (`bun run agent:browser list`), then visually inspect every captured screenshot.
- Push every real bug or quirk uncovered during live verification down into an automated Playwright
  E2E test or unit test so it cannot recur.
- Keep `.agents/skills/verify-sprockt/` and `scripts/agent/selectors.ts` up to date whenever you add,
  rename, or change a user-facing surface or selector.
