import { basename } from "node:path";

export const psWord = (s: string) => `'${s.replace(/['‘’‚‛]/g, "$&$&")}'`;
const posixWord = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
export function remoteShell(
  posix: string,
  fish: string,
  fallback: string,
  args: string[],
): string[] {
  // Only constant scripts are interpolated. Every user value follows sh's $0.
  const script =
    'shell=${SHELL:-/bin/sh}\ncase "${shell##*/}" in\n' +
    ` fish) exec "$shell" -lic ${posixWord(fish)} "$shell" "$@" ;;\n` +
    ` sh|bash|zsh|dash|ksh) exec "$shell" -lic ${posixWord(posix)} "$shell" "$@" ;;\n` +
    ` *) exec sh -c ${posixWord(fallback)} sh "$@" ;;\nesac`;
  return ["sh", "-c", script, "sh", ...args];
}
export function winLaunch(words: string[], remote: boolean, shell = "powershell.exe") {
  return [
    shell,
    ...(remote ? ["-NoLogo"] : []),
    "-NoExit",
    "-Command",
    `& ${words.map(psWord).join(" ")}`,
  ];
}
export function launchArgv(
  words: string[],
  remote: boolean,
  platform = process.platform,
  shell = process.env.SHELL || "/bin/sh",
): string[] {
  if (!words.length) return [];
  if (remote)
    return remoteShell(
      '"$@"; exec "$0" -li',
      "command $argv[2..]; exec $argv[1] -li",
      '"$@"; exec "${SHELL:-sh}" -i',
      words,
    );
  if (platform === "win32")
    return winLaunch(
      words,
      false,
      process.env.COMSPEC?.toLowerCase().endsWith("powershell.exe")
        ? process.env.COMSPEC
        : "powershell.exe",
    );
  const name = basename(shell);
  if (!["fish", "sh", "bash", "zsh", "dash", "ksh"].includes(name))
    return ["/bin/sh", "-c", '"$@"; exec "$0" -i', shell, ...words];
  const mode = platform === "darwin" ? "-li" : "-i",
    script =
      name === "fish" ? `command $argv[2..]; exec $argv[1] ${mode}` : `"$@"; exec "$0" ${mode}`;
  return [shell, `${mode}c`, script, shell, ...words];
}
export function agentProbe(
  commands: string[],
  remote: boolean,
  platform = process.platform,
  shell = process.env.SHELL || "/bin/sh",
) {
  const posix =
    'for c; do unalias -- "$c" 2>/dev/null; command -v "$c" >/dev/null 2>&1 && printf \'herdr-has:%s\\n\' "$c"; done; printf \'\\nherdr-check-complete\\n\'';
  const fish =
    "for c in $argv[2..]; command -v $c >/dev/null 2>&1; and printf 'herdr-has:%s\\n' $c; end; printf '\\nherdr-check-complete\\n'";
  if (remote) return remoteShell(posix, fish, posix, commands);
  if (platform === "win32") return winProbe(commands);
  const sh = ["bash", "zsh", "fish", "sh", "dash", "ksh"].includes(basename(shell))
    ? shell
    : "/bin/sh";
  return [
    sh,
    platform === "darwin" ? "-lic" : "-ic",
    basename(sh) === "fish" ? fish : posix,
    sh,
    ...commands,
  ];
}
export function winProbe(commands: string[]) {
  return [
    "powershell.exe",
    "-NoLogo",
    "-Command",
    `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); foreach($c in @(${commands.map(psWord).join(",")})){ if(Get-Command $c -ErrorAction SilentlyContinue){ "herdr-has:$c" } }; "herdr-check-complete"`,
  ];
}
