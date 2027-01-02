#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_WEB_CONFIG } from "./protocol.ts";
import { startWebServer, type WebServerOptions } from "./server.ts";

const HELP = `Herdr Workbench Standalone Web Server

Usage:
  npm start -- [options]
  node dist-web/server.js [options]

Options:
  --host <addr>           Bind address (default: ${DEFAULT_WEB_CONFIG.host})
  --port <num>            Port (default: ${DEFAULT_WEB_CONFIG.port})
  --base-path <prefix>    Optional subpath prefix (or env HERDR_WEB_BASE_PATH)
  --token <secret>        Auth token (or env HERDR_WEB_TOKEN; random if omitted)
  --hc-path <path>        Explicit herdr-core (hc) binary path
  --static-dir <dir>      Built web assets directory (default: ./dist-web)
  --grace-ms <ms>         Disconnected session keep-alive window (default: ${DEFAULT_WEB_CONFIG.graceMs})
  --rpc-timeout-ms <ms>   RPC timeout (default: ${DEFAULT_WEB_CONFIG.rpcTimeoutMs})
  --keepalive-ms <ms>     WS ping interval (default: ${DEFAULT_WEB_CONFIG.keepaliveMs})
  --dead-timeout-ms <ms>  Silent dead-link threshold (default: ${DEFAULT_WEB_CONFIG.deadTimeoutMs})
  --buffer-bytes <bytes>  Per-terminal resume ring buffer size (default: ${DEFAULT_WEB_CONFIG.bufferBytes})
  --history-lines <n>     Lines fetched when a buffer overflows on resume (default: ${DEFAULT_WEB_CONFIG.historyLines})
  --no-compress           Disable WS permessage-deflate compression (>= 1 KiB frames)
  --strict-origin         Enforce strict Origin header matching
  --allow-local-links     Allow revealLocalLink on server host (off by default)
  --help, -h              Show this help

Note: Stopping this server or disconnecting a browser never kills herdr-core terminals.
`;

function parseIntFlag(
  name: string,
  value: string | undefined,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`Invalid value for ${name}: ${value ?? "(missing)"}`);
  }
  return n;
}

function requireStringFlag(name: string, value: string | undefined): string {
  if (!value || value.startsWith("--")) {
    throw new Error(`Missing value for ${name}`);
  }
  return value;
}

export function parseWebCliArgs(
  argv: string[],
  env: Record<string, string | undefined>,
): WebServerOptions | "help" {
  const opts: WebServerOptions = {
    host: env.HERDR_WEB_HOST || DEFAULT_WEB_CONFIG.host,
    port: env.HERDR_WEB_PORT
      ? parseIntFlag("HERDR_WEB_PORT", env.HERDR_WEB_PORT, 0, 65535)
      : DEFAULT_WEB_CONFIG.port,
    basePath: env.HERDR_WEB_BASE_PATH || undefined,
    token: env.HERDR_WEB_TOKEN || undefined,
    hcPath: env.HERDR_WEB_HC_PATH || undefined,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--strict-origin") {
      opts.strictOrigin = true;
    } else if (arg === "--no-compress") {
      opts.compress = false;
    } else if (arg === "--allow-local-links") {
      opts.allowLocalLinks = true;
    } else if (arg === "--host") {
      opts.host = requireStringFlag("--host", argv[++i]);
    } else if (arg === "--port") {
      opts.port = parseIntFlag("--port", argv[++i], 0, 65535);
    } else if (arg === "--base-path") {
      opts.basePath = requireStringFlag("--base-path", argv[++i]);
    } else if (arg === "--token") {
      opts.token = requireStringFlag("--token", argv[++i]);
    } else if (arg === "--hc-path") {
      opts.hcPath = requireStringFlag("--hc-path", argv[++i]);
    } else if (arg === "--static-dir") {
      opts.staticDir = requireStringFlag("--static-dir", argv[++i]);
    } else if (arg === "--grace-ms") {
      opts.graceMs = parseIntFlag("--grace-ms", argv[++i], 1000);
    } else if (arg === "--rpc-timeout-ms") {
      opts.rpcTimeoutMs = parseIntFlag("--rpc-timeout-ms", argv[++i], 1000);
    } else if (arg === "--keepalive-ms") {
      opts.keepaliveMs = parseIntFlag("--keepalive-ms", argv[++i], 1000);
    } else if (arg === "--dead-timeout-ms") {
      opts.deadTimeoutMs = parseIntFlag("--dead-timeout-ms", argv[++i], 2000);
    } else if (arg === "--buffer-bytes") {
      opts.bufferBytes = parseIntFlag("--buffer-bytes", argv[++i], 4096);
    } else if (arg === "--history-lines") {
      opts.historyLines = parseIntFlag("--history-lines", argv[++i], 0);
    } else {
      throw new Error(`Unknown option: ${arg} (use --help for usage)`);
    }
  }
  return opts;
}

async function main() {
  const parsed = parseWebCliArgs(process.argv.slice(2), process.env);
  if (parsed === "help") {
    console.log(HELP);
    return;
  }

  const running = await startWebServer(parsed);
  console.log(`Herdr Workbench Web running at ${running.url}`);
  if (running.auth.generated) {
    console.log(`Generated access token (one-time print): ${running.auth.token}`);
    console.log(`Quick login URL: ${running.authUrl}`);
  } else {
    console.log("Using configured auth token (HERDR_WEB_TOKEN / --token).");
  }
  if (running.host === "0.0.0.0" || running.host === "::") {
    console.warn(
      "Warning: binding on all interfaces. Prefer SSH port forwarding / bastion tunnel in front of this server.",
    );
  }
  console.log(
    `Resilience: grace=${running.hub.graceMs}ms, rpcTimeout=${running.hub.rpcTimeoutMs}ms, keepalive=${running.hub.keepaliveMs}ms, deadTimeout=${running.hub.deadTimeoutMs}ms, buffer=${running.hub.bufferBytes}B`,
  );

  const shutdown = async () => {
    await running.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

function isMainModule(entry: string | undefined, moduleUrl: string): boolean {
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return pathToFileURL(entry).href === moduleUrl;
  }
}

if (isMainModule(process.argv[1], import.meta.url)) {
  void main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
