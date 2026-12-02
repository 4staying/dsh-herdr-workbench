import { stat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve, isAbsolute, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
// Revealing is intentionally narrower than launching the target (which might itself be executable).
export async function resolveLocalLink(terminal: string, raw: string, cwd: string) {
  if (!terminal || terminal.includes("/"))
    throw Error("Remote terminal paths are not paths on this computer");
  if (!raw || /[\x00-\x1f\x7f]/u.test(raw) || /^(?:\\\\|\/\/)/.test(raw))
    throw Error("Not a local path");
  let p = raw;
  if (/^file:/i.test(p)) {
    const url = new URL(p);
    if (url.hostname && url.hostname !== "localhost") throw Error("Not a local file URL");
    p = fileURLToPath(url);
  } else if (/^(?:~|\$HOME)\//.test(p)) p = resolve(homedir(), p.slice(p.indexOf("/") + 1));
  else if (!isAbsolute(p) && !isAbsolute(cwd))
    throw Error("No local working directory for this link");
  p = resolve(cwd || ".", p);
  try {
    return await realpath(p);
  } catch {
    const trimmed = p.replace(/(?::\d+(?::\d+)?(?:-\d+)?|#L\d+(?:-L?\d+)?)$/, "");
    if (trimmed === p) throw Error("Path does not exist");
    return realpath(trimmed);
  }
}
export async function revealLink(terminal: string, raw: string, cwd: string) {
  const path = await resolveLocalLink(terminal, raw, cwd),
    dir = (await stat(path)).isDirectory() ? path : dirname(path);
  const run = promisify(execFile);
  const os = process.platform;
  if (os === "darwin") await run("/usr/bin/open", ["-R", path], { timeout: 8000 });
  else if (os === "win32")
    await run("explorer.exe", [dir], { timeout: 8000 }).catch((e) => {
      if (e.code !== 1) throw e;
    });
  else await run("xdg-open", [dir], { timeout: 8000 });
  return { path };
}
