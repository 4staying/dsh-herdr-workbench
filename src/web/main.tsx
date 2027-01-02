import * as React from "react";
import { createRoot } from "react-dom/client";
import { createWorkbenchClient } from "../adapters/index.ts";
import { Workbench, en, zh, type MessageKey } from "../frontend/index.ts";
import type { HostEnvironment } from "../protocol/index.ts";
import { WsWorkbenchTransport, type ConnectionSnapshot } from "./ws-transport.ts";
import { resolveApiUrl } from "./url.ts";
import webCss from "./web.css";

const WEB_STYLE_ID = "hw-web-styles";
if (typeof document !== "undefined" && !document.getElementById(WEB_STYLE_ID)) {
  const el = document.createElement("style");
  el.id = WEB_STYLE_ID;
  el.textContent = webCss;
  document.head.appendChild(el);
}

const isZh = typeof navigator !== "undefined" && /^zh/i.test(navigator.language || "");
const dict = isZh ? zh : en;
const rawT = (key: string, params?: Record<string, unknown>) => {
  const template = dict[key as MessageKey] ?? en[key as MessageKey] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match,
  );
};

const WEB_HOST_ENV: HostEnvironment = {
  appName: "Herdr Workbench",
  version: typeof __HERDR_WEB_VERSION__ === "string" ? __HERDR_WEB_VERSION__ : "0.0.0",
  hostLabel: "Web",
  channel: "standalone",
  reservedStrokes: new Set(),
  supportsHostTheme: false,
};

function extractHashToken(): string | null {
  if (typeof window === "undefined") return null;
  const hash = window.location.hash;
  if (!hash) return null;
  const match = /(?:^|[#&])token=([^&]+)/.exec(hash);
  if (!match) return null;
  try {
    const token = decodeURIComponent(match[1]!);
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    return token;
  } catch {
    return null;
  }
}

async function fetchSessionAuth(): Promise<boolean | null> {
  try {
    const res = await fetch(resolveApiUrl("api/session"), {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (res.status === 401) return false;
    if (!res.ok) return null; // 502/504/proxy blip: never log user out.
    const data = (await res.json()) as { authenticated?: boolean };
    return data.authenticated === true;
  } catch {
    return null; // Network blip: never log user out.
  }
}

async function loginWithToken(token: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(resolveApiUrl("api/auth"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
    if (res.ok) return { ok: true };
    if (res.status === 401) return { ok: false, error: rawT("webAuthInvalid") };
    return { ok: false, error: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function formatRtt(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function NetworkBadge({
  snap,
  onReconnect,
  onLogout,
}: {
  snap: ConnectionSnapshot;
  onReconnect: () => void;
  onLogout: () => void;
}) {
  const [, forceTick] = React.useReducer((n) => n + 1, 0);
  React.useEffect(() => {
    if (snap.health !== "reconnecting" || !snap.nextRetryAt) return;
    const t = setInterval(forceTick, 1000);
    return () => clearInterval(t);
  }, [snap.health, snap.nextRetryAt]);

  const showEchoWait =
    snap.pendingEchoMs >= 1500 &&
    (snap.health === "slow" || (snap.rttMs !== null && snap.rttMs >= 500));

  const cls =
    snap.health === "online" && !showEchoWait
      ? "hw-net-strip hw-net-online"
      : snap.health === "slow" || showEchoWait
        ? "hw-net-strip hw-net-slow"
        : "hw-net-strip hw-net-reconnecting";

  let label = rawT("webNetOnline");
  if ((snap.health === "online" || snap.health === "slow") && showEchoWait) {
    label = rawT("webNetEchoWait", { rtt: formatRtt(snap.pendingEchoMs) });
  } else if (snap.health === "online" && snap.rttMs !== null) {
    label = `${rawT("webNetOnline")} · ${formatRtt(snap.rttMs)}`;
  } else if (snap.health === "slow") {
    label =
      snap.rttMs !== null && snap.rttMs >= 2000
        ? rawT("webNetSlowRtt", { rtt: formatRtt(snap.rttMs) })
        : rawT("webNetSlowWaiting", { sec: Math.max(1, Math.round(snap.silentMs / 1000)) });
  } else if (snap.health === "reconnecting") {
    const waitSec = snap.nextRetryAt
      ? Math.max(0, Math.ceil((snap.nextRetryAt - Date.now()) / 1000))
      : 0;
    label = rawT("webNetReconnecting", { attempt: Math.max(1, snap.attempt), sec: waitSec });
  } else if (snap.health === "connecting") {
    label = rawT("connecting");
  }

  return (
    <>
      <span className={cls} role="status" aria-live="polite">
        <span className="hw-net-dot" />
        <span>{label}</span>
      </span>
      {(snap.health === "reconnecting" || snap.health === "slow") && (
        <button className="hw-net-btn" onClick={onReconnect} type="button">
          {rawT("webReconnectNow")}
        </button>
      )}
      <button className="hw-net-btn" onClick={onLogout} type="button">
        {rawT("webLogout")}
      </button>
    </>
  );
}

function AuthenticatedWorkbench({ onLogout }: { onLogout: () => void }) {
  const bundle = React.useMemo(() => {
    const transport = new WsWorkbenchTransport({
      checkAuth: fetchSessionAuth,
      onAuthRequired: onLogout,
    });
    const client = createWorkbenchClient(transport);
    return { transport, client };
  }, [onLogout]);

  const [snap, setSnap] = React.useState<ConnectionSnapshot>(() => bundle.transport.getSnapshot());
  React.useEffect(() => {
    const unsub = bundle.transport.subscribe(setSnap);
    return () => {
      unsub();
      bundle.transport.dispose();
    };
  }, [bundle]);

  const handleLogout = React.useCallback(async () => {
    try {
      await fetch(resolveApiUrl("api/logout"), { method: "POST", credentials: "same-origin" });
    } catch {}
    onLogout();
  }, [onLogout]);

  // Auto-mark connected so the standalone web app attaches straight away without a welcome click.
  React.useState(() => {
    try {
      sessionStorage.setItem("herdr.connected", "true");
    } catch {}
    return true;
  });

  return (
    <Workbench
      api={bundle.client}
      host={WEB_HOST_ENV}
      t={rawT}
      headerExtra={
        <NetworkBadge
          snap={snap}
          onReconnect={() => bundle.transport.reconnectNow()}
          onLogout={() => void handleLogout()}
        />
      }
    />
  );
}

function App() {
  const [phase, setPhase] = React.useState<"checking" | "login" | "ready">("checking");
  const [token, setToken] = React.useState("");
  const [error, setError] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);

  React.useEffect(() => {
    let active = true;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let backoffMs = 1200;

    const probeSession = async () => {
      const authed = await fetchSessionAuth();
      if (!active) return;
      if (authed === true) {
        setPhase("ready");
      } else if (authed === false) {
        setPhase("login");
      } else {
        // Proxy 502/504/timeout: NEVER kick the user to the login gate.
        // Keep retrying quietly with bounded exponential backoff.
        const delay = backoffMs;
        backoffMs = Math.min(15_000, Math.round(backoffMs * 1.6));
        retryTimer = setTimeout(() => void probeSession(), delay);
      }
    };

    void (async () => {
      const hashToken = extractHashToken();
      if (hashToken) {
        const res = await loginWithToken(hashToken);
        if (!active) return;
        if (res.ok) {
          setPhase("ready");
          return;
        }
        setError(res.error || rawT("webAuthInvalid"));
        setPhase("login");
        return;
      }
      await probeSession();
    })();
    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token.trim() || submitting) return;
    setSubmitting(true);
    setError("");
    const res = await loginWithToken(token.trim());
    setSubmitting(false);
    if (res.ok) {
      setToken("");
      setPhase("ready");
    } else {
      setError(res.error || rawT("webAuthInvalid"));
    }
  };

  const handleLogout = React.useCallback(() => setPhase("login"), []);

  if (phase === "checking") {
    return (
      <div className="hw-gate">
        <div className="hw-card">
          <h1>Herdr Workbench</h1>
          <p>{rawT("loading")}</p>
        </div>
      </div>
    );
  }

  if (phase === "login") {
    return (
      <div className="hw-gate">
        <div className="hw-card">
          <h1>Herdr Workbench</h1>
          <p>{rawT("webAuthPrompt")}</p>
          <form className="hw-form" onSubmit={(e) => void handleSubmit(e)}>
            <input
              className="hw-input"
              type="password"
              autoFocus
              autoComplete="current-password"
              placeholder={rawT("webAuthPlaceholder")}
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
            {error && (
              <div className="hw-error" role="alert">
                {error}
              </div>
            )}
            <button className="hw-btn" type="submit" disabled={submitting || !token.trim()}>
              {submitting ? rawT("loading") : rawT("webAuthSubmit")}
            </button>
          </form>
        </div>
      </div>
    );
  }

  return <AuthenticatedWorkbench onLogout={handleLogout} />;
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<App />);
}
