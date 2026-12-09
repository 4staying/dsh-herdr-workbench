import { build } from "vite";
import {
  cleanDistDir,
  createClientBuildConfig,
  createHostBuildConfig,
  generateBuildArtifacts,
} from "../vite.config.ts";

await generateBuildArtifacts();
await cleanDistDir();
await Promise.all([build(createHostBuildConfig()), build(createClientBuildConfig())]);
