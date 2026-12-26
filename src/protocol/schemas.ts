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
} from "zod";

export const PROTOCOL_VERSION = "1.0" as const;

const controls = /[\u0000-\u001f\u007f-\u009f]/u;

const str = string()
  .max(8192)
  .refine((s) => !s.includes("\0"));

export const machineSchema = string()
  .max(255)
  .refine(
    (s) =>
      s === "" || (s.trim() === s && !s.startsWith("-") && !s.includes("/") && !controls.test(s)),
    "Invalid machine name",
  );

export const terminalAddressSchema = string()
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

const obj = strictObject;
const integer = number().int().safe().nonnegative();
const dimension = integer.min(1).max(65535);

export type Json = null | boolean | string | number | Json[] | { [k: string]: Json };
export type JsonObject = Record<string, Json>;

// z.record/z.json rebuild objects and may silently drop keys such as __proto__.
export function isJson(x: unknown, depth = 0): x is Json {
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

export const losslessJsonSchema = custom<Json>(isJson, "Expected lossless JSON");
export const losslessJsonObjectSchema = custom<JsonObject>(
  (x) => x !== null && !Array.isArray(x) && typeof x === "object" && isJson(x),
  "Expected lossless JSON object",
);

const base64 = (max: number) =>
  string()
    .max(max)
    .refine((s) => s.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(s), "Invalid base64");

export const displaySchema = obj({
  fg: string().regex(/^#[0-9a-f]{6}$/i),
  bg: string().regex(/^#[0-9a-f]{6}$/i),
  cursor: string().regex(/^#[0-9a-f]{6}$/i),
  cell: tuple([dimension.max(512), dimension.max(512)]),
});

export const wireUplinkSchema = discriminatedUnion("kind", [
  obj({
    kind: literal("input"),
    data: base64(48 * 1024),
    automatic: boolean(),
  }),
  obj({ kind: literal("resize"), cols: dimension, rows: dimension }),
  obj({ kind: literal("focus"), active: boolean() }),
  obj({
    kind: literal("facts"),
    display: displaySchema,
  }),
]);

export const methodSchemas = {
  hello: obj({}),
  machines: obj({}),
  watch: obj({}),
  getTerminal: obj({ terminal: terminalAddressSchema }),
  revealLocalLink: obj({ terminal: terminalAddressSchema, path: str }),
  programs: obj({}),
  attach: obj({
    terminal: terminalAddressSchema,
    cols: dimension,
    rows: dimension,
    display: displaySchema.optional(),
  }),
  docGet: obj({ machine: machineSchema }),
  docSet: obj({ machine: machineSchema, version: integer, value: losslessJsonObjectSchema }),
  run: obj({
    machine: machineSchema,
    display: displaySchema.optional(),
    size: obj({ cols: dimension, rows: dimension }).optional(),
    follow: boolean().optional(),
    cwd: str.optional(),
    argv: array(str).min(1).max(256).optional(),
    task: str.optional(),
    space: str,
    tab: str,
  }),
  label: obj({
    terminal: terminalAddressSchema,
    labels: partialRecord(
      zEnum(["herdr.space", "herdr.tab", "herdr.seen", "herdr.pinned", "herdr.right-click"]),
      str,
    ),
  }),
  keep: obj({ terminal: terminalAddressSchema, kept: boolean() }),
  kill: obj({
    terminal: terminalAddressSchema,
    mode: zEnum(["close", "explicit"]).optional(),
    placed: array(terminalAddressSchema).max(20000).optional(),
  }),
  sshHosts: obj({}),
  coreCandidates: obj({ refresh: boolean().optional() }),
  selectCore: obj({ path: str }),
  coreStatus: obj({}),
  checkCoreUpdate: obj({}),
  machineRepair: obj({ machine: machineSchema }),
  machineAdd: obj({ target: str }),
  machineRename: obj({ machine: machineSchema, name: str }),
  machineRemove: obj({ machine: machineSchema }),
  machineUpdate: obj({ machine: machineSchema }),
  coreUpdate: obj({}),
  installedAgents: obj({
    machine: machineSchema,
    commands: array(
      string()
        .min(1)
        .max(1024)
        .refine((s) => !s.startsWith("-") && !controls.test(s), "Invalid agent executable"),
    ).max(128),
  }),
  folders: obj({ machine: machineSchema, path: str }),
  pasteFile: obj({
    terminal: terminalAddressSchema,
    name: str,
    data: base64(16 * 1024 * 1024),
  }),
  screen: obj({ id: uuid() }),
  screens: obj({}),
  execute: obj({ id: uuid(), command: str, args: losslessJsonObjectSchema }),
  reply: obj({ id: uuid(), ticket: uuid(), ok: boolean(), value: losslessJsonSchema }),
} as const;

export type Method = keyof typeof methodSchemas;
export type StreamMethod = "watch" | "attach" | "screen";
export type UnaryMethod = Exclude<Method, StreamMethod>;
export type MethodInput<K extends Method> = ZodInfer<(typeof methodSchemas)[K]>;
export type WireUplinkItem = ZodInfer<typeof wireUplinkSchema>;

export type MethodMode = "unary" | "stream" | "duplex";

export const STREAM_METHODS: ReadonlySet<Method> = new Set<Method>(["watch", "attach", "screen"]);

export const METHOD_NAMES = Object.keys(methodSchemas) as Method[];

export const UNARY_METHODS = METHOD_NAMES.filter((m): m is UnaryMethod => !STREAM_METHODS.has(m));

export const METHOD_MODES: Readonly<Record<Method, MethodMode>> = Object.fromEntries(
  METHOD_NAMES.map((m) => [
    m,
    m === "attach" ? "duplex" : STREAM_METHODS.has(m) ? "stream" : "unary",
  ]),
) as Readonly<Record<Method, MethodMode>>;
