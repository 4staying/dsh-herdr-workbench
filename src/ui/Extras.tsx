import * as React from "react";
import { helpRows } from "../model/help.ts";
import type { NoteVersion } from "../model/notes.ts";
import type { Keymap } from "../model/keymap.ts";
import { commandZh, sectionLabel } from "../model/labels.ts";
import { IconSearch, IconCopy } from "./Icons.tsx";

export type PickItem = { id: string; label: string; hint?: string; run(): void };

/** Picker navigation is local: Escape closes through the enclosing dialog; Enter never falls through to the PTY. */
export function Picker({ items }: { items: PickItem[] }) {
  const [q, Q] = React.useState(""),
    [i, I] = React.useState(0);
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
          aria-label="筛选空间与标签页"
          value={q}
          placeholder="筛选机器、空间、标签页…"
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
      <div className="hd-scroll-list" ref={list} role="listbox" aria-label="空间与标签页">
        {rows.map((x, j) => (
          <button
            role="option"
            aria-selected={sel === j}
            className="hd-list-item"
            key={x.id}
            onClick={x.run}
          >
            <strong>{x.label}</strong>
            <small className="hd-picker-hint">{x.hint}</small>
          </button>
        ))}
        {!rows.length && <p className="hd-empty-inline">没有匹配项。</p>}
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
        F("最多附加三张截图");
        break;
      }
      if (!["image/png", "image/jpeg", "image/webp"].includes(f.type) || f.size > 5 * 1024 * 1024) {
        F("只接受 5 MiB 以内的 PNG、JPEG、WebP。");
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
    app: { name: "DSH Herdr workbench", version: "0.1.0", channel: "source" },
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
        {from === "agent" ? "这是 Agent 起草的反馈，请检查内容。" : "反馈草稿仅在此窗口中保留。"}{" "}
        此源码构建不向 Herdr 发送反馈或遥测。
      </p>
      <label className="hd-field">
        <span>问题与预期（最多 4000 字符）</span>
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
        <span>联系邮箱（可选）</span>
        <input type="email" maxLength={254} value={email} onChange={(e) => E(e.target.value)} />
      </label>
      <label className="hd-field">
        <span>选择或拖入截图（最多 3 张）</span>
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
              <img alt={"截图 " + (i + 1)} src={x.url} height={56} />
              <button
                className="hd-btn-sm"
                onClick={() => {
                  URL.revokeObjectURL(x.url);
                  urls.current.delete(x.url);
                  S(images.filter((y) => y !== x));
                }}
              >
                移除
              </button>
            </div>
          ))}
        </div>
      )}
      <details className="hd-details">
        <summary>预览正文（不含日志或安装 ID）</summary>
        <pre className="hd-pre">{JSON.stringify(data, null, 2)}</pre>
      </details>
      <div className="hd-row-end">
        <button
          className="hd-primary"
          disabled={!body.trim()}
          onClick={() =>
            void navigator.clipboard.writeText(JSON.stringify(data, null, 2)).then(
              () => F("已复制正文；截图未上传。"),
              (e) => F(e instanceof Error ? e.message : String(e)),
            )
          }
        >
          <IconCopy size={13} />
          <span>复制草稿</span>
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
  return (
    <div className="hd-stack">
      <p className="hd-desc">
        连接现有 core 后，机器分组显示共享的 Space。已有 Pane
        会接回原地址；不会为了恢复画面而启动新的 Shell。
      </p>
      <div className="hd-warn-box">
        <strong>连接前请确认隔离：</strong>
        <span>
          原版订阅可能转发其他机器的事件；若无法确认测试 core
          与路由只含本机或已授权的测试机，不要点击连接。
        </span>
      </div>
      <ol className="hd-steps">
        <li>选择机器，点击「＋」创建 Space 或 Tab。</li>
        <li>从代理列表点开子任务，在预览中直接回复；点击「并到标签页」固定到布局。</li>
        <li>断开仅分离查看。要结束任务，请关闭对应窗格、标签页或空间。</li>
      </ol>
      <footer className="hd-dialog-footer">
        {connected ? (
          <>
            <button onClick={machines}>机器与登录指引</button>
            <button className="hd-primary" onClick={launch}>
              新建 Space
            </button>
          </>
        ) : (
          <button className="hd-primary" onClick={connect}>
            连接现有 core
          </button>
        )}
      </footer>
    </div>
  );
}

export function KeyHelp({ keys }: { keys: Keymap }) {
  const [q, Q] = React.useState("");
  const sections = helpRows(keys, q);
  return (
    <div className="hd-stack">
      <div className="hd-search-box hd-search-lg">
        <IconSearch size={15} className="hd-search-icon" />
        <input
          type="search"
          autoFocus
          aria-label="筛选快捷键"
          placeholder="按键、命令或说明…"
          value={q}
          onChange={(e) => Q(e.target.value)}
        />
      </div>
      <div className="hd-scroll-list">
        {!sections.length && <p className="hd-empty-inline">没有匹配的键位。</p>}
        {sections.map((section) => (
          <section key={section.section} className="hd-list-group">
            <h4>
              {sectionLabel(section.section)} · {section.rows.length}
            </h4>
            {section.rows.map((row) => (
              <div className="hd-key-row" key={section.section + "/" + row.stroke}>
                <div className="hd-key-info">
                  <strong>
                    {commandZh[row.command] ?? row.command}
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

export function Notes({ versions }: { versions: readonly NoteVersion[] }) {
  if (!versions.length) return <p className="hd-empty-inline">这个构建没有随包发行说明。</p>;
  return (
    <div className="hd-scroll-list hd-notes">
      {versions.map((version) => (
        <article key={version.version} className="hd-note-card">
          <div className="hd-note-head">
            <h3>v{version.version}</h3>
            {version.date && <small>{version.date}</small>}
            {version.spotlight && <span className="hd-badge hd-badge-accent">亮点</span>}
          </div>
          {!version.sections.length && <p className="hd-muted">此版本没有条目。</p>}
          {version.sections.map((section) => (
            <section key={section.name} className="hd-note-section">
              <h4>
                {(
                  {
                    Added: "新增",
                    Fixed: "修复",
                    Changed: "变更",
                    Removed: "移除",
                    Security: "安全",
                  } as Record<string, string>
                )[section.name] ?? section.name}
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
      <p className="hd-desc">发行说明来自随包 CHANGELOG；不联网、不标记服务端已读。</p>
    </div>
  );
}
