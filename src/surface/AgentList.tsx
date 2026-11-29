import * as React from "react";
import type {
  AgentAction,
  AgentActionHandler,
  KnownAgent,
  LaunchRequest,
  SurfaceTerminal,
} from "./contracts";
import {
  advanceAgents,
  agentGroups,
  makeLaunch,
  statusOf,
  terminalTitle,
  turnOf,
  type AgentNotice,
  type AgentNode,
  type Tracked,
} from "./agents";
import {
  IconChevronDown,
  IconChevronRight,
  IconChevronUp,
  IconMore,
  IconClose,
  IconFolder,
  IconSearch,
  IconSpinner,
  IconPin,
  IconTerminal,
} from "../ui/Icons.tsx";

const EMPTY: readonly string[] = [];
const stateName = { working: "工作中", blocked: "需要你", done: "完成", idle: "空闲" } as const;
const shortSpace = (name?: string | null) => {
  if (!name) return "";
  const trimmed = name.replace(/[/\\]+$/, "");
  if (!trimmed) return "/";
  const parts = trimmed.split(/[/\\]/);
  return parts.at(-1) || trimmed;
};
const groupName = (g: { id: string; label: string }) =>
  g.id === "pinned"
    ? "置顶"
    : g.id.startsWith("priority:")
      ? (({ 1: "空闲", 2: "工作中", 3: "完成", 4: "需要你" } as Record<string, string>)[
          g.id.slice(9)
        ] ?? g.label)
      : shortSpace(g.label);

export interface AgentListProps {
  terminals: readonly SurfaceTerminal[];
  viewed?: readonly string[];
  focused?: string | null;
  onAction: AgentActionHandler;
  onSeen?(address: string, turn: number): void | Promise<unknown>;
  onNotice?(notice: AgentNotice): void;
  onOrder?(addresses: string[]): void;
  /** Supply from a workbench-level useAgentActivity if this list may be hidden. */
  tracked?: ReadonlyMap<string, Tracked>;
}

export function useAgentActivity({
  terminals,
  viewed = EMPTY,
  onSeen,
  onNotice,
  onError,
  disabled = false,
}: {
  terminals: readonly SurfaceTerminal[];
  viewed?: readonly string[];
  onSeen?: AgentListProps["onSeen"];
  onNotice?: AgentListProps["onNotice"];
  onError?(error: unknown): void;
  disabled?: boolean;
}) {
  const latest = React.useRef({ onSeen, onNotice, onError });
  latest.current = { onSeen, onNotice, onError };
  const [tracked, setTracked] = React.useState(new Map<string, Tracked>()),
    prior = React.useRef(tracked);
  React.useEffect(() => {
    if (disabled) {
      prior.current = new Map();
      return;
    }
    const { next, writes, notices } = advanceAgents(
      prior.current,
      terminals,
      new Set(viewed),
      Date.now(),
    );
    if (
      next.size !== prior.current.size ||
      [...next].some(([id, t]) => {
        const p = prior.current.get(id);
        return (
          !p ||
          p.word !== t.word ||
          p.seen !== t.seen ||
          p.marked !== t.marked ||
          p.changed !== t.changed
        );
      })
    ) {
      prior.current = next;
      setTracked(next);
    }
    for (const w of writes)
      void Promise.resolve()
        .then(() => latest.current.onSeen?.(w.address, w.turn))
        .catch((e) => {
          const current = prior.current.get(w.address);
          if (current?.marked === w.turn)
            prior.current = new Map(prior.current).set(w.address, {
              ...current,
              marked: undefined,
            });
          latest.current.onError?.(e);
        });
    for (const n of notices) latest.current.onNotice?.(n);
  }, [terminals, viewed, disabled]);
  return tracked;
}

function StatusGlyph({
  status,
  compact,
}: {
  status?: "working" | "blocked" | "done" | "idle";
  compact?: boolean;
}) {
  if (!status) return null;
  if (status === "working") {
    return (
      <span
        className="hd-agent-badge-working"
        title={stateName.working}
        aria-label={stateName.working}
      >
        <IconSpinner size={12} />
      </span>
    );
  }
  if (status === "blocked") {
    return (
      <span
        className={`hd-status-pill hd-status-blocked${compact ? " hd-compact" : ""}`}
        title={stateName.blocked}
      >
        {compact ? "!" : stateName.blocked}
      </span>
    );
  }
  return (
    <span
      className="hd-agent-dot"
      data-status={status}
      title={stateName[status]}
      aria-label={stateName[status]}
    />
  );
}

export const AgentList = React.memo(function AgentList(props: AgentListProps) {
  const { terminals, viewed = EMPTY } = props;
  const [sort, setSort] = React.useState<"grouped" | "priority">(() => {
    try {
      return localStorage.getItem("herdr.surface.agent-sort") === "grouped"
        ? "grouped"
        : "priority";
    } catch {
      return "priority";
    }
  });
  const [query, setQuery] = React.useState(""),
    [searching, setSearching] = React.useState(false),
    [collapsedSection, setCollapsedSection] = React.useState(false),
    [folded, setFolded] = React.useState(new Set<string>());
  const searchInput = React.useRef<HTMLInputElement>(null);
  const [error, setError] = React.useState(""),
    [notice, setNotice] = React.useState<AgentNotice | null>(null);
  const latest = React.useRef(props);
  latest.current = props;
  const internal = useAgentActivity({
    terminals,
    viewed,
    onSeen: props.onSeen,
    onNotice:
      props.onNotice ??
      ((n) => {
        if (n.toast) setNotice(n);
      }),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    disabled: !!props.tracked,
  });
  const tracked = props.tracked ?? internal;
  const baseGroups = React.useMemo(
    () => agentGroups(terminals, tracked, sort),
    [terminals, tracked, sort],
  );
  const groups = React.useMemo(
    () => (query ? agentGroups(terminals, tracked, sort, query) : baseGroups),
    [terminals, tracked, sort, query, baseGroups],
  );
  const order = React.useMemo(
    () => JSON.stringify(baseGroups.flatMap((g) => g.roots.map((r) => r.term.address))),
    [baseGroups],
  );
  React.useEffect(() => {
    latest.current.onOrder?.(JSON.parse(order) as string[]);
  }, [order]);
  const toggle = (id: string) =>
    setFolded((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const changeSort = (s: "grouped" | "priority") => {
    setSort(s);
    try {
      localStorage.setItem("herdr.surface.agent-sort", s);
    } catch {}
  };

  function action(kind: AgentAction, t: SurfaceTerminal) {
    setError("");
    void Promise.resolve()
      .then(() => props.onAction(kind, t.address))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }

  function row(n: AgentNode, childCount: number, key: string, inPrioritySection: boolean) {
    const t = n.term,
      pin = !!t.labels?.["herdr.pinned"];
    const slash = t.address.indexOf("/");
    const machine = slash >= 0 ? t.address.slice(0, slash) : null;
    const localId = slash >= 0 ? t.address.slice(slash + 1) : t.address;
    const isFocused = props.focused === t.address;
    const spaceLabel = shortSpace(t.spaceName);
    const titleLabel = terminalTitle(t);
    const progName = t.program?.name || "";
    const hasDistinctTitle =
      !!titleLabel &&
      titleLabel !== t.address &&
      titleLabel !== localId &&
      titleLabel !== progName &&
      titleLabel !== spaceLabel;
    const primaryText =
      sort === "grouped"
        ? titleLabel || progName || localId
        : hasDistinctTitle
          ? titleLabel
          : spaceLabel || titleLabel || localId;
    const metaParts: string[] = [];
    if (sort === "priority" && hasDistinctTitle && spaceLabel) metaParts.push(spaceLabel);
    if (progName && progName !== primaryText) metaParts.push(progName);
    metaParts.push(localId);
    if (machine) metaParts.push(machine);
    return (
      <div
        key={key}
        className="hd-agent-row"
        data-depth={n.depth}
        data-active={isFocused ? "true" : undefined}
        data-idle={n.status === "idle" && !isFocused ? "true" : undefined}
        style={n.depth ? { paddingInlineStart: 10 + Math.min(24, n.depth * 14) } : undefined}
      >
        {n.depth > 0 && <span className="hd-agent-branch" aria-hidden="true" />}
        {!!childCount && (
          <button
            type="button"
            className="hd-agent-fold"
            aria-expanded={!folded.has(key)}
            title={`${childCount} 个子代理`}
            aria-label={folded.has(key) ? "展开子代理" : "收起子代理"}
            onClick={() => toggle(key)}
          >
            {folded.has(key) ? <IconChevronRight size={11} /> : <IconChevronDown size={11} />}
          </button>
        )}
        {n.depth === 0 && (
          <span className="hd-agent-icon" aria-hidden="true">
            <IconTerminal size={14} />
          </span>
        )}
        <button
          type="button"
          className="hd-agent-main"
          title={`${primaryText} · ${metaParts.join(" · ")}`}
          aria-current={isFocused ? "true" : undefined}
          onClick={() => action(t.pane ? "focus" : "peek", t)}
        >
          <span className="hd-agent-title">
            <span className="hd-agent-name">{primaryText}</span>
            {pin && <IconPin size={11} className="hd-agent-pin-mark" />}
          </span>
          <span className="hd-agent-meta">
            <span className="hd-agent-meta-text">{metaParts.join(" · ")}</span>
          </span>
        </button>
        <StatusGlyph status={n.status} compact={inPrioritySection && !pin} />
        <details className="hd-agent-menu">
          <summary aria-label={`${t.address} 的代理操作`} title="代理操作">
            <IconMore size={13} />
          </summary>
          <div onClick={(e) => e.currentTarget.parentElement?.removeAttribute("open")}>
            <button onClick={() => action("peek", t)}>预览</button>
            <button onClick={() => action(pin ? "unpin" : "pin", t)}>
              {pin ? "取消置顶" : "置顶"}
            </button>
            {!!turnOf(t) && <button onClick={() => action("unread", t)}>标为未读</button>}
            {t.pane ? (
              <button onClick={() => action("park", t)}>收起到侧栏</button>
            ) : (
              <>
                <button onClick={() => action("keep", t)}>并到标签页</button>
                <button onClick={() => action("keep-right", t)}>并到右侧</button>
                <button onClick={() => action("keep-down", t)}>并到下方</button>
              </>
            )}
            {t.parent && (
              <button
                onClick={() =>
                  action(terminals.find((p) => p.address === t.parent)?.pane ? "focus" : "peek", {
                    address: t.parent!,
                  })
                }
              >
                打开父代理
              </button>
            )}
          </div>
        </details>
      </div>
    );
  }

  const totalCount = baseGroups.reduce((n, g) => n + g.roots.length, 0);

  return (
    <section
      aria-label="代理"
      className={`herdr-agents${collapsedSection ? " hd-section-collapsed" : ""}`}
    >
      <div className="hd-agents-head">
        <button
          type="button"
          className="hd-section-toggle"
          aria-expanded={!collapsedSection}
          onClick={() => setCollapsedSection((v) => !v)}
        >
          {collapsedSection ? <IconChevronRight size={11} /> : <IconChevronDown size={11} />}
          <strong>代理</strong>
          {totalCount > 0 && <small className="hd-section-count">{totalCount}</small>}
        </button>
        {!collapsedSection && (
          <>
            <button
              type="button"
              className="hd-mini-icon-btn"
              aria-pressed={searching}
              aria-label="筛选代理"
              title="筛选代理"
              onClick={() => {
                setSearching((open) => {
                  if (open) setQuery("");
                  else requestAnimationFrame(() => searchInput.current?.focus());
                  return !open;
                });
              }}
            >
              <IconSearch size={12} />
            </button>
            <div className="hd-segmented" role="group" aria-label="排序方式">
              <button
                type="button"
                aria-pressed={sort === "priority"}
                onClick={() => changeSort("priority")}
              >
                优先
              </button>
              <button
                type="button"
                aria-pressed={sort === "grouped"}
                onClick={() => changeSort("grouped")}
              >
                空间
              </button>
            </div>
          </>
        )}
      </div>
      {!collapsedSection && (
        <>
          {searching && (
            <div className="hd-search-box">
              <IconSearch size={12} className="hd-search-icon" />
              <input
                ref={searchInput}
                type="search"
                aria-label="筛选代理"
                placeholder="筛选代理…"
                value={query}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setQuery("");
                    setSearching(false);
                  }
                }}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          )}
          {notice && (
            <div className="hd-agent-alert" role="status">
              <button
                onClick={() => {
                  action("focus", { address: notice.address });
                  setNotice(null);
                }}
              >
                {notice.address}：{(stateName as Record<string, string>)[notice.kind]}
              </button>
              <button aria-label="关闭提醒" onClick={() => setNotice(null)}>
                <IconClose size={12} />
              </button>
            </div>
          )}
          {error && (
            <div className="hd-agent-alert hd-agent-alert-error" role="alert">
              {error}
            </div>
          )}
          {!groups.length && (
            <div className="hd-agent-empty">
              <span>{query ? "没有匹配的代理。" : "暂无活跃代理"}</span>
            </div>
          )}
          <div className="hd-agent-scroll">
            {groups.map((group) => {
              const isPrioritySection = group.id.startsWith("priority:");
              const isBlockedGroup = group.id === "priority:4";
              return (
                <div key={group.id} className="hd-agent-group">
                  <button
                    type="button"
                    className="hd-agent-group-head"
                    data-urgent={isBlockedGroup ? "true" : undefined}
                    aria-expanded={!folded.has(group.id)}
                    onClick={() => toggle(group.id)}
                  >
                    {folded.has(group.id) ? (
                      <IconChevronRight size={11} />
                    ) : (
                      <IconChevronDown size={11} />
                    )}
                    <span>{groupName(group)}</span>
                    <small>{group.roots.length}</small>
                  </button>
                  {!folded.has(group.id) &&
                    group.roots.map((root) => (
                      <React.Fragment key={root.term.address}>
                        {row(root, root.children.length, root.term.address, isPrioritySection)}
                        {!folded.has(root.term.address) &&
                          root.children.map((k) =>
                            row(k, 0, `${root.term.address}:${k.term.address}`, isPrioritySection),
                          )}
                      </React.Fragment>
                    ))}
                </div>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
});

export function PeekBar({
  terminal,
  onAction,
  onClose,
  canKeep = true,
}: {
  terminal: SurfaceTerminal;
  onAction: AgentActionHandler;
  onClose(): void;
  canKeep?: boolean;
}) {
  const [error, setError] = React.useState("");
  const invoke = (act: AgentAction, address: string, close: boolean) => {
    void Promise.resolve()
      .then(() => onAction(act, address))
      .then(
        () => {
          if (close) onClose();
        },
        (e) => setError(e instanceof Error ? e.message : String(e)),
      );
  };
  const status = statusOf(terminal);
  return (
    <header className="hd-peek-bar" aria-label="预览控制">
      <div className="hd-peek-title">
        <IconTerminal size={14} className="hd-peek-icon" />
        <strong>{terminalTitle(terminal)}</strong>
        <code className="hd-mono-tag">{terminal.address}</code>
        {status && <StatusGlyph status={status} />}
      </div>
      <div className="hd-peek-actions">
        {terminal.parent && (
          <button onClick={() => invoke("peek", terminal.parent!, false)}>
            父代理 · {terminal.parent}
          </button>
        )}
        {(terminal.pane || canKeep) && (
          <button
            className={terminal.pane ? "" : "hd-primary"}
            onClick={() => invoke(terminal.pane ? "focus" : "keep", terminal.address, true)}
          >
            {terminal.pane ? "回到窗格" : "并到标签页"}
          </button>
        )}
        <button
          className="hd-icon-btn"
          aria-label="关闭预览但不终止终端"
          title="关闭预览 (Esc)"
          onClick={onClose}
        >
          <IconClose size={14} />
        </button>
      </div>
      {error && (
        <span className="hd-inline-error" role="alert">
          {error}
        </span>
      )}
    </header>
  );
}

export interface AgentLauncherProps {
  machine: string | null;
  agents: readonly KnownAgent[];
  defaultFolder?: string;
  loading?: boolean;
  error?: string;
  onLaunch(request: LaunchRequest): void | Promise<unknown>;
  onCancel(): void;
  folders?(machine: string | null, path: string): Promise<FolderListing>;
}

export function AgentLauncher(props: AgentLauncherProps) {
  // Reset form and prevent a machine change from submitting another machine's draft.
  return <LaunchForm key={props.machine ?? ""} {...props} />;
}

export interface FolderListing {
  cwd: string;
  parent?: string | null;
  folders: readonly { name: string; path: string }[];
}

function LaunchForm({
  machine,
  agents,
  defaultFolder,
  loading,
  error: discoveryError,
  onLaunch,
  onCancel,
  folders,
}: AgentLauncherProps) {
  const [listing, setListing] = React.useState<FolderListing | null>(null),
    [loadingFolder, setLoadingFolder] = React.useState(false);
  const folderEpoch = React.useRef(0);
  React.useEffect(
    () => () => {
      folderEpoch.current++;
    },
    [],
  );
  const browse = async (path: string) => {
    if (!folders) return;
    const epoch = ++folderEpoch.current;
    setLoadingFolder(true);
    setError("");
    try {
      const list = await folders(machine, path);
      if (epoch === folderEpoch.current) setListing(list);
    } catch (e) {
      if (epoch === folderEpoch.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (epoch === folderEpoch.current) setLoadingFolder(false);
    }
  };
  const [key, setKey] = React.useState(""),
    [folder, setFolder] = React.useState(""),
    [task, setTask] = React.useState("");
  const [busy, setBusy] = React.useState(false),
    [error, setError] = React.useState("");
  const submitting = React.useRef(false);
  const installed = agents.filter((a) => a.installed),
    choices = [...installed, ...agents.filter((a) => !a.installed).slice(0, 2)];
  const submit = async (selected = key) => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const a = selected ? agents.find((a) => a.key === selected) : undefined;
      if (selected && !a) throw Error("代理列表已变化，请重新选择。");
      await onLaunch(makeLaunch(machine, a, folder, task));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  return (
    <form
      aria-label="Start terminal or agent"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
        if (e.key === "Escape") {
          e.stopPropagation();
          if (!busy) onCancel();
        }
        if (
          /^[1-9]$/.test(e.key) &&
          !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)
        ) {
          const a = installed[Number(e.key) - 1];
          if (a) {
            e.preventDefault();
            setKey(a.key);
            void submit(a.key);
          }
        }
      }}
      className="hd-launcher"
    >
      <div className="hd-launcher-target">
        <span>目标机器</span>
        <span className="hd-badge">{machine || "本机"}</span>
      </div>
      <label className="hd-field">
        <span>程序</span>
        <select value={key} onChange={(e) => setKey(e.target.value)} disabled={busy}>
          <option value="">终端 · 默认 Shell</option>
          {choices.map((a, i) => (
            <option key={a.key} value={a.key} disabled={!a.installed}>
              {a.name}
              {!a.installed ? " · 未安装" : i < 9 ? ` · ${i + 1}` : ""}
            </option>
          ))}
        </select>
      </label>
      {loading && (
        <small className="hd-hint" role="status">
          正在检查已安装的代理…
        </small>
      )}
      {discoveryError && (
        <small className="hd-inline-error" role="alert">
          {discoveryError}
        </small>
      )}
      <div className="hd-field">
        <label htmlFor="hd-launch-folder">起始目录</label>
        <div className="hd-input-row">
          <input
            id="hd-launch-folder"
            aria-label="起始目录"
            placeholder={defaultFolder || "机器主目录"}
            value={folder}
            disabled={busy}
            onChange={(e) => setFolder(e.target.value)}
          />
          {folders && (
            <button
              type="button"
              disabled={busy || loadingFolder}
              onClick={() => void browse(folder || defaultFolder || "")}
            >
              <IconFolder size={13} />
              <span>{loadingFolder ? "读取中…" : "浏览"}</span>
            </button>
          )}
        </div>
      </div>
      {listing && (
        <fieldset className="hd-folder-picker" disabled={busy || loadingFolder}>
          <legend>选择起始目录</legend>
          <div className="hd-folder-cwd">{listing.cwd}</div>
          <div className="hd-folder-list">
            {listing.parent && (
              <button type="button" onClick={() => void browse(listing.parent!)}>
                <IconChevronUp size={12} /> 上级目录
              </button>
            )}
            {listing.folders.map((f) => (
              <button type="button" key={f.path} onClick={() => void browse(f.path)}>
                <IconFolder size={12} /> {f.name}/
              </button>
            ))}
          </div>
          <div className="hd-launch-actions">
            <button type="button" onClick={() => setListing(null)}>
              关闭
            </button>
            <button
              type="button"
              className="hd-primary"
              onClick={() => {
                setFolder(listing.cwd);
                setListing(null);
              }}
            >
              使用此目录
            </button>
          </div>
        </fieldset>
      )}
      {key && (
        <label className="hd-field">
          <span>首个任务</span>
          <textarea
            aria-label="首个任务"
            value={task}
            disabled={busy}
            placeholder="可选：给代理的第一条消息"
            onChange={(e) => setTask(e.target.value)}
          />
        </label>
      )}
      {error && (
        <div className="hd-inline-error" role="alert">
          {error}
        </div>
      )}
      <div className="hd-launch-actions">
        <button type="button" disabled={busy} onClick={onCancel}>
          取消
        </button>
        <button type="submit" className="hd-primary" disabled={busy}>
          {busy ? "启动中…" : "启动"}
        </button>
      </div>
    </form>
  );
}
