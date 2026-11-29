import * as React from "react";
import { IconClose } from "./Icons.tsx";

export function Modal({
  title,
  children,
  close,
  size = "md",
}: {
  title: string;
  children: React.ReactNode;
  close: () => void;
  size?: "sm" | "md" | "lg";
}) {
  const ref = React.useRef<HTMLDialogElement>(null);
  React.useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      className={`hd-dialog hd-dialog-${size}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <header className="hd-dialog-header">
        <strong>{title}</strong>
        <button className="hd-icon-btn" onClick={close} aria-label="关闭对话框" title="关闭">
          <IconClose size={15} />
        </button>
      </header>
      <div className="hd-dialog-body">{children}</div>
    </dialog>
  );
}

export function Prompt({
  text,
  initial,
  answer,
}: {
  text: string;
  initial?: string;
  answer: (v: string | null) => void;
}) {
  const [s, set] = React.useState(initial ?? "");
  const isConfirm = initial === undefined;
  return (
    <Modal size="sm" title={isConfirm ? "确认操作" : "重命名"} close={() => answer(null)}>
      <form
        className="hd-prompt-form"
        onSubmit={(e) => {
          e.preventDefault();
          answer(s);
        }}
      >
        <p className="hd-prompt-text">{text}</p>
        {!isConfirm && (
          <input
            autoFocus
            value={s}
            onFocus={(e) => e.target.select()}
            onChange={(e) => set(e.target.value)}
          />
        )}
        <footer className="hd-dialog-footer">
          <button type="button" autoFocus={isConfirm} onClick={() => answer(null)}>
            取消
          </button>
          <button className={isConfirm ? "hd-danger" : "hd-primary"}>确认</button>
        </footer>
      </form>
    </Modal>
  );
}
