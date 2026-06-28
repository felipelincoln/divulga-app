// @divulga/storage — public surface.

export type { StorageConfig } from "./from-env.js";
export { storageConfigFromEnv } from "./from-env.js";
export type { ObjectStorage } from "./storage.js";
export { createStorage } from "./storage.js";

import { storageConfigFromEnv } from "./from-env.js";
import { createStorage, type ObjectStorage } from "./storage.js";

/** Build storage straight from env, or null when S3_* is unconfigured. */
export function storageFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ObjectStorage | null {
  const cfg = storageConfigFromEnv(env);
  return cfg ? createStorage(cfg) : null;
}
