import * as React from "react";
import { useT } from "../i18n.ts";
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
  const t = useT();
  const ref = React.useRef<HTMLDialogElement>(null);
  // Close before React removes the dialog so the browser can restore focus.
  React.useLayoutEffect(() => {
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
        <button
          className="hd-icon-btn"
          onClick={close}
          aria-label={t("closeDialog")}
          title={t("close")}
        >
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
  autoFocus = true,
}: {
  text: string;
  initial?: string;
  answer: (v: string | null) => void;
  autoFocus?: boolean;
}) {
  const t = useT();
  const [s, set] = React.useState(initial ?? "");
  const isConfirm = initial === undefined;
  const cancel = React.useRef<HTMLButtonElement>(null);
  const input = React.useRef<HTMLInputElement>(null);
  // React autoFocus runs before showModal(), while the dialog is still hidden.
  React.useLayoutEffect(() => {
    const target = isConfirm ? cancel.current : autoFocus ? input.current : null;
    target?.focus({ preventScroll: true });
  }, [isConfirm, autoFocus]);
  return (
    <Modal
      size="sm"
      title={isConfirm ? t("confirmAction") : t("rename")}
      close={() => answer(null)}
    >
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
            ref={input}
            value={s}
            onFocus={(e) => e.target.select()}
            onChange={(e) => set(e.target.value)}
          />
        )}
        <footer className="hd-dialog-footer">
          <button type="button" ref={cancel} onClick={() => answer(null)}>
            {t("cancel")}
          </button>
          <button className={isConfirm ? "hd-danger" : "hd-primary"}>{t("confirm")}</button>
        </footer>
      </form>
    </Modal>
  );
}
