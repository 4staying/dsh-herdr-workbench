import * as React from "react";
import { Workbench, createTranslator, en, zh, type Translator } from "../frontend/index.ts";
import type { WorkbenchClient } from "../protocol/index.ts";
import { DSH_HOST_ENV } from "./host-env.ts";
import { createDshClient } from "./transport.ts";
import { TYPERT_REMOTE, ns } from "./typert.ts";

const panel = "herdr-workbench";

class Boundary extends React.Component<
  { children: React.ReactNode; report: (e: unknown) => void; t: Translator },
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
        {this.props.t("renderFailed", { error: this.state.error })}
        <button onClick={() => this.setState({})}>{this.props.t("retry")}</button>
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
    if (typeof document !== "undefined") {
      document.getElementById("hd-workbench-styles")?.remove();
    }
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

  const mountUi = (scope: any, api: WorkbenchClient) => {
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
      scope.slots.register({ name: "main", key: panel, locale: panel }, (p: any) => {
        const translate = createTranslator(p.t ?? t);
        return (
          <Boundary
            t={translate}
            report={(e) => {
              try {
                console.error("[herdr-workbench] render failed", e);
              } catch {}
            }}
          >
            <Workbench api={api} host={DSH_HOST_ENV} t={translate} />
          </Boundary>
        );
      }),
    );
  };

  if (unmount) {
    try {
      ctx.inject(["remote." + ns], (inner: any) => {
        const api = createDshClient(() => inner.remote[ns]);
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
      createDshClient(() => {
        throw Error("Workbench backend remote mount failed: " + message);
      }),
    );
  }
}
