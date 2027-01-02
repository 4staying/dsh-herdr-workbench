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

function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) out.set(key, val);
  }
  return out;
}

function isSecureRequest(req: IncomingMessage): boolean {
  const proto = req.headers["x-forwarded-proto"];
  if (typeof proto === "string" && proto.split(",")[0]?.trim().toLowerCase() === "https") {
    return true;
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
    const cookies = parseCookies(req.headers.cookie);
    const id = cookies.get(SESSION_COOKIE_NAME);
    if (id) this.sessions.delete(id);
  }

  getSessionId(req: IncomingMessage): string | undefined {
    const cookies = parseCookies(req.headers.cookie);
    return cookies.get(SESSION_COOKIE_NAME);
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
    return this.verifySessionId(this.getSessionId(req), now);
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

  buildSetCookie(sessionId: string, req: IncomingMessage): string {
    const maxAgeSec = Math.max(1, Math.floor(this.ttlMs / 1000));
    const parts = [
      `${SESSION_COOKIE_NAME}=${sessionId}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${maxAgeSec}`,
    ];
    if (isSecureRequest(req)) parts.push("Secure");
    return parts.join("; ");
  }

  buildClearCookie(req: IncomingMessage): string {
    const parts = [`${SESSION_COOKIE_NAME}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
    if (isSecureRequest(req)) parts.push("Secure");
    return parts.join("; ");
  }

  pruneExpired(now = Date.now()): void {
    for (const [id, record] of this.sessions) {
      if (record.expiresAt <= now) this.sessions.delete(id);
    }
  }
}
