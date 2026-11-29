import { z } from "zod";
export const pkg = "@local/dsh-herdr-workbench",
  ns = "herdrWorkbench";
const controls = /[\u0000-\u001f\u007f-\u009f]/u;
const str = z
    .string()
    .max(8192)
    .refine((s) => !s.includes("\0")),
  machine = z
    .string()
    .max(255)
    .refine(
      (s) =>
        s === "" || (s.trim() === s && !s.startsWith("-") && !s.includes("/") && !controls.test(s)),
      "Invalid machine name",
    );
const terminal = z
  .string()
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
const obj = z.strictObject,
  integer = z.number().int().safe().nonnegative(),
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
const json = z.custom<Json>(isJson, "Expected lossless JSON"),
  dict = z.custom<Record<string, Json>>(
    (x) => x !== null && !Array.isArray(x) && typeof x === "object" && isJson(x),
    "Expected lossless JSON object",
  );
const base64 = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => s.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(s), "Invalid base64");
export const uplink = z.discriminatedUnion("kind", [
  obj({
    kind: z.literal("input"),
    data: base64(48 * 1024),
    automatic: z.boolean(),
  }),
  obj({ kind: z.literal("resize"), cols: dimension, rows: dimension }),
  obj({ kind: z.literal("focus"), active: z.boolean() }),
  obj({
    kind: z.literal("facts"),
    display: obj({
      fg: z.string().regex(/^#[0-9a-f]{6}$/i),
      bg: z.string().regex(/^#[0-9a-f]{6}$/i),
      cursor: z.string().regex(/^#[0-9a-f]{6}$/i),
      cell: z.tuple([dimension.max(512), dimension.max(512)]),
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
      fg: z.string().regex(/^#[0-9a-f]{6}$/i),
      bg: z.string().regex(/^#[0-9a-f]{6}$/i),
      cursor: z.string().regex(/^#[0-9a-f]{6}$/i),
      cell: z.tuple([dimension.max(512), dimension.max(512)]),
    }).optional(),
  }),
  docGet: obj({ machine }),
  docSet: obj({ machine, version: integer, value: dict }),
  run: obj({
    machine,
    follow: z.boolean().optional(),
    cwd: str.optional(),
    argv: z.array(str).min(1).max(256).optional(),
    task: str.optional(),
    space: str,
    tab: str,
  }),
  label: obj({
    terminal,
    labels: z.partialRecord(
      z.enum(["herdr.space", "herdr.tab", "herdr.seen", "herdr.pinned", "herdr.right-click"]),
      str,
    ),
  }),
  keep: obj({ terminal, kept: z.boolean() }),
  kill: obj({
    terminal,
    mode: z.enum(["close", "explicit"]).optional(),
    placed: z.array(terminal).max(20000).optional(),
  }),
  sshHosts: obj({}),
  coreCandidates: obj({ refresh: z.boolean().optional() }),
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
    commands: z
      .array(
        z
          .string()
          .min(1)
          .max(1024)
          .refine((s) => !s.startsWith("-") && !controls.test(s), "Invalid agent executable"),
      )
      .max(128),
  }),
  folders: obj({ machine, path: str }),
  pasteFile: obj({ terminal, name: str, data: base64(16 * 1024 * 1024) }),
  screen: obj({ id: z.uuid() }),
  screens: obj({}),
  execute: obj({ id: z.uuid(), command: str, args: dict }),
  reply: obj({ id: z.uuid(), ticket: z.uuid(), ok: z.boolean(), value: json }),
};
export type Method = keyof typeof schemas;
export type Input<K extends Method> = z.infer<(typeof schemas)[K]>;
const codec = (typeSymbol: string, schema: z.ZodType) => ({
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
