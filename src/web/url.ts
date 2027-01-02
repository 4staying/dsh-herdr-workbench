/**
 * Resolves the base URL of the running standalone Web app so API calls and
 * WebSocket upgrades work identically at `/` and behind subpath port-forwarding
 * proxies such as `https://bastion.example/proxy/48698/`.
 */
export function resolveAppBase(href?: string, moduleUrl?: string): URL {
  const rawHref =
    href ??
    (typeof globalThis.location !== "undefined" ? globalThis.location.href : "http://localhost/");
  const fallback = new URL(rawHref);
  fallback.search = "";
  fallback.hash = "";
  if (!fallback.pathname.endsWith("/")) {
    const lastSegment = fallback.pathname.split("/").at(-1) ?? "";
    if (/\.[A-Za-z0-9]+$/.test(lastSegment)) {
      fallback.pathname = fallback.pathname.slice(0, fallback.pathname.lastIndexOf("/") + 1) || "/";
    } else {
      fallback.pathname += "/";
    }
  }

  const hasPageOrigin =
    (href !== undefined || typeof globalThis.location !== "undefined") &&
    /^https?:$/i.test(fallback.protocol);
  const mod = moduleUrl ?? (typeof import.meta !== "undefined" ? import.meta.url : undefined);
  if (typeof mod === "string" && /^https?:\/\//i.test(mod)) {
    try {
      const u = new URL(mod);
      if (!hasPageOrigin || u.origin === fallback.origin) {
        u.search = "";
        u.hash = "";
        const assetsIdx = u.pathname.lastIndexOf("/assets/");
        if (assetsIdx >= 0) {
          u.pathname = u.pathname.slice(0, assetsIdx + 1);
          return u;
        }
        return new URL("./", u);
      }
    } catch {
      // Fall through to location.href fallback.
    }
  }

  return fallback;
}

export function resolveApiUrl(path: string, base?: URL): string {
  const clean = path.replace(/^\/+/, "");
  return new URL(clean, base ?? resolveAppBase()).toString();
}

export function resolveWsUrl(base?: URL): string {
  const u = new URL("ws", base ?? resolveAppBase());
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  return u.toString();
}
