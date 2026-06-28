// @divulga/storage — thin object-storage port over the MinIO SDK (S3 protocol).
// Single responsibility: put bytes under a key, and hand back a public URL. The
// bucket is public-read (product thumbnails are not sensitive — they are already
// public on the Shopee CDN), so the listing UI serves straight from the object URL.

import { Client } from "minio";
import type { StorageConfig } from "./from-env.js";

export interface ObjectStorage {
  /** Upload bytes under `key`; returns the key to persist as the storage ref. */
  put(key: string, body: Buffer, contentType: string): Promise<string>;
  /** Public (anonymous GET) URL for a stored key. */
  publicUrl(key: string): string;
  /** Idempotently create the bucket + its public-read policy. Call once at boot. */
  ensureBucket(): Promise<void>;
}

export function createStorage(cfg: StorageConfig): ObjectStorage {
  const client = new Client({
    endPoint: cfg.endPoint,
    port: cfg.port,
    useSSL: cfg.useSSL,
    accessKey: cfg.accessKey,
    secretKey: cfg.secretKey,
  });
  const base = cfg.publicBaseUrl.replace(/\/+$/, "");

  return {
    async put(key, body, contentType) {
      await client.putObject(cfg.bucket, key, body, body.length, {
        "Content-Type": contentType,
      });
      return key;
    },

    publicUrl(key) {
      return `${base}/${cfg.bucket}/${key}`;
    },

    async ensureBucket() {
      const exists = await client.bucketExists(cfg.bucket).catch(() => false);
      if (!exists) await client.makeBucket(cfg.bucket);
      await client.setBucketPolicy(
        cfg.bucket,
        JSON.stringify({
          Version: "2012-10-17",
          Statement: [
            {
              Effect: "Allow",
              Principal: { AWS: ["*"] },
              Action: ["s3:GetObject"],
              Resource: [`arn:aws:s3:::${cfg.bucket}/*`],
            },
          ],
        }),
      );
    },
  };
}
