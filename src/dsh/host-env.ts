import bundleMeta from "../../bundle/package.json" with { type: "json" };
import { DEFAULT_RESERVED_STROKES } from "../frontend/model/palette.ts";
import type { HostEnvironment } from "../protocol/index.ts";

export const DSH_HOST_ENV: HostEnvironment = {
  appName: "DSH Herdr workbench",
  packageName: bundleMeta.name,
  version: bundleMeta.version,
  hostLabel: bundleMeta.engines?.dsh,
  repositoryUrl: typeof bundleMeta.repository === "string" ? bundleMeta.repository : undefined,
  channel: "source",
  reservedStrokes: DEFAULT_RESERVED_STROKES,
  supportsHostTheme: true,
};
