English | [简体中文](README.zh-CN.md)

# dsh-herdr-workbench

Reattach and manage your running **Herdr** terminals and coding agents directly inside **DeepSeek Harness (DSH)**.
It is a DeepSeek Harness plugin — not a standalone app and not a replacement for Herdr itself.

No separate desktop app or new terminal server is needed—open the **dsh-herdr-workbench** plugin from the DSH sidebar to organize multi-machine Spaces, Tabs, and free-form split Panes while tracking all of your coding agents in real time.

![dsh-herdr-workbench in DeepSeek Harness](docs/figure/hero_screenshot.jpg)

---

## Key Features

- **Lossless Reattachment to Existing Terminals**: Connect directly to your local and remote `herdr-core` instances. Leave or reopen the workbench at any time while running tasks stay online uninterrupted.
- **Multi-Machine Spaces & Flexible Splits**: Organize Spaces and Tabs by machine, drag pane titles to swap positions or split in any direction, and sync layouts in real time with other Herdr clients.
- **Unified Coding Agent Tracking**: Automatically aggregates agent statuses (`Working` / `Needs you` / `Done` / `Idle`) and parent-child hierarchies across local and remote machines, with pinning, read-state sync, temporary **Peek** previews, and quick jump.
- **Full Terminal Experience**: Supports full-screen TUI apps, scrollback search, selection copy, pasting files and images directly into local or remote terminals, clickable file paths/terminal links, CJK IME input, and Kitty graphics & enhanced keyboard protocols.
- **Native Design & Responsive Layout**: Follows DeepSeek Harness light/dark themes and visual tokens. The sidebar supports **Expanded / 48px Icon Rail / Hidden** modes and drag-to-resize, automatically switching to a drawer on narrow viewports.
- **Machine Management**: Built-in machine list, add/rename/remove, login guidance, and core version checks—all powered by the official `hc` CLI.

---

## Quick Start

### Prerequisites

- **DeepSeek Harness Desktop** (`>=0.2.2-rc.5`) installed
- Compatible Herdr CLI `hc` (generation 1, version ≥ `0.1.11`) and a running `herdr-core`

### Installing the Plugin

1. Open **Plugins → Add Plugin → Install Third-Party Plugin** in the DeepSeek Harness sidebar.
2. Enter the npm package name **`dsh-herdr-workbench`** (for local development, select this project's `bundle/` directory instead).
3. Once installed, the plugin icon appears in the sidebar.

### Connecting

1. Click the plugin in the sidebar (opening it for the first time does not automatically connect to any machine).
2. Click **Connect to core** to reattach all machines, Spaces, and terminals from your existing `herdr-core`.

---

## Daily Usage

### 1. Spaces, Tabs, and Split Panes

- **New Space**: Click `+` next to Spaces, choose a machine and working directory, and start with a Shell or an installed coding agent.
- **New Tabs & Splits**: New Tabs and splits inherit the focused terminal's working directory by default. Drag a pane's title bar to an edge of another pane to split, or to its center to swap.
- **Viewport Controls**:
  - Click the sidebar toggle in the top bar to **hide the sidebar (full-width terminal)**;
  - Drag the sidebar's right border to resize it, or narrow it to collapse into the **48px icon rail**;
  - Use the pane toolbar or keyboard shortcuts to zoom the active pane or open the command palette (`⌘K` / `Ctrl+K`).

### 2. Following Coding Agents

- **Status Indicators**: The sidebar displays `Needs you`, `Working`, `Done`, and `Idle` states in real time, with **Priority** or **Space** grouping and search filtering.
- **Peek / Keep / Park**:
  - **Peek**: Open a temporary floating view to inspect and reply to an agent without altering your main layout;
  - **Keep**: Pin an unattached running terminal into the current layout;
  - **Park**: Remove a pane from the current layout **without terminating the background process**.

### 3. Custom Launchers & Keybindings

- The launch menu reads `~/.config/herdr-app/programs.json` (or the directory specified by `HERDR_APP_HOME`) so you can add or override agent launchers.
- Click the settings icon in the top-right corner to configure terminal font, size, line height, scroll speed, notifications, and keybindings.

---

## Disconnecting vs. Closing (Safety Semantics)

dsh-herdr-workbench strictly separates **viewing** from **terminating** so long-running tasks stay safe:

| Action                                       | Effect                                                                                                                                  |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| **Leave page / Quit DSH / Click Disconnect** | Releases only this UI session; **all local and remote terminals keep running**                                                          |
| **Disable or uninstall the plugin**          | Closes only the plugin connection and UI; **does not stop any terminal or `herdr-core`**                                                |
| **Close Peek or run Park**                   | Closes the floating preview or removes the pane from layout; **does not kill processes**                                                |
| **Close Pane / Tab / Space**                 | Explicitly asks `herdr-core` to terminate the affected terminals and updates the layout (closing the last Tab prompts for confirmation) |

---

## CLI Scripting (Optional)

After installing the plugin, you can control open workbench screens from scripts using the bundled `herdr-workbench` CLI:

```sh
# List currently open workbench screens
HERDR_DSH_TOKEN="<token>" herdr-workbench --url http://127.0.0.1:PORT screens

# Inspect status, create a tab, or split a pane
HERDR_DSH_TOKEN="<token>" herdr-workbench --url http://127.0.0.1:PORT --screen <uuid> status
HERDR_DSH_TOKEN="<token>" herdr-workbench --url http://127.0.0.1:PORT --screen <uuid> do tab.new --name Review
HERDR_DSH_TOKEN="<token>" herdr-workbench --url http://127.0.0.1:PORT --screen <uuid> do pane.split:right
```

> Tokens are passed explicitly via `HERDR_DSH_TOKEN` or `--token-stdin`; the CLI never reads browser storage or the system keychain. See [bundle/README.md](bundle/README.md) for details.

---

## FAQ

**Q: Why doesn't the workbench connect automatically when opened?**  
A: To avoid touching remote machines before you confirm your environment, the first open shows a welcome screen and waits for you to click **Connect to core**. Once connected, returning to the same tab will reattach automatically.

**Q: Why are there no Files tree, Git panel, or custom themes?**  
A: The workbench focuses on terminal and agent orchestration (file browsing and theming are handled by the DeepSeek Harness host), while still supporting pasting files/images directly into terminals and running Git inside them.

**Q: Anything to keep in mind before disabling or upgrading the plugin?**  
A: You can disable or uninstall it directly from the DeepSeek Harness Plugins page without affecting running `herdr-core` tasks. If you are developing locally and rebuilt the host bundle, restarting DSH once before uninstalling or reloading gives the cleanest lifecycle transition.

---

> For build, test, and architecture conventions, see [AGENTS.md](AGENTS.md) and [docs/PLAN.md](docs/PLAN.md).

---

## Releasing to npm (maintainers)

Releases are built and published by GitHub Actions. Update the version in `package.json`, `package-lock.json`, `bundle/package.json`, and `src/frontend/host-env.ts`, push the matching `vX.Y.Z` tag, then publish a GitHub Release. The `release.yml` workflow builds the Vite bundle, runs checks, attaches the release assets, and publishes `dsh-herdr-workbench` to npm with Trusted Publishing (OIDC) and provenance. You can also dispatch the workflow manually from `main` to publish the current version. No long-lived npm token is required.

---

## License

Released under the [MIT License](LICENSE).
