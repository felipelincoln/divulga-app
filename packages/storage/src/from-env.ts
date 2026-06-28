// @divulga/storage — config from S3_* env. MinIO now, ANY S3-compatible endpoint
// later (swapping provider is just env). Returns null when storage is NOT
// configured, so the (best-effort) thumbnail persistence degrades gracefully
// instead of breaking ingestion/dispatch.

export interface StorageConfig {
  endPoint: string;
  port: number;
  useSSL: boolean;
  accessKey: string;
  secretKey: string;
  bucket: string;
  /** Base used to build a public object URL (e.g. http://localhost:9000). */
  publicBaseUrl: string;
}

export function storageConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): StorageConfig | null {
  const endPoint = env.S3_ENDPOINT?.trim();
  const accessKey = env.S3_ACCESS_KEY?.trim();
  const secretKey = env.S3_SECRET_KEY?.trim();
  const bucket = env.S3_BUCKET?.trim();
  // Unconfigured → null (caller skips the upload). All four are required.
  if (!endPoint || !accessKey || !secretKey || !bucket) return null;

  const port = env.S3_PORT ? Number(env.S3_PORT) : 9000;
  const useSSL = env.S3_USE_SSL === "true";
  const publicBaseUrl =
    env.S3_PUBLIC_BASE_URL?.trim() ||
    `${useSSL ? "https" : "http"}://${endPoint}:${port}`;

  return { endPoint, port, useSSL, accessKey, secretKey, bucket, publicBaseUrl };
}
