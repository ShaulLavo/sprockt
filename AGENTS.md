# Sprockt: notes for agents

Read `ARCHITECTURE.md` first: module map, seams, deploy, testing and known gaps.

## Fix platform gaps in the package that owns them

When a bug or missing feature belongs to one of our packages, fix it in that package with a
conformance test that fails without the fix, then bump Sprockt's pin and delete any local copy.
Don't work around it in Sprockt. Sprockt owns product policy and the integration between packages.

| Gap in                                                                            | Owning repo                |
| --------------------------------------------------------------------------------- | -------------------------- |
| Files, paths, locks, watch, storage, processes, PTY, sockets, preview routing     | `waffle-computer/kernel`         |
| Bun runtime, package installs, Bun's listener adapter, the isolated preview relay | `ShaulLavo/bun-wasm`       |
| Shell behavior                                                                    | `ShaulLavo/bash-web`       |
| Terminal rendering, VT state, scrollback                                          | `ShaulLavo/ghostty-webgpu` |
| Editor core, highlighting, find, LSP client, bundled language grammars            | `ShaulLavo/singapore`      |
| Tree-sitter parser runtime                                                        | `ShaulLavo/tree-sitter-x`  |
| Markdown grammar                                                                  | `ShaulLavo/tree-sitter-md` |
| Workbench layout, panels, explorer tree                                           | `ShaulLavo/workbench`      |
| Keyboard shortcuts                                                                | `ShaulLavo/hotkeys`        |
| TypeScript language server                                                        | `ShaulLavo/tsrs`           |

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
