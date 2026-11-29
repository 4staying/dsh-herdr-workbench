# AGENTS.md — Coding Agent Guide for `dsh-herdr-app`

**Herdr Workbench** (`@local/dsh-herdr-workbench`) is a DeepSeek Harness (DSH) Desktop plugin that attaches to an existing `herdr-core` via the official `hc` CLI.

---

## 1. Core Boundaries

Keep these few hard constraints in mind; outside of them, use your own engineering judgment:

- **Testing**: Prefer offline tests (`npm test`) and the in-memory Desktop harness (`scripts/test-desktop.ts`) rather than live `herdr-core` instances or user SSH configs unless explicitly requested.
- **Architecture**: Pure TypeScript compiled to JS (`bundle/dist/*`), talking to `herdr-core` via `hc connect` / `hc machine` in `src/host/`. Do not introduce Rust, `node-pty`, `tmux`, or a separate PTY/SSH server.
- **Lifecycle semantics**: Disconnecting, leaving the panel, closing Peek, Parking a pane, or disabling/uninstalling the plugin must not kill terminals. Only explicit Close Pane / Tab / Space actions terminate terminals.
- **Privacy**: Do not log terminal body content to console logs, chat output, or test artifacts.
- **User profile safety**: Do not directly edit the user's DSH profile `package.json` or `cordis.patch.yml` outside this workspace, and regenerate `bundle/dist/`, `bundle/licenses/`, and `src/generated/` through `npm run build` rather than editing them by hand.

---

## 2. Repository Map

| Path                    | Responsibility                                                                                                                                                                                                                                                                                                    |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/service.ts`        | Host-side Cordis `TypertRemoteService` (`HerdrWorkbench`), owner auth, Zod validation, stream bridging, and disposal.                                                                                                                                                                                             |
| `src/client.tsx`        | Client-side Cordis plugin entry (mounts `TYPERT_REMOTE`, registers `locale` and `sidebar.panellist` / `main` slots).                                                                                                                                                                                              |
| `src/contract.ts`       | Shared Typert host/remote descriptors, Zod schemas, and uplink item schema.                                                                                                                                                                                                                                       |
| `src/api.ts`            | Browser wrapper over `ctx.remote.herdrWorkbench` for RPC calls and cancellable streams.                                                                                                                                                                                                                           |
| `src/host/`             | `hc connect` framing (`wire.ts`), event snapshots (`events.ts`), `HerdrHost` (`index.ts`), `ScreenBus` (`screens.ts`), launch/probe (`launch.ts`), discovery (`discovery.ts`), `programs.json` merge (`programs.ts`), local link reveal (`local-link.ts`).                                                        |
| `src/layout/`           | Shared layout CAS (`document.ts`), split tree (`tree.ts`), mutations (`actions.ts`), placement (`placement.ts`), screen state (`screen.ts`), chrome regions (`chrome.ts`), default layouts (`shipped.ts`), browser storage (`store.ts`).                                                                          |
| `src/model/`            | Reactive `Workspace` store (`workspace.ts`), UI/CLI command dispatcher (`actions.ts`), keymap (`keymap.ts`), command palette (`palette.ts`), prefs (`prefs.ts`), release notes (`notes.ts`), toasts (`toast.ts`), labels (`labels.ts`), viewer refcount (`viewer.ts`), script screen snapshot (`script-view.ts`). |
| `src/surface/`          | xterm 6 `TerminalPane.tsx`, `AgentList.tsx`, agent state (`agents.ts`), attach controller (`attachment.ts`), Kitty graphics & keyboard (`kitty-graphics.ts`, `kitty-grid.ts`, `kitty-keys.ts`), clipboard/paste (`clipboard.ts`), terminal links/search/selection (`terminal-tools.ts`, `keys.ts`).               |
| `src/ui/`               | `Workbench.tsx`, `PaneTree.tsx`, `Modal.tsx`, `Panels.tsx`, `Extras.tsx`, `Icons.tsx`, `space-badge.ts`, `workbench.css`.                                                                                                                                                                                         |
| `scripts/`              | `build.ts` (esbuild + command/license generation), `herdr.ts` (CLI), `test-desktop.ts` (in-memory DSH Desktop test).                                                                                                                                                                                              |
| `bundle/`               | Installable DSH package (`package.json`, `cordis.patch.yml`, `icon.svg`, `locale/*.json`, `README.md`, built `dist/` & `licenses/`).                                                                                                                                                                              |
| `tests/`                | Node `node:test` offline suite.                                                                                                                                                                                                                                                                                   |
| `_reference/herdr-app/` | Ignored local shallow clone of upstream `herdr-app` (commit `4c14b47be28c917022991184ea4cfdb70646aaa7`) used for default layouts, keymaps, `commands.md`, `programs.json`, `CHANGELOG.md`, and sounds.                                                                                                            |

---

## 3. Verification Commands

```sh
npm run format
npm run format:check
npm run typecheck
npm run build
npm test
node --check bundle/dist/client.js && node --check bundle/dist/index.js
```

Run the in-memory Desktop integration test on macOS (without touching user profiles or opening a window):

```sh
ELECTRON_RUN_AS_NODE=1 \
DSH_INSTALL_DIR="/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh" \
"/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" scripts/test-desktop.ts
```

Tip: `tests/packaging.test.ts` inspects `bundle/dist/*`, so build before running tests when `src/` or `bundle/package.json` changes. To inspect installed DSH Desktop internals (tokens, Cordis, plugin manager, HMR), you can read `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/` via `ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" -e '...'`.

---

## 4. Non-Obvious Technical Gotchas

Context worth knowing before touching DSH integration, styles, or xterm:

- **Client bundle externalization**: `bundle/dist/client.js` is built as a self-contained CJS factory where only `react` is external. Do not runtime-import `@deepseek-ai/dsh-client-ui-primitives` or other DSH client packages; rely on DSH CSS variables (`--dsw-alias-*`, `--dsw-specific-*`, `--dsh-frame-*`) instead.
- **Cordis disposal & uninstall**:
  - On the host (`src/service.ts`), active `@Remote({ mode: "stream" })` handlers (`watch`, `attach`, `screen`) combine the request `signal` with a service-level `AbortController`, and teardown disposes `ScreenBus` + `HerdrHost` so streams and timers exit immediately on plugin disable/uninstall.
  - On the client (`src/client.tsx`), `ctx.remote.$mount(TYPERT_REMOTE)` already attaches its own cleanup effect to `ctx`, `locale.register` is registered once on `ctx`, and `slots.inject` / `slots.register` live on the same `scope` inside `ctx.inject(["remote." + ns], ...)`.
  - DSH HMR hot-reloads `bundle/dist/client.js`, while Host changes (`bundle/dist/index.js`) require restarting DSH before reloading or uninstalling cleanly.
- **DSH theme token quirks**:
  - `--dsw-radius-panel` is `28px` (outer panels/modals only).
  - `--dsw-alias-bg-overlay` is opaque muddy gray; DSH uses `--dsw-alias-bg-layer-2` for modals and `--dsw-specific-menu` + `backdrop-filter: var(--dsw-menu-backdrop-filter)` for menus/popovers.
  - `--dsw-alias-brand-primary` is monochrome ink (`#0f1115` / `#f9fafb`), whereas focus/accent blue is `--dsw-alias-state-business-primary`.
  - macOS traffic lights / collapsed host buttons expose `--dsh-frame-leading-clearance` (used by `.hd-top`).
  - Chromium disables `::-webkit-scrollbar` rules if `scrollbar-width` is set unconditionally, so `scrollbar-width` is gated inside `@supports not selector(::-webkit-scrollbar)`.
- **xterm sizing**: `@xterm/addon-fit` computes height from `parentElement`'s border-box without subtracting its padding — keeping padding on `.hd-term-stage` rather than `.hd-term-host` prevents bottom-row clipping.
- **Layout compatibility**: Shared `herdr-app` layout documents (`doc.get` / `doc.set` CAS) round-trip with upstream clients, so unknown fields and unknown Mod pane nodes should be preserved. Note that `tests/layout-chrome.test.ts` currently asserts parity between `src/layout/shipped.ts` and `_reference/herdr-app/defaults/layouts/*.json`.
