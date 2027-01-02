[English](README.md) | 简体中文

# dsh-herdr-workbench

在 **DeepSeek Harness (DSH)** 中直接接回并管理你机器上正在运行的 **Herdr** 终端与编码 Agent。
它是一个 DeepSeek Harness 插件——不是独立客户端，也不会替换 Herdr 本身。

无需额外打开独立桌面端，也无需新建终端服务器——在 DSH 左侧栏打开 **dsh-herdr-workbench** 插件，即可一站式组织多机空间（Space）、标签页（Tab）、自由分屏（Pane），并实时跟进所有编码 Agent 的运行进度。

![dsh-herdr-workbench 界面预览](docs/figure/hero_screenshot.jpg)

---

## 主要功能

- **无损接回已有终端**：直接连接本机与远端已有的 `herdr-core`，随时离开或重新打开工作台，正在运行的任务持续在线不中断。
- **多机空间与自由分屏**：按机器分组管理 Space 与 Tab，支持拖拽窗格标题快速交换位置或上下左右分屏，并与其他 Herdr 客户端实时同步布局。
- **编码 Agent 统一追踪**：自动聚合本机及远端所有 Agent 的运行状态（`工作中` / `需要你` / `已完成` / `空闲`）与父子层级，支持置顶、已读同步、临时预览（Peek）与快速跳转。
- **完整终端体验**：支持全屏 TUI、历史搜索、选区复制、文件与图片直接粘贴到本机或远端终端、点击路径/终端地址跳转、中文输入法以及 Kitty 图形与增强键盘协议。
- **原生设计融合与多端适配**：完全遵循 DeepSeek Harness 原生亮/暗主题与视觉语言；侧栏支持 **展开 / 精简图标栏 / 全屏隐藏** 三态切换与拖拽调宽，窄窗口及移动端自动切换抽屉布局，保证终端清晰可读。
- **多机管理**：内置机器列表、新增、重命名、移除、登录指引与核心版本检查，全部由官方 `hc` 工具驱动。

---

## 快速开始

### 使用前提

- 已安装 **DeepSeek Harness Desktop**（`>=0.2.2-rc.5`）
- 本机已安装兼容的 Herdr 客户端 `hc`（generation 1，版本 ≥ `0.1.11`）及运行中的 `herdr-core`

### 从 npm 安装

`dsh-herdr-workbench` 已发布到 npm（[包页面](https://www.npmjs.com/package/dsh-herdr-workbench)）。

1. 在 DeepSeek Harness 左侧栏打开 **插件**，点击 **添加插件**。
2. 在包名输入框中填写 **`dsh-herdr-workbench`**，点击 **安装**。
3. 从左侧栏打开插件，并点击 **连接现有 core**。

无需克隆仓库或手动构建。本地开发时，可在同一个对话框中选择本项目的 `bundle/` 目录代替包名。如果镜像源暂时还查不到这个包，请把 **安装源** 切换到 npm 官方源。

### 开始连接

1. 点击左侧栏的插件入口打开页面（首次打开不会主动连接任何机器）。
2. 点击 **连接现有 core**，工作台会接回当前 `herdr-core` 中的全部机器、空间与终端。

### 独立网页版（GitHub Release 下载，脱离 DSH 运行）

每次 GitHub Release 会额外附带 **免安装依赖的独立网页包**（`dsh-herdr-workbench-web-v*.tar.gz` / `.zip`，需要 Node.js `>= 22`），专为堡垒机、可信隧道及跨国 2s–10s 高延迟抖动链路优化（当前仅发布到 GitHub Release，暂不上 npm.js）：

```sh
tar -xzf dsh-herdr-workbench-web-v*.tar.gz
cd dsh-herdr-workbench-web-v*
node server.js   # 默认监听 127.0.0.1:8787，启动时打印一次性 #token=... 快捷登录链接
```

也可以固定 Token：`HERDR_WEB_TOKEN="your-secret" node server.js --host 127.0.0.1 --port 8787`，再通过你的可信隧道转发 `127.0.0.1:8787`。更多参数（`--grace-ms`、`--rpc-timeout-ms`、`--keepalive-ms`、`--dead-timeout-ms`、`--history-lines` 等）见压缩包内 `README.md` 或运行 `node server.js --help`。

---

## 日常使用指南

### 1. 空间、标签页与分屏

- **新建空间**：点击「空间」旁的 `+`，选择机器、工作目录，并以 Shell 或已安装的编码 Agent 启动。
- **新建标签页与分屏**：新 Tab 与新分屏默认继承当前焦点终端的工作目录；拖动窗格标题栏到目标窗格边缘即可分屏，拖到中心即可交换位置。
- **灵活掌控视野**：
  - 点击顶栏左侧侧栏图标可切换 **隐藏侧栏（全宽终端）**；
  - 拖动侧栏右边界可自由调整宽度，拉窄即可自动收起为 **48px 精简图标栏**；
  - 点击窗格工具栏或使用快捷键可放大当前终端或打开命令面板（`⌘K` / `Ctrl+K`）。

### 2. 跟进编码 Agent

- **状态指示**：侧栏实时展示 Agent 的 `需要你`、`工作中`、`已完成` 与 `空闲` 状态，支持按「优先」或「空间」分组查看与搜索过滤。
- **Peek / Keep / Park**：
  - **Peek（临时预览）**：快速浮窗查看并回复某个 Agent，关闭浮窗不影响主布局；
  - **Keep（固定）**：将游离运行中的终端固定到当前布局；
  - **Park（移出布局）**：仅从当前分屏移走，**不会终止后台进程**。

### 3. 自定义启动程序与快捷键

- 启动菜单会自动读取 `~/.config/herdr-app/programs.json`（或环境变量 `HERDR_APP_HOME` 指定目录），支持自定义常用 Agent 启动项。
- 点击右上角设置图标可调整终端字体、字号、行高、滚动速度、通知提醒与键盘快捷键。

### 4. 终端配色与剪贴板

- 自动模式按终端实际背景调整普通文字的最小对比度，浅底用 4.5，深底用 1。旧版保存的数值会保留，包括关闭补偿的 1。需要自动模式时，在外观设置中打开「自动调整文字对比度」。
- 「柔化深色底纹」默认关闭。在浅底且对比度大于 1 时，它只调整部分低饱和度的深色真彩色背景。切换主题时，历史行会用原始颜色重绘。
- 允许程序通过 OSC 52 写入剪贴板后，只有当前可见且聚焦的终端能够写入。后台积压的复制请求会被忽略。

---

## 断开与关闭的区别（安全说明）

dsh-herdr-workbench 严格区分「查看」与「终止」，确保你的长任务安全可控：

| 你的操作                           | 实际效果                                                      |
| ---------------------------------- | ------------------------------------------------------------- |
| **离开页面 / 退出 DSH / 点击断开** | 仅释放本次界面连接，**所有本机与远端终端继续正常运行**        |
| **停用或卸载插件**                 | 仅关闭插件连接与界面，**不会终止任何终端或停止 `herdr-core`** |
| **关闭 Peek 或执行 Park**          | 仅收起浮窗或从当前分屏移走，**不杀进程**                      |
| **关闭 Pane / Tab / Space**        | 每次关闭前都要确认。其他窗格仍在使用的终端会继续运行。        |

---

## 命令行脚本控制（可选）

安装插件后，可使用随包提供的 `herdr-workbench` 命令在脚本中操作已打开的工作台：

```sh
# 列出当前打开的工作台屏幕
HERDR_DSH_TOKEN="<token>" herdr-workbench --url http://127.0.0.1:PORT screens

# 查看状态、新建标签页或分屏
HERDR_DSH_TOKEN="<token>" herdr-workbench --url http://127.0.0.1:PORT --screen <uuid> status
HERDR_DSH_TOKEN="<token>" herdr-workbench --url http://127.0.0.1:PORT --screen <uuid> do tab.new --name Review
HERDR_DSH_TOKEN="<token>" herdr-workbench --url http://127.0.0.1:PORT --screen <uuid> do pane.split:right
```

脚本调用 `pane.close`、`tab.close` 或 `space.close` 时必须传入 `--confirmed true`。请先核对目标，关闭最后一个窗格可能同时关闭标签页和空间。

> 令牌仅通过 `HERDR_DSH_TOKEN` 环境变量或 `--token-stdin` 显式传入，不会读取浏览器存储或系统密钥环。更多细节见 [bundle/README.md](bundle/README.md)。

---

## 常见问题

**Q：打开工作台后为什么没有自动连接？**  
A：为了避免在你尚未确认环境时触碰远端机器，首次打开工作台仅展示欢迎页，需手动点击 **连接现有 core**；建立连接后，同一标签页再次切回会自动接回。

**Q：为什么没有文件树（Files）、Git 面板或换肤？**  
A：工作台聚焦终端与 Agent 编排本身（文件浏览与主题风格由 DeepSeek Harness 宿主统一承载），同时仍完整支持直接将文件或图片粘贴到终端中，以及在终端内正常运行 Git。

**Q：卸载或升级插件前需要注意什么？**  
A：在 DeepSeek Harness「插件」页面即可直接停用或卸载，不会影响正在运行的 `herdr-core` 任务；若你正在本地开发并重新构建了后端代码，先重启一次 DSH 再执行卸载或启用体验最顺畅。

---

> 开发者构建、测试规范与架构约定请参阅 [AGENTS.md](AGENTS.md) 与 [docs/PLAN.md](docs/PLAN.md)。

本地安装 Chrome 后，运行 `npm ci --prefix tests/browser` 安装独立测试依赖，再运行 `node tests/browser/run.mjs` 验证渲染和输入。测试使用模拟终端和剪贴板。

---

## 许可证

本项目基于 [MIT 许可证](LICENSE) 发布。
