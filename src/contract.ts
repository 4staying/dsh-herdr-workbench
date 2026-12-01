import {
  array,
  boolean,
  custom,
  discriminatedUnion,
  enum as zEnum,
  literal,
  number,
  partialRecord,
  strictObject,
  string,
  tuple,
  uuid,
  type infer as ZodInfer,
  type ZodType,
} from "zod";
export const pkg = "@local/dsh-herdr-workbench",
  ns = "herdrWorkbench";
const controls = /[\u0000-\u001f\u007f-\u009f]/u;
const str = string()
    .max(8192)
    .refine((s) => !s.includes("\0")),
  machine = string()
    .max(255)
    .refine(
      (s) =>
        s === "" || (s.trim() === s && !s.startsWith("-") && !s.includes("/") && !controls.test(s)),
      "Invalid machine name",
    );
const terminal = string()
  .min(1)
  .max(512)
  .refine((s) => {
    if (controls.test(s)) return false;
    const parts = s.split("/");
    if (parts.length > 2) return false;
    if (parts.length === 2) {
      const m = parts[0]!;
      if (!m || m.trim() !== m || m.startsWith("-")) return false;
    }
    const id = parts.at(-1)!;
    return id.length > 0 && id.length <= 64 && !id.startsWith("-") && !/\s/.test(id);
  }, "Invalid terminal address");
const obj = strictObject,
  integer = number().int().safe().nonnegative(),
  dimension = integer.min(1).max(65535);
type Json = null | boolean | string | number | Json[] | { [k: string]: Json };
// z.record/z.json rebuild objects and may silently drop keys such as __proto__.
function isJson(x: unknown, depth = 0): x is Json {
  if (depth > 256) return false;
  if (x === null || typeof x === "boolean" || typeof x === "string") return true;
  if (typeof x === "number")
    return Number.isFinite(x) && (!Number.isInteger(x) || Number.isSafeInteger(x));
  if (typeof x !== "object") return false;
  if (Array.isArray(x)) return x.every((a) => isJson(a, depth + 1));
  return (
    [null, Object.prototype].includes(Object.getPrototypeOf(x)) &&
    Object.values(x).every((a) => isJson(a, depth + 1))
  );
}
const json = custom<Json>(isJson, "Expected lossless JSON"),
  dict = custom<Record<string, Json>>(
    (x) => x !== null && !Array.isArray(x) && typeof x === "object" && isJson(x),
    "Expected lossless JSON object",
  );
const base64 = (max: number) =>
  string()
    .max(max)
    .refine((s) => s.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(s), "Invalid base64");
export const uplink = discriminatedUnion("kind", [
  obj({
    kind: literal("input"),
    data: base64(48 * 1024),
    automatic: boolean(),
  }),
  obj({ kind: literal("resize"), cols: dimension, rows: dimension }),
  obj({ kind: literal("focus"), active: boolean() }),
  obj({
    kind: literal("facts"),
    display: obj({
      fg: string().regex(/^#[0-9a-f]{6}$/i),
      bg: string().regex(/^#[0-9a-f]{6}$/i),
      cursor: string().regex(/^#[0-9a-f]{6}$/i),
      cell: tuple([dimension.max(512), dimension.max(512)]),
    }),
  }),
]);
export const schemas = {
  hello: obj({}),
  machines: obj({}),
  watch: obj({}),
  getTerminal: obj({ terminal }),
  revealLocalLink: obj({ terminal, path: str }),
  programs: obj({}),
  attach: obj({
    terminal,
    cols: dimension,
    rows: dimension,
    display: obj({
      fg: string().regex(/^#[0-9a-f]{6}$/i),
      bg: string().regex(/^#[0-9a-f]{6}$/i),
      cursor: string().regex(/^#[0-9a-f]{6}$/i),
      cell: tuple([dimension.max(512), dimension.max(512)]),
    }).optional(),
  }),
  docGet: obj({ machine }),
  docSet: obj({ machine, version: integer, value: dict }),
  run: obj({
    machine,
    follow: boolean().optional(),
    cwd: str.optional(),
    argv: array(str).min(1).max(256).optional(),
    task: str.optional(),
    space: str,
    tab: str,
  }),
  label: obj({
    terminal,
    labels: partialRecord(
      zEnum(["herdr.space", "herdr.tab", "herdr.seen", "herdr.pinned", "herdr.right-click"]),
      str,
    ),
  }),
  keep: obj({ terminal, kept: boolean() }),
  kill: obj({
    terminal,
    mode: zEnum(["close", "explicit"]).optional(),
    placed: array(terminal).max(20000).optional(),
  }),
  sshHosts: obj({}),
  coreCandidates: obj({ refresh: boolean().optional() }),
  selectCore: obj({ path: str }),
  coreStatus: obj({}),
  checkCoreUpdate: obj({}),
  machineRepair: obj({ machine }),
  machineAdd: obj({ target: str }),
  machineRename: obj({ machine, name: str }),
  machineRemove: obj({ machine }),
  machineUpdate: obj({ machine }),
  coreUpdate: obj({}),
  installedAgents: obj({
    machine,
    commands: array(
      string()
        .min(1)
        .max(1024)
        .refine((s) => !s.startsWith("-") && !controls.test(s), "Invalid agent executable"),
    ).max(128),
  }),
  folders: obj({ machine, path: str }),
  pasteFile: obj({ terminal, name: str, data: base64(16 * 1024 * 1024) }),
  screen: obj({ id: uuid() }),
  screens: obj({}),
  execute: obj({ id: uuid(), command: str, args: dict }),
  reply: obj({ id: uuid(), ticket: uuid(), ok: boolean(), value: json }),
};
export type Method = keyof typeof schemas;
export type Input<K extends Method> = ZodInfer<(typeof schemas)[K]>;
const codec = (typeSymbol: string, schema: ZodType) => ({
  mode: "strict",
  typeSymbol,
  create: () => schema,
});
const stream = new Set<Method>(["watch", "attach", "screen"]);
// Compile both faces from the same bounded, closed input definitions. No SRC fallback.
export const descriptors = (Object.keys(schemas) as Method[]).map((method) => {
  const c = codec(`${method}.request`, schemas[method]),
    endpoint = `${ns}/${method}`;
  return {
    id: `${pkg}#${endpoint}`,
    namespace: ns,
    service: ns,
    method,
    invocation: { kind: "direct" },
    parameters: [
      {
        name: "request",
        wire: "request",
        source: "json",
        codec: c,
        strictCodec: c,
      },
    ],
    result: codec(`${method}.result`, json),
    ...(stream.has(method) ? { mode: "stream", cancellation: { parameter: "signal" } } : {}),
    ...(method === "attach" ? { uplink: { codec: codec("terminal.input", uplink) } } : {}),
    input: () => ({ create: () => obj({ request: schemas[method] }) }),
    invoke: (remote: any, input: any, signal?: AbortSignal) =>
      stream.has(method)
        ? remote[ns][method](input.request, signal)
        : remote[ns][method](input.request),
  };
});
export const TYPERT_REMOTE = {
  package: pkg,
  descriptors,
  methods: Object.fromEntries(descriptors.map((d) => [`${ns}/${d.method}`, d])),
};
export const TYPERT = {
  package: pkg,
  face: "host",
  schemas: [],
  invocations: descriptors,
  model: {
    services: [
      {
        key: ns,
        exportName: "HerdrWorkbench",
        tags: [],
        members: descriptors.map((d) => ({
          name: d.method,
          kind: "method",
          signature: `${d.method}(request${d.mode ? ", signal: AbortSignal" : ""})`,
        })),
        types: [],
      },
    ],
    events: [],
    objects: [],
  },
};
