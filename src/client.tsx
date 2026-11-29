import * as React from "react";
import { Workbench } from "./ui/Workbench.tsx";
import { Api } from "./api.ts";
import { TYPERT_REMOTE, ns } from "./contract.ts";
const panel = "herdr-workbench";
const en = {
  name: "Herdr workbench",
  off: "Disconnected",
  online: "Connected",
  connecting: "Connecting…",
  lost: "Reconnecting…",
  commands: "Commands",
  machines: "Machines",
  settings: "Settings",
  connectTitle: "Connect to your terminals",
  connectHint:
    "Attach to the existing herdr-core through the official hc client. Opening this page alone does not contact a machine. Leaving the workbench detaches this view without stopping its terminals.",
  connect: "Connect to core",
  noSpace: "No space on this machine",
  spaceHint:
    "Start a space with a shell or an installed agent. Other clients will see its tabs and splits.",
  newSpace: "New space",
  newTab: "New tab",
  local: "This computer",
  refresh: "Refresh",
  disconnect: "Disconnect",
  newTerminal: "Start a terminal",
  rename: "Rename",
};
const zh: typeof en = {
  name: "Herdr 工作台",
  off: "未连接",
  online: "已连接",
  connecting: "连接中…",
  lost: "等待重连…",
  commands: "命令",
  machines: "机器",
  settings: "设置",
  connectTitle: "接回你的终端",
  connectHint:
    "工作台通过官方 hc 附着到已有的 herdr-core。首次打开不会连接机器；离开工作台只分离这次查看，不会终止终端。",
  connect: "连接现有 core",
  noSpace: "这台机器上还没有 Space",
  spaceHint: "用 Shell 或已安装的 Agent 开始一个 Space。Tab 与分屏会同步给其他客户端。",
  newSpace: "新建 Space",
  newTab: "新建 Tab",
  local: "本机",
  refresh: "刷新",
  disconnect: "断开",
  newTerminal: "启动终端",
  rename: "重命名",
};
class Boundary extends React.Component<
  { children: React.ReactNode; report: (e: unknown) => void },
  { error?: string }
> {
  state: { error?: string } = {};
  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  componentDidCatch(e: unknown) {
    this.props.report(e);
  }
  render() {
    return this.state.error ? (
      <div role="alert" style={{ padding: 16 }}>
        工作台渲染失败：{this.state.error}
        <button onClick={() => this.setState({})}>重试</button>
      </div>
    ) : (
      this.props.children
    );
  }
}
export const inject = ["slots", "locale", "remote"];
export async function apply(ctx: any) {
  const lifetime = new AbortController();
  ctx.effect(() => () => {
    lifetime.abort();
  });
  ctx.effect(() => ctx.locale.register(panel, "en", en));
  ctx.effect(() => ctx.locale.register(panel, "zh", zh));
  const t = ctx.locale.bind(panel);

  // $mount is asynchronous: generated methods exist only after it settles, and
  // the namespace is a traced child service that must be injected, not read
  // off `ctx.remote` directly. $mount already owns an effect on `ctx` that
  // unmounts the contribution on fiber disposal. A reload can briefly overlap
  // the previous generation's disposal, so mounting is retried until aborted.
  let unmount: (() => Promise<void>) | undefined;
  let fault: unknown;
  for (let attempt = 0; attempt < 3 && !unmount && !lifetime.signal.aborted; attempt++) {
    try {
      unmount = await ctx.remote.$mount(TYPERT_REMOTE);
    } catch (e) {
      fault = e;
      if (attempt < 2 && !lifetime.signal.aborted) {
        await new Promise<void>((resolve) => {
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            lifetime.signal.removeEventListener("abort", onAbort);
            resolve();
          }, 400);
          lifetime.signal.addEventListener("abort", onAbort, { once: true });
        });
      }
    }
  }
  if (lifetime.signal.aborted) {
    if (unmount) await unmount().catch(() => {});
    return;
  }

  const mountUi = (scope: any, api: Api) => {
    scope.slots.inject("sidebar.panellist", () =>
      scope.slots.register(
        {
          name: "sidebar.panellist",
          id: panel,
          order: 35,
          label: () => t("name"),
        },
        ({ size }: { size: number }) => (
          <svg
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <rect x="2.5" y="4" width="19" height="16" rx="2" />
            <path d="M15.5 4v16m0-8h6M6 9l3 3-3 3" />
          </svg>
        ),
      ),
    );
    scope.slots.inject("main", () =>
      scope.slots.register({ name: "main", key: panel, locale: panel }, (p: any) => (
        <Boundary
          report={(e) => {
            try {
              console.error("[herdr-workbench] render failed", e);
            } catch {}
          }}
        >
          <Workbench api={api} t={p.t ?? t} />
        </Boundary>
      )),
    );
  };

  if (unmount) {
    try {
      ctx.inject(["remote." + ns], (inner: any) => {
        const api = new Api(() => inner.remote[ns]);
        mountUi(inner, api);
      });
    } catch (e) {
      try {
        console.error("[herdr-workbench] namespace injection failed", e);
      } catch {}
      await unmount().catch(() => {});
    }
  } else {
    const message = fault instanceof Error ? fault.message : String(fault);
    try {
      console.error("[herdr-workbench] Remote mount failed", fault);
    } catch {}
    mountUi(
      ctx,
      new Api(() => {
        throw Error("工作台后端接口挂载失败：" + message);
      }),
    );
  }
}
