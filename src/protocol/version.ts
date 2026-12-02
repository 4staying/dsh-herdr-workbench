/** Compare core versions like the native updater: numeric triples, then a
 * prerelease ("rc") comparing below the release and above a shorter one. */
export function versionCompare(a: string, b: string): number {
  const parse = (s: string) => /^(?:hc )?(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+.*)?$/.exec(s);
  const x = parse(a),
    y = parse(b);
  if (!x || !y) throw new Error("Invalid core version");
  for (let i = 1; i <= 3; i++) if (+x[i] !== +y[i]) return +x[i] - +y[i];
  if (x[4] === y[4]) return 0;
  if (!x[4]) return 1;
  if (!y[4]) return -1;
  const l = x[4].split("."),
    r = y[4].split(".");
  for (let i = 0; i < Math.max(l.length, r.length); i++) {
    if (l[i] === r[i]) continue;
    if (l[i] === undefined) return -1;
    if (r[i] === undefined) return 1;
    const aNum = /^\d+$/.test(l[i]),
      bNum = /^\d+$/.test(r[i]);
    return aNum && bNum ? +l[i] - +r[i] : aNum !== bNum ? (aNum ? -1 : 1) : l[i] < r[i] ? -1 : 1;
  }
  return 0;
}
