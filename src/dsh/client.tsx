import * as React from "react";
import { Workbench, createTranslator, en, zh, type Translator } from "../frontend/index.ts";
import type { WorkbenchClient } from "../protocol/index.ts";
import { DSH_HOST_ENV } from "./host-env.ts";
import { createDshClient } from "./transport.ts";
import { TYPERT_REMOTE, ns } from "./typert.ts";

const panel = "herdr-workbench";

class Boundary extends React.Component<
  { children: React.ReactNode; t: Translator },
  { error?: string }
> {
  state: { error?: string } = {};
  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  render() {
    return this.state.error ? (
      <div role="alert" style={{ padding: 16 }}>
        {this.props.t("renderFailed", { error: this.state.error })}
        <button onClick={() => this.setState({ error: undefined })}>{this.props.t("retry")}</button>
      </div>
    ) : (
      this.props.children
    );
  }
}

export const inject = ["remote"];

function PanelIcon({ size }: { size: number }) {
  return (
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
  );
}

function Panel({ api, t }: { api: WorkbenchClient; t: Parameters<typeof createTranslator>[0] }) {
  const translate = createTranslator(t);
  return (
    <Boundary t={translate}>
      <Workbench api={api} host={DSH_HOST_ENV} t={translate} />
    </Boundary>
  );
}

export async function apply(ctx: any) {
  // The gateway attaches the Remote's disposer to the calling fiber.
  await ctx.remote.$mount(TYPERT_REMOTE);
  // Cordis 4.1 uses dotted child keys. 4.2 normalizes them to remote:<namespace>.
  ctx.inject(["slots", "locale", "remote", "remote." + ns], (scope: any) => {
    scope.effect(() => scope.locale.register(panel, "en", en));
    scope.effect(() => scope.locale.register(panel, "zh", zh));
    const t = scope.locale.bind(panel);
    scope.slots.inject("sidebar.panellist", () =>
      scope.slots.register(
        {
          name: "sidebar.panellist",
          id: panel,
          order: 35,
          label: () => t("name"),
        },
        PanelIcon,
      ),
    );
    scope.slots.inject("main", function* () {
      // Losing the slot alone must revoke the old panel, even if its service remains.
      const lifetime = new AbortController();
      yield () => lifetime.abort();
      const remote = scope.remote[ns];
      const api = createDshClient(() => remote, lifetime.signal);
      yield scope.slots.register(
        { name: "main", key: panel, locale: panel, inject: () => ({ api }) },
        Panel,
      );
    });
  });
}
