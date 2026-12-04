import * as React from "react";
import type { HostEnvironment } from "../protocol/index.ts";

export const DEFAULT_HOST_ENV: HostEnvironment = {
  appName: "Herdr Workbench",
  version: "0.5.0",
  channel: "source",
  reservedStrokes: new Set(),
  supportsHostTheme: false,
};

export const HostEnvContext = React.createContext<HostEnvironment>(DEFAULT_HOST_ENV);

export function useHostEnv(): HostEnvironment {
  return React.useContext(HostEnvContext);
}

export function resolveHostEnv(overrides?: Partial<HostEnvironment>): HostEnvironment {
  if (!overrides) return DEFAULT_HOST_ENV;
  return {
    ...DEFAULT_HOST_ENV,
    ...overrides,
    reservedStrokes: overrides.reservedStrokes ?? DEFAULT_HOST_ENV.reservedStrokes,
  };
}
