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

### Installing from npm

`dsh-herdr-workbench` is published on npm ([package page](https://www.npmjs.com/package/dsh-herdr-workbench)).

1. In DeepSeek Harness, open **Plugins → Add plugin**.
2. Enter the npm package name **`dsh-herdr-workbench`** and click **Install**.
3. Open the plugin from the sidebar and click **Connect to core**.

No clone or build step is needed. For local development, choose this repository's `bundle/` directory in the same dialog instead of entering the package name. If a mirror cannot find the package yet, switch the **Install source** to the official npm registry.

### Connecting

1. Click the plugin in the sidebar (opening it for the first time does not automatically connect to any machine).
2. Click **Connect to core** to reattach all machines, Spaces, and terminals from your existing `herdr-core`.

### Standalone Web (GitHub Releases, no DSH required)

Each GitHub Release also attaches a **zero-install standalone Web package** (`dsh-herdr-workbench-web-v*.tar.gz` / `.zip`, Node.js `>= 22`) optimized for bastion hosts, trusted tunnels, and high-latency cross-border links (2s–10s RTT + jitter):

```sh
tar -xzf dsh-herdr-workbench-web-v*.tar.gz
cd dsh-herdr-workbench-web-v*
node server.js   # prints a one-time quick-login URL (#token=...) on 127.0.0.1:8787
```

Or run `HERDR_WEB_TOKEN="your-secret" node server.js --host 127.0.0.1 --port 8787` and forward `127.0.0.1:8787` through your tunnel. See `README.md` inside the archive or run `node server.js --help` for tuning flags (`--grace-ms`, `--rpc-timeout-ms`, `--keepalive-ms`, `--dead-timeout-ms`, `--history-lines`).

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

### 4. Terminal colors and clipboard

- Automatic text contrast uses a minimum of 4.5 on light backgrounds and 1 on dark backgrounds. Saved values are preserved, including 1 to disable correction. Enable automatic contrast in appearance settings to switch from a saved value.
- Dark fill softening is off by default. On light backgrounds with contrast above 1, it lightens muted dark truecolor fills. Switching themes redraws scrollback from the original colors.
- When OSC 52 clipboard writes are enabled, only a visible, focused terminal can write. Requests queued in the background are ignored.

---

## Disconnecting vs. Closing (Safety Semantics)

dsh-herdr-workbench strictly separates **viewing** from **terminating** so long-running tasks stay safe:

| Action                                       | Effect                                                                                   |
| -------------------------------------------- | ---------------------------------------------------------------------------------------- |
| **Leave page / Quit DSH / Click Disconnect** | Releases only this UI session; **all local and remote terminals keep running**           |
| **Disable or uninstall the plugin**          | Closes only the plugin connection and UI; **does not stop any terminal or `herdr-core`** |
| **Close Peek or run Park**                   | Closes the floating preview or removes the pane from layout; **does not kill processes** |
| **Close Pane / Tab / Space**                 | Asks for confirmation before closing. Terminals still used in another pane keep running. |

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

Scripts invoking `pane.close`, `tab.close` or `space.close` must pass `--confirmed true`. Check the target first. Closing the last pane can also close its tab and space.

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

With Chrome installed, run `npm ci --prefix tests/browser` to install isolated test dependencies, then `node tests/browser/run.mjs` to check rendering and input with a simulated terminal and clipboard.

---

## License

Released under the [MIT License](LICENSE).
