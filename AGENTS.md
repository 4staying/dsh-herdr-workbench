# AGENTS.md — Coding Agent Guide for `dsh-herdr-app`

## First principle — Cordis spatiotemporal composability

**Every component must be freely composable in space and time.** A user may add, remove, replace, isolate, disable, upgrade or roll back any component, in any order, repeatedly, while work is in flight. If a dependency fails, unrelated functions must remain usable. Never require a DSH restart, coordinated deployment, fixed loading order or manual cleanup to make a change safe. Treat a violation as a release blocker.

- **Temporal composability.** Each activation owns its effects. Register cleanup alongside acquisition, including partial setup and async work. Use the owning Cordis context, its effect-aware APIs and the corresponding UI lifecycle. After withdrawal the remaining system must behave as if this activation had never been present. Release streams, listeners, timers and pending work. Late results and old disposers must never mutate a successor or another scope. Detach viewers and leave user terminals running.
- **Spatial composability.** Declare dependencies through `inject` in the smallest scope that needs them. Services can appear late, disappear or change identity. Withdraw only the affected behavior and let it reactivate automatically when its dependencies return. Respect isolated contexts. Never cache a service or a capability across its lifetime.
- **Replace the whole plugin.** The host, its strict Typert definitions, the generated Remote and the UI belong to one installation. Withdraw dependents, dispose the old activation completely, then activate the replacement from its own artifacts. Never leave a manifest registered under a longer-lived owner. Never use version negotiation, field stripping, retry loops or a restart to conceal stale registrations. Keep the wire strict and never replay a mutation.
- **Evidence before release.** In one running Desktop process, use the real loader to mount, exercise, unload, replace and roll back the bundle. At the unloaded boundary prove that no service, descriptor, Remote, slot, locale, listener, timer or stream owned by the previous activation remains. Check that unrelated components and user terminals survive. Exercise the real launcher through the strict gateway after replacement and verify one dispatch per action. Record the cases tested and any gaps.

**Incident to retain.** In `f424706` the 0.5.8 launcher began sending `display` and `size` on `run`. With the 0.5.7 definition still loaded, even a default shell failed before dispatch. The 0.5.9 client inherited that regression. The original tests paired matching descriptors and submitted a hand-built request. They never proved that the old definitions left with the old plugin. On Desktop 0.4.0-alpha.2 even a complete removal followed by reinstallation can register the earlier manifest again. The [Typert loader](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/typert/loader/src/index.ts#L322-L438) owns that cache. Verify replacement on the target runtime and report any upstream blocker explicitly.

Read [the Cordis design paper](https://arxiv.org/abs/2608.25512) and the DSH guides to [effects](https://deepseek-harness.github.io/deepseek-harness/develop/cordis-tutorial/02-lifecycle-and-effects), [service dependencies](https://deepseek-harness.github.io/deepseek-harness/develop/cordis-tutorial/03-services) and [composition and HMR](https://deepseek-harness.github.io/deepseek-harness/develop/cordis-tutorial/06-composition-and-hmr). Apply those principles across the RPC boundary as well as within a single context.

**Herdr Workbench** (`dsh-herdr-workbench`, `0.5.x`) is a decoupled 5-layer terminal & coding-agent workbench attached to `herdr-core` via the official `hc` CLI. It packages as a DeepSeek Harness (DSH) Desktop plugin (`bundle/`), while keeping its protocol, backend, adapters, and TS frontend strictly isolated so future standalone apps, remote `client -> hub -> agent/compute` topologies, or non-TS backends can plug in cleanly.

---

## 1. Core Boundaries

Keep these hard constraints in mind; outside of them, use your own engineering judgment:

- **Testing**: Prefer offline tests (`npm test`) and the in-memory Desktop harness (`scripts/test-desktop.ts`) rather than live `herdr-core` instances or user SSH configs unless explicitly requested.
- **Runtime stack**: Pure TypeScript compiled to JS (`bundle/dist/*`), talking to `herdr-core` via `hc connect` / `hc machine` in `src/backend/`. Do not introduce Rust, `node-pty`, `tmux`, or a separate PTY/SSH server inside this repo.
- **Five-layer isolation**: Preserve the strict unidirectional import boundaries enforced by `tests/architecture.test.ts` (see Section 2). Never leak DSH/Cordis/Typert/`bundle/` outside `src/dsh/`.
- **Lifecycle semantics**: Disconnecting, leaving the panel, closing Peek, Parking a pane, or disabling/uninstalling the plugin must not kill terminals. Only explicit Close Pane / Tab / Space actions terminate terminals.
- **Privacy**: Do not log terminal body content to console logs, chat output, or test artifacts.
- **User profile safety**: Do not directly edit the user's DSH profile `package.json` or `cordis.patch.yml` outside this workspace, and regenerate `bundle/dist/`, `bundle/licenses/`, and `src/generated/` through `npm run build` rather than editing them by hand.

---

## 2. Five-Layer Architecture & Import Rules

| Path                | Layer | Allowed Imports                                                                    | Responsibility                                                                                                                                                                                                                                                                                           |
| ------------------- | ----- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/dsh/`          | `[1]` | `src/dsh`, `src/protocol`, `src/adapters`, `src/backend`, `src/frontend`, `bundle` | **DSH Plugin Compatibility Layer**: Cordis `TypertRemoteService` (`service.ts`), DSH client plugin (`client.tsx`), Typert host/remote manifests (`typert.ts`), DSH remote transport (`transport.ts`), DSH host metadata (`host-env.ts`). **Only** layer allowed to touch Cordis, Typert, or `bundle/`.   |
| `src/backend/`      | `[2]` | `src/backend`, `src/protocol`, `src/assets`, `node:*`                              | **Standalone High-Performance Backend**: Transport-agnostic `HerdrBackend` (`service.ts`), `HerdrHost` (`host.ts`), `hc connect` framing (`wire.ts`), event snapshots (`events.ts`), `ScreenBus` (`screens.ts`), launch/probe (`launch.ts`), discovery (`discovery.ts`), `programs.ts`, `local-link.ts`. |
| `src/protocol/`     | `[3]` | `src/protocol`, `zod`                                                              | **Language-Agnostic Backend Contract**: Strict Zod input/uplink schemas (`schemas.ts`), typed request/response/stream/capability/transport interfaces (`types.ts`, `transport.ts`), error taxonomy (`errors.ts`), semver (`version.ts`), and Draft 2020-12 JSON Schema spec exporter (`spec.ts`).        |
| `src/frontend/`     | `[4]` | `src/frontend`, `src/protocol`, `src/assets`, `src/generated`, `react`, `@xterm/*` | **TS High-Performance Frontend**: Transport- & host-agnostic React UI (`ui/`), xterm 6 surface & Kitty protocols (`surface/`), reactive `Workspace` store & touch/scroll/warm-pool models (`model/`), layout CAS/tree/chrome (`layout/`), `i18n.ts`, and `host-env.ts`.                                  |
| `src/adapters/`     | `[5]` | `src/adapters`, `src/protocol`                                                     | **High-Performance Frontend/Backend Adapters**: SIMD/native base64 codec (`codec.ts`), typed `WorkbenchClientAdapter` (`client.ts`), zero-copy in-process `DirectBackendTransport` (`direct.ts`), and JSON+base64 wire adapters (`wire-client.ts`, `wire-server.ts`).                                    |
| `scripts/`          | —     | —                                                                                  | `build.ts` (Vite 8 / Rolldown + Oxc + LightningCSS build orchestrated from `vite.config.ts`, plus `commands.json` / `protocol-spec.json` / license generation), `herdr.ts` (CLI), `test-desktop.ts` (in-memory DSH Desktop test).                                                                        |
| `bundle/`           | —     | —                                                                                  | Installable DSH package (`package.json`, `cordis.patch.yml`, `icon.svg`, `locale/*.json`, `README.md`, built `dist/` & `licenses/`).                                                                                                                                                                     |
| `tests/`            | —     | —                                                                                  | Vitest offline suite (`architecture.test.ts`, `protocol-adapters.test.ts`, `performance.test.ts`, `packaging.test.ts`, etc.), configured in `vite.config.ts`.                                                                                                                                            |
| `src/assets/herdr/` | —     | —                                                                                  | Vendored upstream `herdr-app` assets (Apache-2.0, commit `4c14b47be28c917022991184ea4cfdb70646aaa7`): default layouts, keymaps, `commands.md`, `programs.json`, `CHANGELOG.md`, `LICENSE`, and sounds.                                                                                                   |

### Extending the Contract or Adding a Transport

- **Adding a backend method**: Define schema in `src/protocol/schemas.ts` and types in `src/protocol/types.ts` -> implement in `src/backend/service.ts` -> expose `@Remote` delegate in `src/dsh/service.ts` (Typert descriptors auto-compile from `src/protocol/`) -> consume via `WorkbenchClient` in `src/frontend/` -> run `npm run build` to refresh `src/generated/protocol-spec.json`.
- **Adding a new transport / remote Hub**: Implement `WorkbenchTransport` (`call`, `stream`, `attach`, optional binary `pasteFileBytes`) or reuse `WireClientTransport` / `WireBackendAdapter` for JSON+base64 transports. Pass the resulting `WorkbenchClient` and a `HostEnvironment` into `<Workbench api={client} host={env} />`.
- **Host/topology awareness**: Backend capabilities (`topology`, `localLinks`, `coreSelection`, `binaryAttach`) live on `HerdrBackend.capabilities`; non-local topologies refuse `revealLocalLink`. Frontend shell metadata (package name, version, reserved shortcuts, host theme flag) is injected through `HostEnvContext` (`src/frontend/host-env.ts`), never imported from `bundle/package.json`.

---

## 3. Verification Commands

Build before running typecheck/tests whenever `src/`, `src/protocol/`, `src/assets/`, or `bundle/package.json` changes, since `npm run build` regenerates `src/generated/commands.json`, `src/generated/protocol-spec.json`, and `bundle/dist/*`:

```sh
npm run format
npm run format:check
npm run build
npm run typecheck
npm test
node --check bundle/dist/client.js && node --check bundle/dist/index.js
```

Run the Desktop integration test on macOS. It creates a disposable profile inside the repository, with in-memory transport and a fake core. It opens no window.

```sh
ELECTRON_RUN_AS_NODE=1 \
DSH_INSTALL_DIR="/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh" \
"/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" --expose-internals scripts/test-desktop.ts
```

Run `npm ci --prefix tests/browser` and then `node tests/browser/run.mjs` with `DSH_INSTALL_DIR` and `DSH_NODE_EXECUTABLE` set to the paths above. Chrome submits a synthetic default-shell launch from the actual dialog. The Desktop harness passes that request through the built client and real Typert gateway. Set `HERDR_TEST_PREVIOUS_BUNDLE` to an unpacked 0.5.7 bundle directory for the same-process upgrade test. A stale gateway on that path is a failed test. Do not declare an upgrade verified from a same-version remount.

Tip: To inspect installed DSH Desktop internals (tokens, Cordis, plugin manager, HMR), you can read `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/` via `ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" -e '...'`.

---

## 4. Non-Obvious Technical Gotchas

Context worth knowing before touching adapters, DSH integration, styles, or xterm:

- **Zero-copy & wire hot paths**:
  - `HerdrBackend.attach` and `pasteFileBytes` operate on native `Uint8Array` with zero base64 overhead. `DirectBackendTransport` keeps that zero-copy path end-to-end; base64 encoding happens only at JSON wire boundaries (`WireBackendAdapter` / `WireClientTransport` via `src/adapters/codec.ts`).
  - `src/backend/wire.ts` coalesces queued burst chunks up to 64 KiB, and `src/frontend/surface/coalescer.ts` + `src/frontend/model/warm-pool.ts` keep background tabs warm without blocking foreground frames. Preserve these paths when refactoring.
  - CI runs on Node 22 and 24, and the release workflow uses Node 24 for npm Trusted Publishing, so `src/adapters/codec.ts` must keep its Node `Buffer` SIMD and `btoa`/`atob` fallbacks alongside native `Uint8Array.toBase64`/`fromBase64`.
- **DSH compatibility, Typert runtime loading & releases**:
  - Keep `bundle/package.json` `engines.dsh` as a lower-bound semver range (`>=0.2.2-rc.5`), never an exact pinned version. DSH checks `engines.dsh` with `semver.satisfies(..., { includePrerelease: true })`, and an own `engines.dsh` decides compatibility alone (ignoring `peerDependencies`).
  - Keep `"@deepseek-ai/dsh-typert-protocol": "*"` declared in `bundle/package.json` `peerDependencies` with `peerDependenciesMeta.*.optional: true` so DSH's `ProfileRuntimeResolution` routes it in linked-directory installs without failing standalone package installs.
  - In `src/dsh/service.ts`, resolve `@deepseek-ai/dsh-typert-protocol` via native ESM `import()` first (routed by DSH's runtime resolver regardless of ASAR/process layout), then multi-anchor `createRequire().resolve()`, and finally the built-in structural Cordis/Typert fallback (`Symbol.for("cordis.*")`, `typertRemote`, `@deepseek-ai/dsh-typert-protocol/remote-methods`, `isDSHRemoteError`). Do not hard-fail module import on Desktop ASAR paths.
  - When bumping a release version, keep `package.json`, `package-lock.json`, `bundle/package.json`, and `src/frontend/host-env.ts` in sync before pushing tag `vX.Y.Z` and publishing the GitHub Release (which triggers `.github/workflows/release.yml`).
  - `bundle/` is the public npm package `dsh-herdr-workbench` (the workspace root is private). See Section 5 for the npm release flow and Trusted Publishing setup.
- **Client bundle externalization**: `bundle/dist/client.js` is built as a self-contained CJS factory where only `react` is external. Do not runtime-import `@deepseek-ai/dsh-client-ui-primitives` or other DSH client packages; rely on DSH CSS variables (`--dsw-alias-*`, `--dsw-specific-*`, `--dsh-frame-*`) instead.
- **Cordis disposal & uninstall**:
  - Follow the [bundle publishing guide](https://deepseek-harness.github.io/deepseek-harness/develop/basic/publish.html). Keep the stable `id: herdr-workbench` and npm package name `dsh-herdr-workbench` in `bundle/cordis.patch.yml`. DSH resolves the host, client and package exports. Publish `./typert` and `./remote` from one contract. Let the DSH loader own host registrations. Never duplicate them, mutate a framework cache, or point the patch at a generated file.
  - On the host (`src/dsh/service.ts` -> `src/backend/service.ts`), active `@Remote({ mode: "stream" })` handlers (`watch`, `attach`, `screen`) combine the request `signal` with `HerdrBackend`'s disposal `AbortController`, and teardown disposes `ScreenBus` + `HerdrHost` so streams and timers exit immediately on plugin disable/uninstall.
  - On the client (`src/dsh/client.tsx`), `ctx.remote.$mount(TYPERT_REMOTE)` attaches its own cleanup effect to `ctx`. The calling scope injects `slots`, `locale`, `remote` and its namespace. Cordis 4.1 uses `remote.herdrWorkbench` and 4.2 normalizes it to `remote:herdrWorkbench`. Tie the API lifetime to the main slot declaration so old views cannot dispatch after withdrawal.
- **DSH theme token quirks**:
  - `--dsw-radius-panel` is `28px` (outer panels/modals only).
  - `--dsw-alias-bg-overlay` is opaque muddy gray; DSH uses `--dsw-alias-bg-layer-2` for modals and `--dsw-specific-menu` + `backdrop-filter: var(--dsw-menu-backdrop-filter)` for menus/popovers.
  - `--dsw-alias-brand-primary` is monochrome ink (`#0f1115` / `#f9fafb`), whereas focus/accent blue is `--dsw-alias-state-business-primary`.
  - macOS traffic lights / collapsed host buttons expose `--dsh-frame-leading-clearance` (used by `.hd-top`).
  - Chromium disables `::-webkit-scrollbar` rules if `scrollbar-width` is set unconditionally, so `scrollbar-width` is gated inside `@supports not selector(::-webkit-scrollbar)`.
- **xterm sizing & i18n checks**:
  - `@xterm/addon-fit` computes height from `parentElement`'s border-box without subtracting its padding — keeping padding on `.hd-term-stage` rather than `.hd-term-host` prevents bottom-row clipping.
  - `tests/i18n.test.ts` forbids hardcoded CJK strings outside `src/frontend/i18n.ts` and `src/frontend/model/labels.ts`.
- **Layout compatibility**: Shared `herdr-app` layout documents (`doc.get` / `doc.set` CAS) round-trip with upstream clients, so unknown fields and unknown Mod pane nodes should be preserved. Note that `tests/layout-chrome.test.ts` asserts parity between `src/frontend/layout/shipped.ts` and `src/assets/herdr/layouts/*.json`.

---

## 5. Releasing to npm

`bundle/` is the public npm package `dsh-herdr-workbench`; the root workspace is private. The package is built by Vite into `bundle/dist/` and published from `bundle/`, not from the repository root.

1. Keep `package.json`, `package-lock.json`, `bundle/package.json`, and `src/frontend/host-env.ts` on the same version.
2. Push the matching `vX.Y.Z` tag and publish a GitHub Release. Alternatively, run `.github/workflows/release.yml` manually on `main` to publish the current version.
3. The workflow builds and verifies the commit with `npm ci`, syncs the bundle version from a semver release tag, rejects a tag/bundle version mismatch, runs `npm run build`, `npm run typecheck`, Vitest and bundle syntax checks, packs the tarball/ZIP, uploads the workflow artifact and GitHub Release assets, and then runs `npm publish --access public --provenance` from `bundle/`.

npm authenticates the workflow with **Trusted Publishing** (OIDC via `id-token: write`), not a stored token. The npm Trusted Publisher record names this repository (`4staying/dsh-herdr-workbench`) and workflow file `release.yml`, with `npm publish` and `npm stage publish` allowed. No long-lived `NPM_TOKEN` is stored in GitHub. A manual dispatch from a branch other than `main` does not run the publish step. A new package name must first be claimed by a separate publish before a Trusted Publisher can be configured; `dsh-herdr-workbench` is already claimed and its trusted publisher is configured.
