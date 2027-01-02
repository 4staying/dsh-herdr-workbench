# Herdr Workbench — Standalone Web

独立的 **Herdr Workbench** 网页版压缩包（**无需安装依赖、无需构建、脱离 DeepSeek Harness 独立运行**），专为**堡垒机 + 可信隧道**及跨国高延迟（2s–10s RTT + 抖动）场景优化。

> Standalone, zero-install web build of **Herdr Workbench** (no DSH required, no `npm install` required). Built for bastion hosts, trusted tunnels, and high-latency (2s–10s RTT + jitter) cross-border links.

---

## 环境要求 / Prerequisites

- **Node.js `>= 22`**（推荐 22 LTS 或 24）
- 本机已安装兼容的 Herdr CLI `hc`（generation 1，版本 ≥ `0.1.11`）及运行中的 `herdr-core`

---

## 快速启动 / Quick Start

```sh
# 1. 解压 / Extract
tar -xzf dsh-herdr-workbench-web-v*.tar.gz
cd dsh-herdr-workbench-web-v*

# 2. 启动（默认仅监听 127.0.0.1:8787，未传 token 时自动生成随机 token 并打印快捷登录链接）
node server.js
# 或 / or:
npm start
```

如需固定 Token 或调整监听地址/端口：

```sh
HERDR_WEB_TOKEN="your-secret-token" node server.js --host 127.0.0.1 --port 8787
```

然后通过你现有的 SSH 端口转发 / 堡垒机 / 可信隧道把 `127.0.0.1:8787` 转发出去即可访问。

> 首次打开页面可用启动时打印的 `#token=...` 链接一键登录（前端会自动从地址栏擦除 hash），或在登录框输入 Token。登录后签发 **30 天有效** 的 `HttpOnly; SameSite=Lax` Cookie，网络抖动、`502`/`504` 或超时都不会踢出登录。

---

## 常用参数 / Options

查看全部参数：`node server.js --help`

| 参数                     | 环境变量              | 默认值            | 说明                                                  |
| ------------------------ | --------------------- | ----------------- | ----------------------------------------------------- |
| `--host <addr>`          | `HERDR_WEB_HOST`      | `127.0.0.1`       | 监听地址                                              |
| `--port <num>`           | `HERDR_WEB_PORT`      | `8787`            | 监听端口                                              |
| `--base-path <prefix>`   | `HERDR_WEB_BASE_PATH` | 自动兼容          | 可选子路径前缀（如 `/proxy/48698`）                   |
| `--token <secret>`       | `HERDR_WEB_TOKEN`     | 启动随机生成      | 访问 Token                                            |
| `--hc-path <path>`       | `HERDR_WEB_HC_PATH`   | 自动发现          | 显式指定 `hc` 可执行文件路径                          |
| `--grace-ms <ms>`        | —                     | `300000` (5min)   | 断连后保留终端会话与续传缓冲的时长                    |
| `--rpc-timeout-ms <ms>`  | —                     | `60000` (60s)     | RPC 超时阈值                                          |
| `--keepalive-ms <ms>`    | —                     | `15000` (15s)     | WS 保活心跳间隔（可调小以穿透代理空闲超时）           |
| `--dead-timeout-ms <ms>` | —                     | `90000` (90s)     | 连续无任何入站帧才判定断链的阈值                      |
| `--buffer-bytes <bytes>` | —                     | `1048576` (1 MiB) | 单终端断线续传环形缓冲上限                            |
| `--history-lines <n>`    | —                     | `500`             | 缓冲溢出单终端重连时拉取的历史行数                    |
| `--no-compress`          | —                     | 关闭              | 禁用 WS `permessage-deflate`（默认对 ≥ 1 KiB 帧压缩） |
| `--strict-origin`        | —                     | 关闭              | 严格校验 `Origin` 头（堡垒机/反代改写头时保持关闭）   |
| `--allow-local-links`    | —                     | 关闭              | 是否允许在服务端宿主机打开本地文件链接                |

---

## 安全与高延迟说明 / Safety & High-Latency Notes

- **不杀终端**：关闭网页、断网、超时、退出登录或停止 `node server.js`，都**不会**终止 `herdr-core` 中的任何终端。
- **三态健康提示**：
  - `在线`（绿）：链路正常，显示实时 RTT；
  - `高延迟`（黄）：RTT ≥ 2s 或 15s 暂无新数据，**不断链、不重载、可继续输入**；
  - `重连中`（橙）：真正断开或 90s 无任何入站帧，后台退避重连并在恢复后通过 `seq` 无缝续传，**不清屏、不重载整页**。
- **后台静默与公平调度**：切到后台的标签页会暂停跨国字节推送；多窗格分屏并发输出时按通道轮询发送，避免单个刷屏窗格饿死其他窗格。
- **短窗聚合与轻量压缩**：闲置首包 0ms 直发保证跟手，连续流式输出在 `16ms`/`64 KiB` 内聚合打包，并对 ≥ 1 KiB 帧启用 `permessage-deflate`（可用 `--no-compress` 关闭）。
- **溢出自动恢复**：某终端长时间断开导致缓冲轮转时，仅对该终端清屏并自动重连（无需手动点击，不影响其他终端）。
- **等待回显提示**：高延迟下敲击按键超过 1.5s 尚未收到输出时，顶栏状态胶囊会提示 `等待回显 · 2.4s`，方便确认按键已发出。
- **子路径端口转发兼容**：前端资源、API（`api/*`）与 WebSocket（`ws`）全部按相对路径动态解析，无论是剥离前缀还是原样透传子路径的堡垒机/反向代理（如 `https://<bastion>/.../48698/`）均可直接工作；同时静默响应 `OPTIONS` 与代理注入的 `POST .../rum` 探针请求。
