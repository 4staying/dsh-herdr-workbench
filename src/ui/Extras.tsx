import * as React from "react";
import bundleMeta from "../../bundle/package.json" with { type: "json" };
import { useT, type MessageKey } from "../i18n.ts";
import { helpRows } from "../model/help.ts";
import type { NoteVersion } from "../model/notes.ts";
import type { Keymap } from "../model/keymap.ts";
import { commandLabel, sectionLabel } from "../model/labels.ts";
import { DSH_RESERVED_STROKES } from "../model/palette.ts";
import { IconSearch, IconCopy } from "./Icons.tsx";

export type PickItem = {
  id: string;
  label: string;
  hint?: string;
  status?: string | null;
  active?: boolean;
  run(): void;
};

/** Picker navigation is local: Escape closes through the enclosing dialog; Enter never falls through to the PTY. */
export function Picker({ items }: { items: PickItem[] }) {
  const t = useT();
  const [q, Q] = React.useState(""),
    [i, I] = React.useState(() =>
      Math.max(
        0,
        items.findIndex((x) => x.active),
      ),
    );
  const rows = items.filter((x) =>
    (x.label + " " + (x.hint ?? "")).toLowerCase().includes(q.toLowerCase()),
  );
  const sel = Math.min(i, Math.max(0, rows.length - 1));
  const list = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    list.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" });
  }, [sel]);
  return (
    <div className="hd-stack">
      <div className="hd-search-box hd-search-lg">
        <IconSearch size={15} className="hd-search-icon" />
        <input
          autoFocus
          type="search"
          aria-label={t("filterSpacesTabs")}
          value={q}
          placeholder={t("filterSpacesTabsPlaceholder")}
          onChange={(e) => {
            Q(e.target.value);
            I(0);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (["ArrowDown", "ArrowUp", "Enter"].includes(e.key)) {
              e.preventDefault();
              if (e.key === "Enter") rows[sel]?.run();
              else if (rows.length)
                I((sel + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length);
            }
          }}
        />
      </div>
      <div className="hd-scroll-list" ref={list} role="listbox" aria-label={t("spacesAndTabs")}>
        {rows.map((x, j) => (
          <button
            role="option"
            aria-selected={sel === j}
            data-active={x.active ? "true" : undefined}
            className="hd-list-item"
            key={x.id}
            onClick={x.run}
          >
            <span className="hd-picker-main">
              {x.status && ["working", "blocked", "done"].includes(x.status) && (
                <span className="hd-tab-dot" data-status={x.status} aria-hidden="true" />
              )}
              <strong>{x.label}</strong>
            </span>
            <small className="hd-picker-hint">{x.hint}</small>
          </button>
        ))}
        {!rows.length && <p className="hd-empty-inline">{t("noMatches")}</p>}
      </div>
    </div>
  );
}

export function Feedback({
  message,
  from,
  layout,
  core,
}: {
  message?: string;
  from?: string;
  layout: string;
  core?: string;
}) {
  const t = useT();
  const [body, B] = React.useState(message || ""),
    [email, E] = React.useState(""),
    [err, F] = React.useState(""),
    [images, S] = React.useState<{ url: string; name: string }[]>([]);
  const urls = React.useRef(new Set<string>());
  React.useEffect(
    () => () => {
      for (const u of urls.current) URL.revokeObjectURL(u);
    },
    [],
  );
  function add(files: File[]) {
    const batch = [];
    F("");
    for (const f of files) {
      if (images.length + batch.length >= 3) {
        F(t("feedbackMaxImages"));
        break;
      }
      if (!["image/png", "image/jpeg", "image/webp"].includes(f.type) || f.size > 5 * 1024 * 1024) {
        F(t("feedbackBadImage"));
        continue;
      }
      const url = URL.createObjectURL(f);
      urls.current.add(url);
      batch.push({ url, name: f.name });
    }
    S([...images, ...batch]);
  }
  const data = {
    v: 1,
    from: from === "agent" ? "agent" : "person",
    message: body.trim(),
    email: email.trim() || null,
    app: { name: "DSH Herdr workbench", version: bundleMeta.version, channel: "source" },
    core: { version: core ?? null },
    layout: ["main", "terminals", "win98"].includes(layout) ? layout : "other",
    images: images.length,
  };
  return (
    <section
      className="hd-stack"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        add([...e.dataTransfer.files]);
      }}
    >
      <p className="hd-desc">
        {from === "agent" ? t("feedbackAgentDraft") : t("feedbackLocalOnly")}{" "}
        {t("feedbackNoTelemetry")}
      </p>
      <label className="hd-field">
        <span>{t("feedbackBodyLabel")}</span>
        <textarea
          autoFocus
          maxLength={4000}
          value={body}
          onChange={(e) => B(e.target.value)}
          onPaste={(e) => {
            if (!e.clipboardData.files.length) return;
            e.preventDefault();
            add([...e.clipboardData.files]);
          }}
        />
      </label>
      <label className="hd-field">
        <span>{t("feedbackEmailLabel")}</span>
        <input type="email" maxLength={254} value={email} onChange={(e) => E(e.target.value)} />
      </label>
      <label className="hd-field">
        <span>{t("feedbackImagesLabel")}</span>
        <input
          type="file"
          accept="image/png,image/jpeg,image/webp"
          multiple
          disabled={images.length >= 3}
          onChange={(e) => {
            add([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
      </label>
      {images.length > 0 && (
        <div className="hd-thumbs">
          {images.map((x, i) => (
            <div key={x.url} className="hd-thumb">
              <img alt={t("screenshotAlt", { index: i + 1 })} src={x.url} height={56} />
              <button
                className="hd-btn-sm"
                onClick={() => {
                  URL.revokeObjectURL(x.url);
                  urls.current.delete(x.url);
                  S(images.filter((y) => y !== x));
                }}
              >
                {t("remove")}
              </button>
            </div>
          ))}
        </div>
      )}
      <details className="hd-details">
        <summary>{t("feedbackPreviewSummary")}</summary>
        <pre className="hd-pre">{JSON.stringify(data, null, 2)}</pre>
      </details>
      <div className="hd-row-end">
        <button
          className="hd-primary"
          disabled={!body.trim()}
          onClick={() =>
            void navigator.clipboard.writeText(JSON.stringify(data, null, 2)).then(
              () => F(t("draftCopied")),
              (e) => F(e instanceof Error ? e.message : String(e)),
            )
          }
        >
          <IconCopy size={13} />
          <span>{t("copyDraft")}</span>
        </button>
      </div>
      {err && (
        <p className="hd-status-note" role="status">
          {err}
        </p>
      )}
    </section>
  );
}

export function Welcome({
  connected,
  connect,
  launch,
  machines,
}: {
  connected: boolean;
  connect(): void;
  launch(): void;
  machines(): void;
}) {
  const t = useT();
  return (
    <div className="hd-stack">
      <p className="hd-desc">{t("welcomeDialogIntro")}</p>
      <div className="hd-warn-box">
        <strong>{t("welcomeWarnTitle")}</strong>
        <span>{t("welcomeWarnBody")}</span>
      </div>
      <ol className="hd-steps">
        <li>{t("welcomeStep1")}</li>
        <li>{t("welcomeStep2")}</li>
        <li>{t("welcomeStep3")}</li>
      </ol>
      <footer className="hd-dialog-footer">
        {connected ? (
          <>
            <button onClick={machines}>{t("machinesAndLogin")}</button>
            <button className="hd-primary" onClick={launch}>
              {t("newSpace")}
            </button>
          </>
        ) : (
          <button className="hd-primary" onClick={connect}>
            {t("connect")}
          </button>
        )}
      </footer>
    </div>
  );
}

const HELP_HIDDEN_COMMANDS = new Set([
  "app.quit",
  "app.hide",
  "app.hide_others",
  "app.show_all",
  "app.theme",
  "app.update",
  "app.feedback",
  "window.close",
  "window.minimize",
  "window.maximize",
  "mod.clone",
  "layout.switch",
  "layout.clone",
  "layout.set",
  "layout.toggle",
  "layout.show",
  "layout.hide",
  "layout.resize",
  "layout.select",
  "layout.reset",
]);

export function KeyHelp({ keys }: { keys: Keymap }) {
  const t = useT();
  const [q, Q] = React.useState("");
  const sections = helpRows(keys, q)
    .map((section) => ({
      ...section,
      rows: section.rows.filter(
        (row) =>
          !HELP_HIDDEN_COMMANDS.has(row.command) &&
          !(row.command === "mod.open" && row.payload !== "picker") &&
          !DSH_RESERVED_STROKES.has(row.stroke.toLowerCase()),
      ),
    }))
    .filter((section) => section.rows.length > 0);
  return (
    <div className="hd-stack">
      <div className="hd-search-box hd-search-lg">
        <IconSearch size={15} className="hd-search-icon" />
        <input
          type="search"
          autoFocus
          aria-label={t("filterShortcuts")}
          placeholder={t("filterShortcutsPlaceholder")}
          value={q}
          onChange={(e) => Q(e.target.value)}
        />
      </div>
      <div className="hd-scroll-list">
        {!sections.length && <p className="hd-empty-inline">{t("noMatchingShortcuts")}</p>}
        {sections.map((section) => (
          <section key={section.section} className="hd-list-group">
            <h4>
              {sectionLabel(t, section.section)} · {section.rows.length}
            </h4>
            {section.rows.map((row) => (
              <div className="hd-key-row" key={section.section + "/" + row.stroke}>
                <div className="hd-key-info">
                  <strong>
                    {commandLabel(t, row.command, row.command)}
                    {row.payload !== undefined ? <small> : {row.payload}</small> : null}
                    {row.args ? <small> · {JSON.stringify(row.args)}</small> : null}
                  </strong>
                  {row.about && <small>{row.about}</small>}
                </div>
                <kbd>{row.stroke}</kbd>
              </div>
            ))}
          </section>
        ))}
      </div>
    </div>
  );
}

const NOTE_SECTIONS = new Set(["Added", "Fixed", "Changed", "Removed", "Security"]);

export function Notes({ versions }: { versions: readonly NoteVersion[] }) {
  const t = useT();
  if (!versions.length) return <p className="hd-empty-inline">{t("noBundledNotes")}</p>;
  return (
    <div className="hd-scroll-list hd-notes">
      {versions.map((version) => (
        <article key={version.version} className="hd-note-card">
          <div className="hd-note-head">
            <h3>v{version.version}</h3>
            {version.date && <small>{version.date}</small>}
            {version.spotlight && (
              <span className="hd-badge hd-badge-accent">{t("spotlight")}</span>
            )}
          </div>
          {!version.sections.length && <p className="hd-muted">{t("noVersionItems")}</p>}
          {version.sections.map((section) => (
            <section key={section.name} className="hd-note-section">
              <h4>
                {NOTE_SECTIONS.has(section.name)
                  ? t(`notes.${section.name}` as MessageKey)
                  : section.name}
              </h4>
              <ul>
                {section.bullets.map((bullet, index) => (
                  <li key={index}>
                    {bullet.headline ? (
                      <>
                        <strong>{bullet.headline}</strong>
                        {bullet.text ? ` ${bullet.text}` : ""}
                      </>
                    ) : (
                      bullet.text
                    )}
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </article>
      ))}
      <p className="hd-desc">{t("notesFooter")}</p>
    </div>
  );
}
