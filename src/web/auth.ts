import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

export const SESSION_COOKIE_NAME = "herdr_web_session";
export const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 1024;

interface SessionRecord {
  createdAt: number;
  expiresAt: number;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function generateAuthToken(): string {
  return randomBytes(24).toString("base64url");
}

function parseCookieValues(header: string | undefined, name: string): string[] {
  const out: string[] = [];
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key === name && val) out.push(val);
  }
  return out;
}

function normalizeCookiePath(raw?: string): string {
  if (!raw) return "/";
  const trimmed = raw.trim();
  if (
    !trimmed ||
    !trimmed.startsWith("/") ||
    /[\s;\\\x00-\x1f\x7f]/.test(trimmed) ||
    trimmed.split("/").includes("..")
  ) {
    return "/";
  }
  const cleaned = trimmed.replace(/\/+$/, "");
  return cleaned || "/";
}

function isSecureRequest(req: IncomingMessage): boolean {
  const proto = req.headers["x-forwarded-proto"];
  if (typeof proto === "string" && proto.split(",")[0]?.trim().toLowerCase() === "https") {
    return true;
  }
  const forwarded = req.headers.forwarded;
  if (typeof forwarded === "string") {
    const first = forwarded.split(",")[0] ?? "";
    if (/\bproto=https\b/i.test(first)) return true;
  }
  const socket = req.socket as { encrypted?: boolean } | undefined;
  return socket?.encrypted === true;
}

export interface WebAuthOptions {
  token?: string;
  ttlMs?: number;
  strictOrigin?: boolean;
}

/**
 * Lightweight token authentication tailored for deployments behind a bastion
 * host or trusted tunnel. Uses timing-safe comparison and long-lived HttpOnly
 * session cookies so transient disconnects never force users to log in again.
 * Intentionally avoids aggressive per-IP rate limiting because bastion users
 * commonly share a single egress IP.
 */
export class WebAuth {
  readonly token: string;
  readonly generated: boolean;
  readonly ttlMs: number;
  readonly strictOrigin: boolean;
  private readonly tokenDigest: Buffer;
  private readonly sessions = new Map<string, SessionRecord>();

  constructor(options: WebAuthOptions = {}) {
    const supplied = options.token?.trim();
    this.token = supplied && supplied.length > 0 ? supplied : generateAuthToken();
    this.generated = !supplied;
    this.ttlMs = options.ttlMs ?? DEFAULT_SESSION_TTL_MS;
    this.strictOrigin = options.strictOrigin === true;
    this.tokenDigest = sha256(this.token);
  }

  verifyToken(candidate: unknown): boolean {
    if (typeof candidate !== "string" || candidate.length === 0 || candidate.length > 4096) {
      return false;
    }
    const candidateDigest = sha256(candidate.trim());
    return timingSafeEqual(this.tokenDigest, candidateDigest);
  }

  createSession(now = Date.now()): string {
    this.pruneExpired(now);
    if (this.sessions.size >= MAX_SESSIONS) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey) this.sessions.delete(oldestKey);
    }
    const id = randomBytes(32).toString("base64url");
    this.sessions.set(id, {
      createdAt: now,
      expiresAt: now + this.ttlMs,
    });
    return id;
  }

  revokeSession(sessionId: string | undefined): void {
    if (sessionId) this.sessions.delete(sessionId);
  }

  revokeFromRequest(req: IncomingMessage): void {
    for (const id of this.getSessionIds(req)) {
      this.sessions.delete(id);
    }
  }

  getSessionIds(req: IncomingMessage): string[] {
    return parseCookieValues(req.headers.cookie, SESSION_COOKIE_NAME);
  }

  getSessionId(req: IncomingMessage): string | undefined {
    return this.getSessionIds(req)[0];
  }

  verifySessionId(sessionId: string | undefined, now = Date.now()): boolean {
    if (!sessionId) return false;
    const record = this.sessions.get(sessionId);
    if (!record) return false;
    if (record.expiresAt <= now) {
      this.sessions.delete(sessionId);
      return false;
    }
    return true;
  }

  isAuthenticated(req: IncomingMessage, now = Date.now()): boolean {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string") {
      const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
      if (match && this.verifyToken(match[1])) return true;
    }
    return this.getSessionIds(req).some((id) => this.verifySessionId(id, now));
  }

  checkOrigin(req: IncomingMessage): boolean {
    if (!this.strictOrigin) return true;
    const origin = req.headers.origin;
    if (!origin) return true;
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      return false;
    }
    const forwardedHost = req.headers["x-forwarded-host"];
    const expectedHost =
      (typeof forwardedHost === "string" ? forwardedHost.split(",")[0]?.trim() : undefined) ||
      req.headers.host;
    if (!expectedHost) return false;
    return parsed.host.toLowerCase() === expectedHost.toLowerCase();
  }

  buildSetCookie(sessionId: string, req: IncomingMessage, cookiePath?: string): string {
    const maxAgeSec = Math.max(1, Math.floor(this.ttlMs / 1000));
    const parts = [
      `${SESSION_COOKIE_NAME}=${sessionId}`,
      `Path=${normalizeCookiePath(cookiePath)}`,
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${maxAgeSec}`,
    ];
    if (isSecureRequest(req)) parts.push("Secure");
    return parts.join("; ");
  }

  buildClearCookie(req: IncomingMessage, cookiePath?: string): string {
    const parts = [
      `${SESSION_COOKIE_NAME}=`,
      `Path=${normalizeCookiePath(cookiePath)}`,
      "HttpOnly",
      "SameSite=Lax",
      "Max-Age=0",
    ];
    if (isSecureRequest(req)) parts.push("Secure");
    return parts.join("; ");
  }

  pruneExpired(now = Date.now()): void {
    for (const [id, record] of this.sessions) {
      if (record.expiresAt <= now) this.sessions.delete(id);
    }
  }
}
