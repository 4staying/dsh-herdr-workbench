import * as React from "react";
import programs from "../../_reference/herdr-app/defaults/programs.json" with { type: "json" };
import { parseKeys, type Keymap } from "../model/keymap.ts";
import { commandZh } from "../model/labels.ts";
import { paletteEntries, type PaletteEntry } from "../model/palette.ts";
import type { Prefs } from "../model/prefs.ts";
import { versionCompare } from "../model/version.ts";
import type { Workspace } from "../model/workspace.ts";
import { AgentLauncher } from "../surface/AgentList.tsx";
import type { KnownAgent } from "../surface/contracts.ts";
import { IconCopy, IconPlus, IconRefresh, IconSearch } from "./Icons.tsx";

export { defaults, isMac, cleanPrefs, type Prefs } from "../model/prefs.ts";
export { Modal, Prompt } from "./Modal.tsx";

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const paletteGroupZh: Record<string, string> = {
  App: "应用",
  Space: "空间",
  Tab: "标签页",
  Pane: "窗格",
  Terminal: "终端",
  Agent: "代理",
  Layout: "布局",
  Other: "其他",
};

export function Launcher({
  w,
  kind,
  close,
}: {
  w: Workspace;
  kind: "space" | "tab" | "right" | "down";
  close: () => void;
}) {
  const m = w.machine;
  const [agents, set] = React.useState<KnownAgent[]>([]),
    [loading, load] = React.useState(true),
    [error, fail] = React.useState("");
  React.useEffect(() => {
    let active = true;
    const bundled = Object.entries(programs.programs).flatMap(([key, p]) =>
      "run" in p ? [{ key, name: p.name, run: p.run }] : [],
    );
    load(true);
    fail("");
    (
      w.api.call("programs", {}) as Promise<{
        agents?: { key: string; name: string; run: string[] }[];
      }>
    )
      .then(
        (value) => (Array.isArray(value?.agents) && value.agents.length ? value.agents : bundled),
        () => bundled,
      )
      .then((choices) =>
        w.api
          .call("installedAgents", {
            machine: m,
            commands: [...new Set(choices.map((v) => v.run[0]).filter(Boolean))],
          })
          .then(
            (ids) => {
              if (active)
                set(
                  choices.map((a) => ({
                    ...a,
                    installed: ids.includes(a.run[0]),
                  })),
                );
            },
            (e) => active && fail(errText(e)),
          ),
      )
      .finally(() => active && load(false));
    return () => {
      active = false;
    };
  }, [w, m]);
  const folder =
    w.cwd(
      w.selection.p?.content?.terminal
        ? (m ? m + "/" : "") + w.selection.p.content.terminal
        : undefined,
    ) || w.selection.s?.folder;
  const folders = async (machine: string | null, path: string) => {
    const dirs: string[] = await w.api.call("folders", {
      machine: machine ?? "",
      path,
    });
    const first = dirs[0];
    const cwd = first
      ? first.replace(/[/\\][^/\\]+$/, "") || (first.startsWith("/") ? "/" : first)
      : path || "~";
    return {
      cwd,
      parent: cwd.replace(/[/\\][^/\\]+[/\\]?$/, "") || "/",
      folders: dirs.map((p) => ({ path: p, name: p.split(/[/\\]/).at(-1)! })),
    };
  };
  return (
    <AgentLauncher
      {...{
        machine: m || null,
        agents,
        loading,
        error,
        folders,
        defaultFolder: folder,
        onCancel: close,
        onLaunch: async (r: object) => {
          await w.launch(kind, r, m);
          close();
        },
      }}
    />
  );
}

export function Palette({
  run,
  keys,
}: {
  run: (c: string, a: Record<string, unknown>) => Promise<any>;
  keys: Keymap;
}) {
  const [q, setQ] = React.useState(""),
    [selected, S] = React.useState(""),
    [form, F] = React.useState<string | null>(null),
    [values, V] = React.useState<Record<string, string>>({}),
    [advanced, A] = React.useState("{}"),
    [err, E] = React.useState(""),
    [recent, R] = React.useState<string[]>(() => {
      try {
        const value = JSON.parse(localStorage.getItem("herdr.palette.recent") ?? "[]");
        return Array.isArray(value) ? value.filter((x) => typeof x === "string").slice(0, 20) : [];
      } catch {
        return [];
      }
    });
  const results = paletteEntries(recent, q, keys);
  const rows = [...results.recent, ...results.groups.flatMap((g) => g.entries)];
  const remember = (command: string) => {
    const next = [command, ...recent.filter((x) => x !== command)].slice(0, 20);
    R(next);
    try {
      localStorage.setItem("herdr.palette.recent", JSON.stringify(next));
    } catch {}
  };
  const execute = async (entry: PaletteEntry, args: Record<string, unknown>) => {
    E("");
    try {
      await run(entry.command, args);
      remember(entry.command);
      F(null);
    } catch (e) {
      E(errText(e));
    }
  };
  const choose = (entry: PaletteEntry) => {
    S(entry.command);
    if (!entry.required.length) return void execute(entry, {});
    V(Object.fromEntries(entry.required.map((name) => [name, ""])));
    A("{}");
    F(entry.command);
  };
  const current = form ? (rows.find((e) => e.command === form) ?? null) : null;
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!current) return;
    let extra: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(advanced || "{}");
      if (!parsed || Array.isArray(parsed) || typeof parsed !== "object")
        throw Error("Expected a JSON object");
      extra = parsed;
    } catch (error) {
      E(String(error));
      return;
    }
    const args: Record<string, unknown> = { ...extra };
    for (const name of current.required) {
      const value = (values[name] ?? "").trim();
      if (!value) {
        E(`Missing ${name}`);
        return;
      }
      args[name] = value;
    }
    void execute(current, args);
  };
  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!rows.length) return;
      const at = rows.findIndex((x) => x.command === selected);
      const next = at < 0 ? 0 : (at + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
      S(rows[next]!.command);
      queueMicrotask(() =>
        document
          .querySelector(`[data-palette="${CSS.escape(rows[next]!.command)}"]`)
          ?.scrollIntoView({ block: "nearest" }),
      );
    } else if (e.key === "Enter") {
      if (!selected) return;
      const entry = rows.find((x) => x.command === selected);
      if (entry) {
        e.preventDefault();
        choose(entry);
      }
    }
  };
  const row = (entry: PaletteEntry, group?: string) => (
    <button
      key={entry.command}
      data-palette={entry.command}
      className="hd-list-item"
      aria-pressed={selected === entry.command}
      onClick={() => choose(entry)}
    >
      <strong>{commandZh[entry.command] ?? entry.title}</strong>
      <small className="hd-mono-muted">{entry.command}</small>
      {entry.hint && <kbd>{entry.hint}</kbd>}
      {group && <small className="hd-muted">{group}</small>}
    </button>
  );
  return (
    <div className="hd-stack">
      <div className="hd-search-box hd-search-lg">
        <IconSearch size={15} className="hd-search-icon" />
        <input
          type="search"
          autoFocus
          aria-label="搜索命令"
          placeholder="搜索命令…"
          value={q}
          onKeyDown={onKey}
          onChange={(e) => {
            setQ(e.target.value);
            S("");
          }}
        />
      </div>
      {form && current ? (
        <form className="hd-stack" onSubmit={submit}>
          <div className="hd-section-head">
            <h3>{commandZh[current.command] ?? current.title}</h3>
            <code className="hd-mono-tag">{current.command}</code>
          </div>
          <p className="hd-desc">{current.about}</p>
          {current.required.map((name) => (
            <label key={name} className="hd-field">
              <span>{name}</span>
              <input
                autoFocus={name === current.required[0]}
                value={values[name] ?? ""}
                onChange={(e) => V({ ...values, [name]: e.target.value })}
              />
            </label>
          ))}
          {current.args.some((name) => !current.required.includes(name)) && (
            <details className="hd-details">
              <summary>可选参数（JSON）</summary>
              <textarea rows={5} value={advanced} onChange={(e) => A(e.target.value)} />
            </details>
          )}
          <footer className="hd-dialog-footer">
            <button type="button" onClick={() => F(null)}>
              返回
            </button>
            <button className="hd-primary">运行</button>
          </footer>
        </form>
      ) : (
        <div className="hd-scroll-list" role="listbox" aria-label="命令">
          {!rows.length && <p className="hd-empty-inline">没有匹配项。</p>}
          {results.recent.length > 0 && (
            <section className="hd-list-group">
              <h4>最近使用</h4>
              {results.recent.map((entry) => row(entry))}
            </section>
          )}
          {results.groups.map((group) => (
            <section key={group.name} className="hd-list-group">
              <h4>{paletteGroupZh[group.name] ?? group.name}</h4>
              {group.entries.map((entry) => row(entry))}
            </section>
          ))}
        </div>
      )}
      {err && (
        <p className="hd-inline-error" role="alert">
          {err}
        </p>
      )}
    </div>
  );
}

export function Machines({
  w,
  ask,
}: {
  w: Workspace;
  ask: (q: string, v?: string) => Promise<string | null>;
}) {
  const [target, T] = React.useState(""),
    [out, report] = React.useState(""),
    [busy, B] = React.useState(false),
    [hosts, H] = React.useState<string[]>([]);
  React.useEffect(() => {
    let active = true;
    void w.api.call("sshHosts", {} as any).then(
      (rows: { alias: string }[]) => active && H(rows.map((r) => r.alias)),
      () => {},
    );
    return () => {
      active = false;
    };
  }, [w]);
  const run = async (fn: () => Promise<any>, msg: string | ((r: any) => string)) => {
    if (busy) return;
    B(true);
    report("处理中…");
    try {
      const result = await fn();
      await w.refreshMachines();
      report(typeof msg === "function" ? msg(result) : msg);
    } catch (e) {
      report(errText(e));
    } finally {
      B(false);
    }
  };
  const older = (version?: string) => {
    try {
      return !!version && !!w.hello?.version && versionCompare(version, w.hello.version) < 0;
    } catch {
      return false;
    }
  };
  return (
    <div className="hd-stack">
      <p className="hd-desc">机器由官方 hc 登记。断开或移除机器不会终止远端任务。</p>
      <form
        className="hd-add-machine"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() => w.api.call("machineAdd", { target: target.trim() }), `已添加 ${target}`);
        }}
      >
        <div className="hd-field">
          <label htmlFor="hd-ssh-target">添加远端机器（SSH 目标）</label>
          <div className="hd-input-row">
            <input
              id="hd-ssh-target"
              list="hd-ssh"
              required
              placeholder="user@host 或 SSH 别名"
              value={target}
              onChange={(e) => T(e.target.value)}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void w.api.call("sshHosts" as any, {}).then(
                  (rows) => {
                    H(rows.map((r: any) => r.alias));
                    report(`已读取 ${rows.length} 个 SSH 别名`);
                  },
                  (e) => report(errText(e)),
                )
              }
            >
              读取别名
            </button>
            <button className="hd-primary" disabled={busy}>
              <IconPlus size={13} />
              <span>添加</span>
            </button>
          </div>
        </div>
        <datalist id="hd-ssh">
          {hosts.map((h) => (
            <option key={h}>{h}</option>
          ))}
        </datalist>
      </form>
      <div className="hd-section-bar">
        <span>已登记机器（{w.machines.length}）</span>
        <button
          className="hd-ghost hd-btn-sm"
          disabled={busy}
          onClick={() => void run(async () => {}, "列表已刷新")}
        >
          <IconRefresh size={12} />
          <span>刷新</span>
        </button>
      </div>
      {!w.machines.length && <div className="hd-empty-inline">暂未登记远端机器。</div>}
      <div className="hd-machine-list">
        {w.machines.map((m) => (
          <article key={m.name} className="hd-machine-card">
            <div className="hd-machine-card-head">
              <div className="hd-machine-card-title">
                <span className="hd-machine-dot" data-state={m.state} aria-hidden="true" />
                <b>{m.name}</b>
                <span className="hd-badge" data-state={m.state}>
                  {(
                    { connected: "已连接", needs_login: "需要登录", offline: "离线" } as Record<
                      string,
                      string
                    >
                  )[m.state] ?? m.state}
                </span>
              </div>
              <small className="hd-mono-muted">
                {m.target} · hc {m.version || "?"}
              </small>
            </div>
            {m.loginCommand && (
              <div className="hd-cmd-row">
                <code>{m.loginCommand}</code>
                <button
                  className="hd-btn-sm"
                  onClick={() =>
                    void navigator.clipboard.writeText(m.loginCommand).then(
                      () => report("已复制登录指令"),
                      (e) => report(errText(e)),
                    )
                  }
                >
                  <IconCopy size={12} />
                  <span>复制登录指令</span>
                </button>
              </div>
            )}
            {m.keeps_running_after_logout === false && (
              <div className="hd-warn-box">
                <span>此机在登出后可能停止进程。请管理员执行：</span>
                <div className="hd-cmd-row">
                  <code>sudo loginctl enable-linger -- {m.user || m.target || "<用户>"}</code>
                  <button
                    className="hd-btn-sm"
                    onClick={() =>
                      void navigator.clipboard
                        .writeText(
                          `sudo loginctl enable-linger -- ${m.user || m.target || "<用户>"}`,
                        )
                        .then(
                          () => report("已复制 linger 指令"),
                          (e) => report(errText(e)),
                        )
                    }
                  >
                    <IconCopy size={12} />
                    <span>复制</span>
                  </button>
                </div>
              </div>
            )}
            <div className="hd-machine-actions">
              <button
                disabled={busy}
                onClick={async () => {
                  const name = await ask(`重命名 ${m.name}。旧名称的地址将失效。`, m.name);
                  if (name?.trim() && name !== m.name)
                    void run(
                      () =>
                        w.api.call("machineRename", {
                          machine: m.name,
                          name: name.trim(),
                        }),
                      `已重命名为 ${name}`,
                    );
                }}
              >
                重命名
              </button>
              {older(m.version) && (
                <button
                  disabled={busy}
                  onClick={() =>
                    void run(
                      () => w.api.call("machineUpdate", { machine: m.name }),
                      (r) =>
                        `已更新 ${m.name}${r?.version ? ` 到 hc ${r.version}` : ""}；终端继续运行。`,
                    )
                  }
                >
                  更新 core
                </button>
              )}
              {m.canRepair && (
                <button
                  disabled={busy}
                  onClick={async () => {
                    if ((await ask(`重新配对 ${m.name} (${m.target}) 的新身份？`)) !== null)
                      void run(
                        () => w.api.call("machineRepair" as any, { machine: m.name }),
                        "已重新配对",
                      );
                  }}
                >
                  重新配对
                </button>
              )}
              <button
                className="hd-danger-ghost"
                disabled={busy}
                onClick={async () => {
                  if ((await ask(`移除 ${m.name}？终端仍在远端运行。`)) !== null)
                    void run(
                      () => w.api.call("machineRemove", { machine: m.name }),
                      `已移除 ${m.name}；远端终端仍运行`,
                    );
                }}
              >
                移除
              </button>
            </div>
          </article>
        ))}
      </div>
      {out && (
        <p className="hd-status-note" role="status">
          {out}
        </p>
      )}
    </div>
  );
}

function ToggleRow({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="hd-toggle-row">
      <span>{label}</span>
      <span className="hd-switch">
        <input
          type="checkbox"
          role="switch"
          aria-checked={checked}
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span className="hd-switch-track" aria-hidden="true" />
      </span>
    </label>
  );
}

export function Settings({
  prefs,
  set,
  section,
}: {
  prefs: Prefs;
  set: (p: Prefs) => void;
  section?: string;
}) {
  const initial =
    section === "alerts" || section === "keyboard" || section === "privacy" ? section : "look";
  const [tab, T] = React.useState<"look" | "alerts" | "keyboard" | "privacy">(initial),
    [keys, K] = React.useState(JSON.stringify(prefs.keys, null, 2)),
    [err, E] = React.useState("");
  const change = (v: Partial<Prefs>) => set({ ...prefs, ...v });

  const look = (
    <div className="hd-settings-pane">
      <label className="hd-field">
        <span>终端字体</span>
        <input
          value={prefs.fontFamily ?? ""}
          placeholder="等宽字体，如 SF Mono, JetBrains Mono"
          onChange={(e) => change({ fontFamily: e.target.value })}
        />
      </label>
      <div className="hd-slider-grid">
        {(
          [
            ["fontSize", "字号", 8, 40, 1],
            ["lineHeight", "行高", 1, 2, 0.1],
            ["minimumContrastRatio", "最小对比度", 1, 21, 0.1],
            ["zoom", "界面缩放", 0.5, 3, 0.1],
            ["fontWeight", "常规字重", 300, 900, 100],
            ["fontWeightBold", "粗体字重", 300, 900, 100],
            ["scrollSpeed", "滚动速度", 0.1, 5, 0.1],
            ["cellWidth", "字符宽度", 0.8, 2, 0.05],
          ] as const
        ).map(([k, label, min, max, step]) => (
          <label key={k} className="hd-slider-row">
            <div className="hd-slider-head">
              <span>{label}</span>
              <span className="hd-slider-val">{prefs[k]}</span>
            </div>
            <input
              type="range"
              min={min}
              max={max}
              step={step}
              value={prefs[k]}
              onChange={(e) => change({ [k]: +e.target.value })}
            />
          </label>
        ))}
      </div>
      <div className="hd-card-group">
        <ToggleRow
          label="显示窗格滚动条"
          checked={!!prefs.paneScrollbars}
          onChange={(v) => change({ paneScrollbars: v })}
        />
      </div>
    </div>
  );

  const alerts = (
    <div className="hd-settings-pane">
      <div className="hd-card-group">
        {(
          [
            ["copyOnSelect", "选中即复制"],
            ["clipboardWrite", "允许程序写入剪贴板（OSC 52）"],
            ["sounds", "代理完成 / 阻塞提示音"],
            ["alerts", "系统桌面通知"],
          ] as const
        ).map(([k, label]) => (
          <ToggleRow
            key={k}
            label={label}
            checked={!!prefs[k]}
            onChange={async (yes) => {
              if (
                k === "alerts" &&
                yes &&
                (!("Notification" in window) ||
                  (await Notification.requestPermission()) !== "granted")
              ) {
                E("系统未允许通知");
                return;
              }
              E("");
              change({ [k]: yes });
            }}
          />
        ))}
      </div>
    </div>
  );

  const keyboard = (
    <div className="hd-settings-pane">
      <div className="hd-card-group">
        <ToggleRow
          label="Option 作为 Alt（macOptionIsMeta）"
          checked={!!prefs.macOptionIsMeta}
          onChange={(v) => change({ macOptionIsMeta: v })}
        />
      </div>
      <details className="hd-details" open>
        <summary>自定义快捷键（JSON）</summary>
        <div className="hd-stack-sm">
          <textarea rows={10} value={keys} onChange={(e) => K(e.target.value)} />
          <div className="hd-row-end">
            <button
              className="hd-primary"
              onClick={() => {
                try {
                  change({ keys: parseKeys(keys) });
                  E("快捷键已应用");
                } catch (e) {
                  E(errText(e));
                }
              }}
            >
              应用快捷键
            </button>
          </div>
        </div>
      </details>
    </div>
  );

  const privacy = (
    <div className="hd-settings-pane">
      <div className="hd-info-card">
        <strong>本插件不收集遥测，也不读取终端正文</strong>
        <ul>
          <li>
            终端字节只在浏览器与 core 之间通过本次查看的双向流传输；不写入聊天记录或服务端日志。
          </li>
          <li>
            布局、键位、缩放与已读状态保存在本浏览器的
            localStorage/sessionStorage，随清除站点数据删除。
          </li>
          <li>反馈面板只在本机生成草稿；源码构建不会发送到 telemetry。</li>
          <li>CLI（如果使用）只接受显式 URL 与 token，不读取浏览器存储或密钥环。</li>
          <li>无遥测、无安装 ID、无后台守护进程。</li>
        </ul>
      </div>
    </div>
  );

  return (
    <div className="hd-settings">
      <nav className="hd-underline-tabs" role="tablist" aria-label="设置分区">
        {(["look", "alerts", "keyboard", "privacy"] as const).map((name) => (
          <button key={name} role="tab" aria-selected={tab === name} onClick={() => T(name)}>
            {
              {
                look: "外观",
                alerts: "提醒与剪贴板",
                keyboard: "键位",
                privacy: "隐私",
              }[name]
            }
          </button>
        ))}
      </nav>
      {tab === "look" ? look : tab === "alerts" ? alerts : tab === "keyboard" ? keyboard : privacy}
      {err && (
        <p className="hd-status-note" role="status">
          {err}
        </p>
      )}
    </div>
  );
}

export function Updates({ w, auto = false }: { w: Workspace; auto?: boolean }) {
  const [state, S] = React.useState<any>(),
    [err, E] = React.useState(""),
    [busy, B] = React.useState(false),
    started = React.useRef(false);
  const go = async (update = false) => {
    if (busy) return;
    B(true);
    try {
      if (update) await w.api.call("coreUpdate", {});
      S(await w.api.call("checkCoreUpdate" as any, {}));
      E("");
    } catch (e) {
      E(errText(e));
    } finally {
      B(false);
    }
  };
  React.useEffect(() => {
    if (!auto || started.current) return;
    started.current = true;
    void go();
  }, []);
  return (
    <div className="hd-stack">
      <div className="hd-info-card">
        <div className="hd-section-bar">
          <strong>Herdr core · {state?.version || w.hello?.version || "—"}</strong>
          <button disabled={busy} onClick={() => void go()}>
            <IconRefresh size={12} />
            <span>{busy ? "检查中…" : "检查更新"}</span>
          </button>
        </div>
        {state && (
          <div className="hd-update-result">
            <p className="hd-desc">
              {state.ready
                ? `可更新到 ${state.latest}`
                : `当前已是最新（${state.version}，已检查 ${state.latest}）`}
            </p>
            {state.managed ? (
              <p className="hd-desc">
                请用 <code>{state.managed}</code> 更新。
              </p>
            ) : (
              state.ready && (
                <button className="hd-primary" disabled={busy} onClick={() => void go(true)}>
                  更新 core（保留运行终端）
                </button>
              )
            )}
          </div>
        )}
      </div>
      <p className="hd-desc">工作台 bundle 的更新和启停在 DSH「插件」中管理。</p>
      {err && (
        <p className="hd-inline-error" role="alert">
          {err}
        </p>
      )}
    </div>
  );
}
