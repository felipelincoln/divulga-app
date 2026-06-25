// PRODUCERS — CLICK-TRACKING edge: binds the pipeline's WrapperPort to the
// redirect_wrapper in Prisma (idempotent get-or-create per campaign×group).
//
// The pipeline (groupLink) calls `deps.wrapper({accountId, batchId, groupId,
// destination})` to swap the product's REAL link for the short `/r/:slug` URL (a
// SINGLE segment = the wrapper's short id/slug). Here we materialize that port over
// `getOrCreateWrapper` (pure logic of the redirect module) + a Prisma WrapperStore.
//
// The store runs INSIDE withAccount(accountId) — RLS requires `app.account_id` on
// the INSERT (redirect_wrapper has a per-account policy). find/insert share the
// same tx so the get-or-create is atomic; the INSERT uses ON CONFLICT
// (batch_id, group_id) DO NOTHING and re-reads the existing one (idempotent under
// race and under replay — the already-posted link is stable).

import {
  getOrCreateWrapper,
  generateShortSlug,
  type WrapperRow,
  type WrapperStore,
} from "../redirect/wrapper-repo.js";
import { withAccount, type PrismaClient } from "@divulga/db";
import type { WrapperPort } from "./types.js";

export interface WrapperPortDeps {
  db: PrismaClient;
  /** Public base of the redirector (e.g. https://r.divulga.app). No trailing slash. */
  baseUrl: string;
  /** Generates the short slug (PK = public identifier on the route). Default = base62 9-11ch. */
  generateSlug?: () => string;
}

/** Prisma store for redirect_wrapper, scoped to one account (under RLS withAccount). */
function prismaWrapperStore(
  db: PrismaClient,
  accountId: string,
): WrapperStore {
  return {
    async find(batchId, groupId, canonicalProductId) {
      const w = await withAccount(
        accountId,
        (tx) =>
          tx.redirectWrapper.findUnique({
            where: {
              batchId_groupId_canonicalProductId: {
                batchId,
                groupId,
                canonicalProductId,
              },
            },
            select: {
              id: true,
              accountId: true,
              batchId: true,
              groupId: true,
              canonicalProductId: true,
              destination: true,
            },
          }),
        db,
      );
      return (w as WrapperRow | null) ?? null;
    },
    async insert(row) {
      // ON CONFLICT (batch_id, group_id, canonical_product_id) DO NOTHING →
      // keeps the already-posted destination; we re-read the winner (race) to return
      // the canonical row.
      return withAccount(
        accountId,
        async (tx) => {
          await tx.redirectWrapper.createMany({
            data: [
              {
                id: row.id,
                accountId: row.accountId,
                batchId: row.batchId,
                groupId: row.groupId,
                canonicalProductId: row.canonicalProductId,
                destination: row.destination,
              },
            ],
            skipDuplicates: true,
          });
          const w = await tx.redirectWrapper.findUnique({
            where: {
              batchId_groupId_canonicalProductId: {
                batchId: row.batchId,
                groupId: row.groupId,
                canonicalProductId: row.canonicalProductId,
              },
            },
            select: {
              id: true,
              accountId: true,
              batchId: true,
              groupId: true,
              canonicalProductId: true,
              destination: true,
            },
          });
          return w as WrapperRow;
        },
        db,
      );
    },
  };
}

/**
 * Materializes the `WrapperPort` injected into the pipeline. Returns the short
 * `/r/` URL for a (campaign×group), creating the redirect_wrapper the first time
 * (destination = real product link) and reusing it afterwards.
 */
export function createWrapperPort(deps: WrapperPortDeps): WrapperPort {
  const generateSlug = deps.generateSlug ?? generateShortSlug;
  return async (p) => {
    const { url } = await getOrCreateWrapper(
      {
        store: prismaWrapperStore(deps.db, p.accountId),
        baseUrl: deps.baseUrl,
        generateSlug,
      },
      p,
    );
    return url;
  };
}
