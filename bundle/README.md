# dsh-herdr-workbench

**A DeepSeek Harness plugin for your existing Herdr terminals and coding agents.**
**DeepSeek Harness 插件，连接你已有的 Herdr 终端与编码 Agent。**

**English** | [简体中文](#简体中文)

## English

### Your terminals. Your agents. One DeepSeek Harness plugin.

**dsh-herdr-workbench is a DeepSeek Harness (DSH) plugin that brings your running Herdr terminals, multi-machine workspaces, and coding agents into DSH — without starting a new terminal server or interrupting the work already in progress.** It connects to your existing `herdr-core` through the official `hc` CLI; it is not a standalone app and does not replace Herdr.

Whether you're juggling three remote machines or a dozen agents, the plugin gives you one calm place to see what's happening, jump in, and keep shipping.

#### Why you'll love it

- **Pick up exactly where you left off.** Reattach terminals and agents already running in your local or remote `herdr-core`. Leave the page, switch tabs, or restart DSH — your work keeps running.
- **A workspace built for multi-machine work.** Group work into Spaces and tabs per machine, then drag pane titles to swap or split. Layouts stay in sync with other Herdr clients in real time.
- **Every agent's status at a glance.** `Working`, `Needs you`, `Done`, and `Idle` roll up across agents and machines, with pinning, read-state sync, temporary **Peek** previews, and fast jumps.
- **A truly full-featured terminal.** Run full-screen TUIs, search scrollback, copy and paste, send files and images straight to local or remote terminals, click paths and links, type CJK with your IME, and use Kitty graphics and enhanced keyboard protocols.
- **Native to DeepSeek Harness.** Light and dark themes, an expandable / icon-rail / hidden sidebar, and a responsive layout that turns into a drawer on narrow or mobile screens.
- **Machine management without the busywork.** Review machines, add or rename them, get sign-in guidance, and check `herdr-core` versions through the official `hc` CLI.
- **No extra moving parts.** No separate desktop app, no extra terminal server, no SSH daemon, no chat session required. Just your existing `herdr-core` and `hc`.

#### Install from npm in under a minute

**Requirements:** DeepSeek Harness Desktop `>=0.2.2-rc.5`, the `hc` CLI (generation 1, `>=0.1.11`), and a running `herdr-core`.

1. In DeepSeek Harness, open **Plugins → Add plugin**. If a mirror doesn't have the package yet, switch **Install source** to the official npm registry.
2. Enter the npm package name **`dsh-herdr-workbench`** and click **Install** (or choose this project's `bundle/` directory for local development).
3. Open the plugin from the sidebar and click **Connect to core** when you're ready.

First open never connects in the background. Reattaching is always your call.

#### A starter tour

- **New Space:** pick a machine and working directory, then launch a Shell or an installed coding agent.
- **Tabs and splits:** new tabs and splits inherit the focused terminal's directory; drag pane titles to reorder, swap, or split.
- **Agent triage:** **Peek** to look without touching the layout, **Keep** to pin a view, and **Park** to move a pane away without stopping it.
- **Make it yours:** adjust terminal, notifications, and keybindings in Settings. The launcher reads `~/.config/herdr-app/programs.json` (or `HERDR_APP_HOME`) so you can add or override agents.

#### Viewing is not killing

| Action                                            | What happens                                                                                                                    |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Leave the page, quit DSH, or click **Disconnect** | Releases only this viewing session; every terminal keeps running.                                                               |
| Disable or uninstall the plugin                   | Closes the plugin UI and connection; `herdr-core` and its terminals are untouched.                                              |
| **Peek** or **Park**                              | Hides or floats a view without terminating any process.                                                                         |
| **Close Pane / Tab / Space**                      | Asks for confirmation before closing. Closing the last tab closes its space. Terminals still used by another pane keep running. |

#### Automate from the command line

The bundled `herdr-workbench` CLI shares the same command layer as the UI:

```sh
herdr-workbench --url http://127.0.0.1:PORT screens
herdr-workbench --screen <uuid> status
herdr-workbench --screen <uuid> do tab.new --name Review
herdr-workbench --screen <uuid> do pane.split:right
```

Scripts invoking `pane.close`, `tab.close` or `space.close` must pass `--confirmed true`. Check the target first. Closing the last pane can also close its tab and space.

`--url` is the DeepSeek Harness web root. Pass the token explicitly through `HERDR_DSH_TOKEN` or `--token-stdin`; the CLI never reads DSH configuration, browser storage, or the system keychain, and it starts no background daemon. Add `--screen <uuid>` when more than one workbench is open.

#### Good to know

- dsh-herdr-workbench is a DeepSeek Harness plugin for terminal and agent orchestration. It does not ship a file tree, Git/worktree panel, or custom themes — the terminal and DeepSeek Harness already have you covered.
- Unknown `Mod` entries in custom layouts are preserved as data but not executed.
- **Before connecting a test core:** subscriptions can forward events from other machines. Only connect after you have confirmed the test core and its routes are isolated; don't probe your everyday core to prove isolation.
- Compatibility is designed around DSH Desktop `>=0.2.2-rc.5`. dsh-herdr-workbench is released under the MIT License; third-party licenses for upstream layouts, keymaps, assets, and libraries are included in `licenses/`.

**Project home:** [github.com/4staying/dsh-herdr-workbench](https://github.com/4staying/dsh-herdr-workbench)

---

## 简体中文

### 你的终端、你的 Agent，一个工作台就够了

**dsh-herdr-workbench 是一个 DeepSeek Harness（DSH）插件，把正在运行的 Herdr 终端、多机工作区与编码 Agent 带进 DSH — 无需启动新的终端服务器，也不用打断已经在跑的任务。** 它通过官方 `hc` CLI 连接已有的 `herdr-core`，不是独立应用，也不会安装或替换 Herdr。

无论你同时守着三台远端机器，还是一打编码 Agent，这里都是那个让你一眼看清全局、随时接管并继续推进工作的安静角落。

#### 为什么你会喜欢它

- **从离开的地方，无缝继续。** 直接接回本机或远端 `herdr-core` 里已经在跑的终端与 Agent。离开页面、切换标签页，甚至重启 DSH，任务都不会中断。
- **为多机协作而生的空间。** 按机器把工作整理成 Space 与标签页，拖拽窗格标题即可交换或分屏；布局会与其他 Herdr 客户端实时同步。
- **每个 Agent 的状态，一眼看清。** `工作中`、`需要你`、`已完成`、`空闲` 状态自动汇总跨机器、跨 Agent 的信息，并支持置顶、已读同步、临时 **Peek** 预览与快速跳转。
- **真正的完整终端体验。** 跑全屏 TUI、搜索历史、复制粘贴、把文件与图片直接送进本机或远端终端、点击路径与链接、用中文输入法打字，并支持 Kitty 图形协议与增强键盘协议。
- **原生融入 DeepSeek Harness。** 自动跟随亮 / 暗主题；侧栏支持展开 / 精简图标栏 / 隐藏三态，窄窗口与移动端自动切换抽屉布局。
- **机器管理不必再折腾。** 通过官方 `hc` 工具查看机器列表、新增或重命名机器、获取登录指引，并检查 `herdr-core` 版本。
- **不多任何一个进程。** 不需要独立桌面端、额外终端服务器、SSH 守护进程，也不需要聊天 Session；复用你已有的 `herdr-core` 与 `hc`。

#### 一分钟从 npm 安装

**使用前提：** DeepSeek Harness Desktop `>=0.2.2-rc.5`、`hc` 命令行工具（generation 1，`>=0.1.11`）以及运行中的 `herdr-core`。

1. 在 DeepSeek Harness 左侧栏打开 **插件**，点击 **添加插件**。如果镜像源暂时没有这个包，可把 **安装源** 切换到 npm 官方源。
2. 在包名输入框中填写 **`dsh-herdr-workbench`**，点击 **安装**（本地开发也可以直接选择本项目的 `bundle/` 目录）。
3. 从左侧栏打开插件，准备好后点击 **连接现有 core**。

首次打开不会自动在后台连接；接回终端永远由你决定。

#### 快速上手

- **新建空间：** 选择机器与工作目录，用 Shell 或已安装的编码 Agent 开始。
- **标签页与分屏：** 新标签页、新分屏默认继承焦点终端的目录；拖动窗格标题即可排序、交换或分屏。
- **Agent 巡检：** 用 **Peek** 临时看一眼而不动当前布局，用 **Keep** 固定到布局，用 **Park** 移走窗格而不终止进程。
- **按你的习惯来：** 在设置里调整终端、通知与键位。启动菜单读取 `~/.config/herdr-app/programs.json`（或 `HERDR_APP_HOME`），可新增或覆盖 Agent。

#### 查看 ≠ 杀进程

| 操作                               | 结果                                                                                     |
| ---------------------------------- | ---------------------------------------------------------------------------------------- |
| 离开页面、退出 DSH 或点击 **断开** | 仅释放本次查看会话，所有终端继续运行。                                                   |
| 停用或卸载插件                     | 仅关闭插件界面与连接，`herdr-core` 及其终端安然无恙。                                    |
| **Peek** 或 **Park**               | 隐藏或浮动显示，不终止任何进程。                                                         |
| **关闭 Pane / Tab / Space**        | 每次关闭前都要确认。关闭最后一个标签页会一并关闭空间。其他窗格仍在使用的终端会继续运行。 |

#### 命令行自动化

随包提供的 `herdr-workbench` CLI 与界面共用同一套命令实现：

```sh
herdr-workbench --url http://127.0.0.1:PORT screens
herdr-workbench --screen <uuid> status
herdr-workbench --screen <uuid> do tab.new --name Review
herdr-workbench --screen <uuid> do pane.split:right
```

脚本调用 `pane.close`、`tab.close` 或 `space.close` 时必须传入 `--confirmed true`。请先核对目标，关闭最后一个窗格可能同时关闭标签页和空间。

`--url` 是 DeepSeek Harness 的 Web 根地址。Token 通过 `HERDR_DSH_TOKEN` 或 `--token-stdin` 显式传入；CLI 不会读取 DSH 配置、浏览器存储或系统密钥环，也不会启动后台守护进程。同时打开多个工作台时，请用 `--screen <uuid>` 指定。

#### 值得知道

- dsh-herdr-workbench 专注终端与 Agent 编排，不包含文件树、Git / Worktree 面板或自定义换肤 — 终端本身和 DeepSeek Harness 已经足够胜任。
- 自定义构图里的未知 `Mod` 会原样保留数据，但不会执行。
- **连接测试 core 之前：** 订阅可能转发其他机器的事件。请先确认测试 core 与路由已经隔离，再点击连接；不要用日常使用的 core 探测隔离性。
- 兼容性围绕 DSH Desktop `>=0.2.2-rc.5` 设计。dsh-herdr-workbench 以 MIT 许可证发布；上游布局、键位、资源与第三方库的许可证收录在 `licenses/`。

**项目主页：** [github.com/4staying/dsh-herdr-workbench](https://github.com/4staying/dsh-herdr-workbench)
