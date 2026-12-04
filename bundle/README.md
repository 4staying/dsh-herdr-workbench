# Herdr 工作台 · Herdr workbench

在 DSH 左侧栏打开 **Herdr 工作台**，点击 **连接现有 core** 后才启动官方客户端连接。需要已安装且兼容的 `hc`（generation 1，≥ 0.1.11）与既有 herdr-core。工作台不会安装或替换 core、创建 SSH 守护进程，也不需要聊天 Session。已选择连接的标签页再次打开工作台时会尝试接回。

- 在机器下新建 Space，用 Shell 或 Agent 开始；新 Tab 和分屏继承焦点终端目录。目录与首条任务可以在启动时选择。
- 拖动 Pane 标题交换或分屏；拖动边界调整大小。Peek 只是观看，Keep 固定到布局，Park 移走 Pane 而不终止。**关闭 Pane/Tab/Space 会结束受影响的终端**，最后一个 Tab 提升为关闭 Space，需要确认。
- 启动菜单读取 `~/.config/herdr-app/programs.json`（或 `HERDR_APP_HOME`），可新增/覆盖 Agent；文件损坏时回退随包程序表并在下次打开时重试。
- 设置里可调整终端、通知和键位。机器管理从官方 `hc machine` 反馈结果；移除登记不会停止远端任务。退出 DSH 或点击断开只释放本次查看。
- 自定义构图中的未知 Mod 保留原始数据，但不执行。未包含换肤、Files 树和 Git/Worktree 管理。

离线验证包括分帧、事件、CAS、终端与 Agent 测试；另有一个真实 `spawn` 的假 `hc` 进程夹具走完 hello/事件/attach/doc/run/kill。它们不能代替真实跨客户端接棒、窗口、输入法、系统剪贴板或图形终端对比。详细验收边界见开发项目中的验收记录。

**测试安全**：原版订阅可能转发其他机器的事件。若不能在首次连接前确认测试 core 与路由已隔离，不要点击连接；不要用日常 core 探测来证明隔离。

Built for DSH Desktop >=0.2.2-rc.5. This bundle attaches to your existing Herdr terminals. It does not implement a PTY server. The browser only attaches after you opt in; disconnecting is not killing. See the bundled licenses for upstream layouts, keymaps, assets and terminal libraries.

## 脚本入口

安装后可用 `herdr-workbench`（`dist/herdr-cli.js`）在工作台打开时操作它，与界面共用同一套命令实现：

```sh
herdr-workbench --url http://127.0.0.1:PORT screens
herdr-workbench --screen <uuid> status
herdr-workbench --screen <uuid> do tab.new --name Review
herdr-workbench --screen <uuid> do pane.split:right
```

`--url` 必须是 DSH 的 Web 根地址；`token` 通过 `HERDR_DSH_TOKEN` 或 `--token-stdin` 显式提供。CLI 不会读取 DSH 配置、浏览器存储或密钥环，也不启动守护进程；一次调用只在内存里持有自己的 Peer，结束即释放。多个工作台同时打开时必须用 `--screen` 指定。
