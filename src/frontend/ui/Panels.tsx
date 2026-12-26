import * as React from "react";
import programs from "../../assets/herdr/programs.json" with { type: "json" };
import type { CoreCandidatesPayload } from "../../protocol/index.ts";
import { useHostEnv } from "../host-env.ts";
import { machineStateLabel, useT, type MessageKey } from "../i18n.ts";
import { parseKeys, type Keymap } from "../model/keymap.ts";
import { commandLabel } from "../model/labels.ts";
import { paletteEntries, type PaletteEntry } from "../model/palette.ts";
import {
  MOBILE_CHROME_MODES,
  TOUCH_BAR_MODES,
  WORKBENCH_THEMES,
  type MobileChromeMode,
  type Prefs,
  type TouchBarMode,
  type WorkbenchTheme,
} from "../model/prefs.ts";
import { versionCompare } from "../model/version.ts";
import type { Workspace } from "../model/workspace.ts";
import { AgentLauncher } from "../surface/AgentList.tsx";
import type { KnownAgent } from "../surface/contracts.ts";
import { IconCopy, IconPlus, IconRefresh, IconSearch, IconSpinner } from "./Icons.tsx";

export { defaults, isMac, cleanPrefs, type Prefs } from "../model/prefs.ts";
export { Modal, Prompt } from "./Modal.tsx";

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const PALETTE_GROUPS = new Set([
  "App",
  "Space",
  "Tab",
  "Pane",
  "Terminal",
  "Agent",
  "Layout",
  "Other",
]);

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
    const choicesPromise = w.cachedAgents?.length
      ? Promise.resolve(w.cachedAgents)
      : (
          w.api.call("programs", {}) as Promise<{
            agents?: { key: string; name: string; run: string[] }[];
          }>
        ).then(
          (value) => {
            if (Array.isArray(value?.agents) && value.agents.length) {
              w.cachedAgents = value.agents;
              return value.agents;
            }
            return bundled;
          },
          () => bundled,
        );
    choicesPromise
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
  autoFocus = true,
}: {
  run: (c: string, a: Record<string, unknown>) => Promise<any>;
  keys: Keymap;
  autoFocus?: boolean;
}) {
  const t = useT();
  const host = useHostEnv();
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
  const results = React.useMemo(
    () => paletteEntries(recent, q, keys, host.reservedStrokes),
    [recent, q, keys, host.reservedStrokes],
  );
  const rows = React.useMemo(
    () => [...results.recent, ...results.groups.flatMap((g) => g.entries)],
    [results],
  );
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
      if (name === "index" || name === "px" || name === "by" || name === "lines") {
        const num = Number(value);
        if (!Number.isInteger(num)) {
          E(`${name} must be an integer`);
          return;
        }
        args[name] = num;
      } else if (name === "pinned" || name === "confirmed" || name === "focus") {
        if (value !== "true" && value !== "false") {
          E(`${name} must be true or false`);
          return;
        }
        args[name] = value === "true";
      } else {
        args[name] = value;
      }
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
      <strong>{commandLabel(t, entry.command, entry.title)}</strong>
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
          autoFocus={autoFocus}
          aria-label={t("searchCommands")}
          placeholder={t("searchCommandsPlaceholder")}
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
            <h3>{commandLabel(t, current.command, current.title)}</h3>
            <code className="hd-mono-tag">{current.command}</code>
          </div>
          <p className="hd-desc">{current.about}</p>
          {current.required.map((name) => (
            <label key={name} className="hd-field">
              <span>{name}</span>
              <input
                autoFocus={autoFocus && name === current.required[0]}
                value={values[name] ?? ""}
                onChange={(e) => V({ ...values, [name]: e.target.value })}
              />
            </label>
          ))}
          {current.args.some((name) => !current.required.includes(name)) && (
            <details className="hd-details">
              <summary>{t("optionalArgsJson")}</summary>
              <textarea rows={5} value={advanced} onChange={(e) => A(e.target.value)} />
            </details>
          )}
          <footer className="hd-dialog-footer">
            <button type="button" onClick={() => F(null)}>
              {t("back")}
            </button>
            <button className="hd-primary">{t("run")}</button>
          </footer>
        </form>
      ) : (
        <div className="hd-scroll-list" role="listbox" aria-label={t("commands")}>
          {!rows.length && <p className="hd-empty-inline">{t("noMatches")}</p>}
          {results.recent.length > 0 && (
            <section className="hd-list-group">
              <h4>{t("recent")}</h4>
              {results.recent.map((entry) => row(entry))}
            </section>
          )}
          {results.groups.map((group) => (
            <section key={group.name} className="hd-list-group">
              <h4>
                {PALETTE_GROUPS.has(group.name)
                  ? t(`palette.${group.name}` as MessageKey)
                  : group.name}
              </h4>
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
  const t = useT();
  const [target, T] = React.useState(""),
    [out, report] = React.useState(""),
    [busy, B] = React.useState(false),
    [hosts, H] = React.useState<string[]>([]);
  const mounted = React.useRef(true);
  const busyRef = React.useRef(false);
  React.useEffect(() => {
    mounted.current = true;
    let active = true;
    void w.api.call("sshHosts", {} as any).then(
      (rows: { alias: string }[]) => active && H(rows.map((r) => r.alias)),
      () => {},
    );
    return () => {
      active = false;
      mounted.current = false;
    };
  }, [w]);
  const run = async (fn: () => Promise<any>, msg: string | ((r: any) => string)) => {
    if (busyRef.current) return;
    busyRef.current = true;
    B(true);
    report(t("processing"));
    try {
      const result = await fn();
      await w.refreshMachines();
      if (mounted.current) report(typeof msg === "function" ? msg(result) : msg);
    } catch (e) {
      if (mounted.current) report(errText(e));
    } finally {
      busyRef.current = false;
      if (mounted.current) B(false);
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
      <p className="hd-desc">{t("machinesIntro")}</p>
      <form
        className="hd-add-machine"
        onSubmit={(e) => {
          e.preventDefault();
          const trimmed = target.trim();
          if (!trimmed) return;
          void run(
            async () => {
              const res = await w.api.call("machineAdd", { target: trimmed });
              if (mounted.current) T("");
              return res;
            },
            t("addedMachine", { target: trimmed }),
          );
        }}
      >
        <div className="hd-field">
          <label htmlFor="hd-ssh-target">{t("addRemoteMachine")}</label>
          <div className="hd-input-row">
            <input
              id="hd-ssh-target"
              list="hd-ssh"
              required
              placeholder={t("sshTargetPlaceholder")}
              value={target}
              onChange={(e) => T(e.target.value)}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void w.api.call("sshHosts" as any, {}).then(
                  (rows) => {
                    if (!mounted.current) return;
                    H(rows.map((r: any) => r.alias));
                    report(t("loadedAliases", { count: rows.length }));
                  },
                  (e) => mounted.current && report(errText(e)),
                )
              }
            >
              {t("loadAliases")}
            </button>
            <button className="hd-primary" disabled={busy}>
              <IconPlus size={13} />
              <span>{t("add")}</span>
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
        <span>{t("registeredMachines", { count: w.machines.length })}</span>
        <button
          className="hd-ghost hd-btn-sm"
          disabled={busy}
          onClick={() => void run(async () => {}, t("listRefreshed"))}
        >
          <IconRefresh size={12} className={busy ? "hd-spin" : undefined} />
          <span>{t("refresh")}</span>
        </button>
      </div>
      {!w.machines.length && <div className="hd-empty-inline">{t("noRemoteMachines")}</div>}
      <div className="hd-machine-list">
        {w.machines.map((m) => (
          <article key={m.name} className="hd-machine-card">
            <div className="hd-machine-card-head">
              <div className="hd-machine-card-title">
                <span className="hd-machine-dot" data-state={m.state} aria-hidden="true" />
                <b>{m.name}</b>
                <span className="hd-badge" data-state={m.state}>
                  {machineStateLabel(t, m.state)}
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
                      () => report(t("copiedLoginCmd")),
                      (e) => report(errText(e)),
                    )
                  }
                >
                  <IconCopy size={12} />
                  <span>{t("copyLoginCmd")}</span>
                </button>
              </div>
            )}
            {m.keeps_running_after_logout === false && (
              <div className="hd-warn-box">
                <span>{t("lingerPrompt")}</span>
                <div className="hd-cmd-row">
                  <code>sudo loginctl enable-linger -- {m.user || m.target || "<user>"}</code>
                  <button
                    className="hd-btn-sm"
                    onClick={() =>
                      void navigator.clipboard
                        .writeText(
                          `sudo loginctl enable-linger -- ${m.user || m.target || "<user>"}`,
                        )
                        .then(
                          () => report(t("copiedLingerCmd")),
                          (e) => report(errText(e)),
                        )
                    }
                  >
                    <IconCopy size={12} />
                    <span>{t("copy")}</span>
                  </button>
                </div>
              </div>
            )}
            <div className="hd-machine-actions">
              <button
                disabled={busy}
                onClick={async () => {
                  const name = await ask(t("confirmRenameMachine", { name: m.name }), m.name);
                  if (name?.trim() && name !== m.name)
                    void run(
                      () =>
                        w.api.call("machineRename", {
                          machine: m.name,
                          name: name.trim(),
                        }),
                      t("renamedMachine", { name }),
                    );
                }}
              >
                {t("rename")}
              </button>
              {older(m.version) && (
                <button
                  disabled={busy}
                  onClick={() =>
                    void run(
                      () => w.api.call("machineUpdate", { machine: m.name }),
                      (r) =>
                        t("updatedMachine", {
                          name: m.name,
                          version: r?.version
                            ? t("updatedMachineVersion", { version: r.version })
                            : "",
                        }),
                    )
                  }
                >
                  {t("updateCore")}
                </button>
              )}
              {m.canRepair && (
                <button
                  disabled={busy}
                  onClick={async () => {
                    if (
                      (await ask(t("confirmRepairMachine", { name: m.name, target: m.target }))) !==
                      null
                    )
                      void run(
                        () => w.api.call("machineRepair" as any, { machine: m.name }),
                        t("repairedMachine"),
                      );
                  }}
                >
                  {t("repairIdentity")}
                </button>
              )}
              <button
                className="hd-danger-ghost"
                disabled={busy}
                onClick={async () => {
                  if ((await ask(t("confirmRemoveMachine", { name: m.name }))) !== null)
                    void run(
                      () => w.api.call("machineRemove", { machine: m.name }),
                      t("removedMachine", { name: m.name }),
                    );
                }}
              >
                {t("remove")}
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
  w,
  coreInfo,
  coreLoading,
  coreError,
  onLoadCore,
  onRefreshCore,
}: {
  prefs: Prefs;
  set: (p: Prefs) => void;
  section?: string;
  w?: Workspace;
  coreInfo?: CoreCandidatesPayload | null;
  coreLoading?: boolean;
  coreError?: string;
  onLoadCore?: () => void;
  onRefreshCore?: () => void;
}) {
  const t = useT();
  const host = useHostEnv();
  const initial =
    section === "alerts" || section === "keyboard" || section === "privacy" || section === "about"
      ? section
      : "look";
  const [tab, T] = React.useState<"look" | "alerts" | "keyboard" | "privacy" | "about">(initial),
    [keys, K] = React.useState(JSON.stringify(prefs.keys, null, 2)),
    [err, E] = React.useState("");
  const change = (v: Partial<Prefs>) => set({ ...prefs, ...v });
  const coreLoadedOnce = React.useRef(false);

  React.useEffect(() => {
    if (tab !== "about" || coreInfo || coreLoading || coreLoadedOnce.current) return;
    coreLoadedOnce.current = true;
    (onLoadCore ?? onRefreshCore)?.();
  }, [tab, coreInfo, coreLoading, onLoadCore, onRefreshCore]);

  const themeSwatches: Record<
    WorkbenchTheme,
    { bg: string; rail: string; fg: string; accent: string }
  > = {
    "soft-dark": { bg: "#181b21", rail: "#14171d", fg: "#e2e8f0", accent: "#7aa2f7" },
    "warm-dark": { bg: "#1f1d1a", rail: "#1a1815", fg: "#ece4d4", accent: "#d8a657" },
    "paper-light": { bg: "#eceae3", rail: "#e9e6dd", fg: "#1f2328", accent: "#3664c2" },
    "follow-dsh": { bg: "#e9ecf1", rail: "#f4f5f8", fg: "#1f2328", accent: "#4176e6" },
  };

  const look = (
    <div className="hd-settings-pane">
      <div className="hd-field">
        <span>{t("workbenchTheme")}</span>
        <div className="hd-theme-grid" role="radiogroup" aria-label={t("workbenchTheme")}>
          {WORKBENCH_THEMES.map((id) => {
            const swatch = themeSwatches[id];
            const active = prefs.theme === id;
            return (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={active}
                className="hd-theme-card"
                data-active={active ? "true" : undefined}
                onClick={() => change({ theme: id })}
              >
                <span
                  className="hd-theme-preview"
                  aria-hidden="true"
                  style={{ background: swatch.bg }}
                >
                  <span className="hd-theme-preview-rail" style={{ background: swatch.rail }} />
                  <span className="hd-theme-preview-body">
                    <span className="hd-theme-preview-dot" style={{ background: swatch.accent }} />
                    <span className="hd-theme-preview-line" style={{ background: swatch.fg }} />
                    <span
                      className="hd-theme-preview-line hd-short"
                      style={{ background: swatch.fg }}
                    />
                  </span>
                </span>
                <span className="hd-theme-label">
                  <strong>{t(`theme.${id}` as MessageKey)}</strong>
                  <small>{t(`theme.${id}.desc` as MessageKey)}</small>
                </span>
              </button>
            );
          })}
        </div>
      </div>
      <label className="hd-field">
        <span>{t("terminalFont")}</span>
        <input
          value={prefs.fontFamily ?? ""}
          placeholder={t("terminalFontPlaceholder")}
          onChange={(e) => change({ fontFamily: e.target.value })}
        />
      </label>
      <div className="hd-slider-grid">
        {(
          [
            ["fontSize", t("fontSize"), 8, 40, 1],
            ["lineHeight", t("lineHeight"), 1, 2, 0.1],
            ["minimumContrastRatio", t("minContrast"), 1, 21, 0.1],
            ["zoom", t("uiZoom"), 0.5, 3, 0.1],
            ["fontWeight", t("fontWeight"), 300, 900, 100],
            ["fontWeightBold", t("fontWeightBold"), 300, 900, 100],
            ["scrollSpeed", t("scrollSpeed"), 0.1, 5, 0.1],
            ["cellWidth", t("cellWidth"), 0.8, 2, 0.05],
          ] as const
        )
          .filter(([k]) => k !== "minimumContrastRatio" || prefs.minimumContrastRatio !== undefined)
          .map(([k, label, min, max, step]) => (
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
          label={t("autoContrast")}
          checked={prefs.minimumContrastRatio === undefined}
          onChange={(v) => change({ minimumContrastRatio: v ? undefined : 1 })}
        />
        <ToggleRow
          label={t("softenDarkBackgrounds")}
          checked={!!prefs.softenDarkBackgrounds}
          onChange={(v) => change({ softenDarkBackgrounds: v })}
        />
        <ToggleRow
          label={t("showPaneScrollbars")}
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
            ["copyOnSelect", t("copyOnSelect")],
            ["clipboardWrite", t("clipboardWriteOsc52")],
            ["sounds", t("agentSounds")],
            ["alerts", t("desktopAlerts")],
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
                E(t("notificationsDenied"));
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
        <div className="hd-toggle-row hd-toggle-row-static">
          <span>{t("touchBarSetting")}</span>
          <div className="hd-segmented" role="radiogroup" aria-label={t("touchBarSetting")}>
            {TOUCH_BAR_MODES.map((mode: TouchBarMode) => (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={prefs.touchBar === mode}
                aria-pressed={prefs.touchBar === mode}
                onClick={() => change({ touchBar: mode })}
              >
                {t(`touchBar.${mode}` as MessageKey)}
              </button>
            ))}
          </div>
        </div>
        <div className="hd-toggle-row hd-toggle-row-static">
          <span>{t("mobileChromeSetting")}</span>
          <div className="hd-segmented" role="radiogroup" aria-label={t("mobileChromeSetting")}>
            {MOBILE_CHROME_MODES.map((mode: MobileChromeMode) => (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={prefs.mobileChrome === mode}
                aria-pressed={prefs.mobileChrome === mode}
                onClick={() => change({ mobileChrome: mode })}
              >
                {t(`mobileChrome.${mode}` as MessageKey)}
              </button>
            ))}
          </div>
        </div>
        <ToggleRow
          label={t("macOptionIsMeta")}
          checked={!!prefs.macOptionIsMeta}
          onChange={(v) => change({ macOptionIsMeta: v })}
        />
      </div>
      <details className="hd-details" open>
        <summary>{t("customShortcutsJson")}</summary>
        <div className="hd-stack-sm">
          <textarea rows={10} value={keys} onChange={(e) => K(e.target.value)} />
          <div className="hd-row-end">
            <button
              className="hd-primary"
              onClick={() => {
                try {
                  change({ keys: parseKeys(keys) });
                  E(t("shortcutsApplied"));
                } catch (e) {
                  E(errText(e));
                }
              }}
            >
              {t("applyShortcuts")}
            </button>
          </div>
        </div>
      </details>
    </div>
  );

  const privacy = (
    <div className="hd-settings-pane">
      <div className="hd-info-card">
        <strong>{t("privacyTitle")}</strong>
        <ul>
          <li>{t("privacyItem1")}</li>
          <li>{t("privacyItem2")}</li>
          <li>{t("privacyItem3")}</li>
          <li>{t("privacyItem4")}</li>
          <li>{t("privacyItem5")}</li>
        </ul>
      </div>
    </div>
  );

  const selectedCore =
    coreInfo?.candidates.find((c) => c.selected) ?? coreInfo?.candidates[0] ?? null;
  const repoUrl = host.repositoryUrl ?? "";
  const about = (
    <div className="hd-settings-pane">
      <div className="hd-info-card">
        <strong>{t("aboutWorkbenchTitle")}</strong>
        <dl className="hd-kv-list">
          <div className="hd-kv-row">
            <dt>{t("aboutPackage")}</dt>
            <dd>
              <code>{host.packageName ?? host.appName}</code>
            </dd>
          </div>
          <div className="hd-kv-row">
            <dt>{t("aboutVersion")}</dt>
            <dd>
              <code>{host.version}</code>
            </dd>
          </div>
          {host.hostLabel && (
            <div className="hd-kv-row">
              <dt>{t("aboutTargetDsh")}</dt>
              <dd>
                <code>{host.hostLabel}</code>
              </dd>
            </div>
          )}
          {repoUrl && (
            <div className="hd-kv-row">
              <dt>{t("aboutRepository")}</dt>
              <dd>
                <a className="hd-ext-link" href={repoUrl} target="_blank" rel="noreferrer">
                  {repoUrl}
                </a>
              </dd>
            </div>
          )}
        </dl>
      </div>

      <div className="hd-info-card">
        <div className="hd-section-bar">
          <strong>{t("aboutHcTitle")}</strong>
          {onRefreshCore && (
            <button type="button" disabled={coreLoading} onClick={onRefreshCore}>
              <IconRefresh size={12} className={coreLoading ? "hd-spin" : undefined} />
              <span>{coreLoading ? t("aboutHcRefreshing") : t("aboutHcRefresh")}</span>
            </button>
          )}
        </div>
        <dl className="hd-kv-list">
          <div className="hd-kv-row">
            <dt>{t("aboutHcStatus")}</dt>
            <dd>{w?.phase === "online" ? t("aboutHcConnected") : t("aboutHcDisconnected")}</dd>
          </div>
          {w?.hello && (
            <div className="hd-kv-row">
              <dt>{t("aboutCoreVersion")}</dt>
              <dd>
                <code>
                  {w.hello.version ?? "—"}
                  {w.hello.generation !== undefined ? ` (gen ${w.hello.generation})` : ""}
                </code>
              </dd>
            </div>
          )}
          {selectedCore ? (
            <>
              <div className="hd-kv-row">
                <dt>{t("aboutHcVersion")}</dt>
                <dd>
                  <code>{selectedCore.version}</code>
                </dd>
              </div>
              <div className="hd-kv-row">
                <dt>{t("aboutHcPath")}</dt>
                <dd>
                  <code>{selectedCore.displayPath}</code>
                </dd>
              </div>
              {selectedCore.resolvedDisplayPath &&
                selectedCore.resolvedDisplayPath !== selectedCore.displayPath && (
                  <div className="hd-kv-row">
                    <dt>{t("aboutHcResolvedPath")}</dt>
                    <dd>
                      <code>{selectedCore.resolvedDisplayPath}</code>
                    </dd>
                  </div>
                )}
              <div className="hd-kv-row">
                <dt>{t("aboutHcSource")}</dt>
                <dd>
                  <code>
                    {selectedCore.source} / {selectedCore.origin}
                  </code>
                </dd>
              </div>
            </>
          ) : (
            <div className="hd-kv-row">
              <dt>{t("aboutHcPath")}</dt>
              <dd>
                {coreLoading ? (
                  <span className="hd-kv-loading">
                    <IconSpinner size={12} />
                    <span>{t("coreCandidatesScanning")}</span>
                  </span>
                ) : (
                  t("aboutHcMissing")
                )}
              </dd>
            </div>
          )}
          {coreInfo?.configuredPath && (
            <div className="hd-kv-row">
              <dt>{t("aboutConfiguredPath")}</dt>
              <dd>
                <code>{coreInfo.configuredPath}</code>
              </dd>
            </div>
          )}
          {coreInfo?.hostname && (
            <div className="hd-kv-row">
              <dt>{t("aboutHostname")}</dt>
              <dd>
                <code>{coreInfo.hostname}</code>
              </dd>
            </div>
          )}
          {coreInfo?.session && (
            <div className="hd-kv-row">
              <dt>{t("aboutSession")}</dt>
              <dd>
                <code>{coreInfo.session}</code>
              </dd>
            </div>
          )}
        </dl>
        {coreError && !coreLoading && (
          <p className="hd-inline-error" role="alert">
            {coreError}
          </p>
        )}
      </div>
    </div>
  );

  return (
    <div className="hd-settings">
      <nav className="hd-underline-tabs" role="tablist" aria-label={t("settingsSections")}>
        {(["look", "alerts", "keyboard", "privacy", "about"] as const).map((name) => (
          <button key={name} role="tab" aria-selected={tab === name} onClick={() => T(name)}>
            {t(`settings.${name}`)}
          </button>
        ))}
      </nav>
      {tab === "look"
        ? look
        : tab === "alerts"
          ? alerts
          : tab === "keyboard"
            ? keyboard
            : tab === "privacy"
              ? privacy
              : about}
      {err && (
        <p className="hd-status-note" role="status">
          {err}
        </p>
      )}
    </div>
  );
}

export function Updates({ w, auto = false }: { w: Workspace; auto?: boolean }) {
  const t = useT();
  const [state, S] = React.useState<any>(),
    [err, E] = React.useState(""),
    [busy, B] = React.useState(false),
    started = React.useRef(false),
    busyRef = React.useRef(false),
    mounted = React.useRef(true);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const go = async (update = false) => {
    if (busyRef.current) return;
    busyRef.current = true;
    B(true);
    try {
      if (update) await w.api.call("coreUpdate", {});
      const result = await w.api.call("checkCoreUpdate" as any, {});
      if (!mounted.current) return;
      S(result);
      E("");
    } catch (e) {
      if (mounted.current) E(errText(e));
    } finally {
      busyRef.current = false;
      if (mounted.current) B(false);
    }
  };
  React.useEffect(() => {
    if (!auto || started.current) return;
    started.current = true;
    void go();
  }, [auto]);
  return (
    <div className="hd-stack">
      <div className="hd-info-card">
        <div className="hd-section-bar">
          <strong>Herdr core · {state?.version || w.hello?.version || "—"}</strong>
          <button disabled={busy} onClick={() => void go()}>
            <IconRefresh size={12} className={busy ? "hd-spin" : undefined} />
            <span>{busy ? t("checkingUpdates") : t("checkUpdates")}</span>
          </button>
        </div>
        {state && (
          <div className="hd-update-result">
            <p className="hd-desc">
              {state.ready
                ? t("updateAvailable", { latest: state.latest })
                : t("upToDate", { version: state.version, latest: state.latest })}
            </p>
            {state.managed ? (
              <p className="hd-desc">
                {t("managedCoreHint")}
                <code>{state.managed}</code>
                {t("managedCoreSuffix")}
              </p>
            ) : (
              state.ready && (
                <button className="hd-primary" disabled={busy} onClick={() => void go(true)}>
                  {t("updateCoreKeepRunning")}
                </button>
              )
            )}
          </div>
        )}
      </div>
      <p className="hd-desc">{t("bundleUpdateHint")}</p>
      {err && (
        <p className="hd-inline-error" role="alert">
          {err}
        </p>
      )}
    </div>
  );
}
