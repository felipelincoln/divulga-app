// REDIRECT — redirect_wrapper repo (GET-OR-CREATE).
//
// The wrapper wraps EVERY posted product link (generic OR affiliate): it is the
// short link that goes in the message, in the form /r/:slug — a SINGLE segment.
// The `id` (PK) IS the slug: a short RANDOM base62 token (~9-11 chars, ~64 bits)
// generated on creation. Being unguessable, it is its own anti-forgery key: no
// separate HMAC token in the path — whoever lacks the slug cannot find the
// wrapper (404).
//
// There is EXACTLY ONE wrapper per (batch_id, group_id, canonical_product_id) —
// the schema UNIQUE. The product enters the key so each PRODUCT of the campaign
// (same batch_id=campaign_id) has its own destination+slug; without it all
// products would reuse the first one's wrapper and /r/ would lead to the wrong
// product. The click still attributes by the key (batch_id, group_id)
// (metricas.md §atribuição; the product only refines the destination). PUBLIC
// resolution is by the `id`/slug.
//
// `destination` is the REAL product link, reconstructed from the canonical pair —
// NEVER the pasted originUrl (schema: redirect_wrapper.destino).
//
// Idempotent get-or-create: concurrent calls for the same pair converge on a
// single wrapper (upsert ON CONFLICT (batch_id, group_id)). The function is pure
// over the WrapperStore port; the edge binds the store to Prisma (inside withAccount).

import { randomBytes } from "node:crypto";

const BASE62 = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
/** Entropy bytes → ~10-11 base62 chars (~64 bits). Unguessable online. */
const SLUG_BYTES = 8;

/**
 * Generates the short slug (public PK on the /r/:slug route). base62 over
 * `randomBytes` (CSPRNG, no new dependency). ~64 bits → negligible collision; the
 * `id` (PK) UNIQUE still bars any real collision (creation 404 does not happen:
 * the per-pair INSERT is get-or-create; a slug collision between DISTINCT pairs
 * would throw on the INSERT and the call would be re-executed by the producer's
 * replay).
 */
export function generateShortSlug(): string {
  const buf = randomBytes(SLUG_BYTES);
  let out = "";
  for (const b of buf) out += BASE62[b % 62];
  return out;
}

export interface WrapperRow {
  id: string;
  accountId: string;
  batchId: string;
  groupId: string;
  canonicalProductId: string;
  destination: string;
}

export interface WrapperStore {
  /** Reads the wrapper for the triple (batch, group, product), if it exists. */
  find(
    batchId: string,
    groupId: string,
    canonicalProductId: string,
  ): Promise<WrapperRow | null>;
  /**
   * Inserts the wrapper; ON CONFLICT (batch_id, group_id, canonical_product_id)
   * does NOT recreate — returns the existing one. Idempotent under concurrency.
   */
  insert(row: WrapperRow): Promise<WrapperRow>;
}

export interface GenerateSlug {
  (): string;
}

export interface WrapperRepoDeps {
  store: WrapperStore;
  /** Public base of the redirector (e.g. https://r.divulga.app). No trailing slash. */
  baseUrl: string;
  /** Generates the wrapper's short slug (public PK). Default at the edge = generateShortSlug. */
  generateSlug: GenerateSlug;
}

export interface PublicWrapper {
  /** Short slug (PK) — the PUBLIC identifier on the /r/:slug route. */
  id: string;
  /** Full /r/:slug URL ready to go in the message. */
  url: string;
  destination: string;
}

/**
 * GET-OR-CREATE: guarantees a single wrapper for the pair (batch_id, group_id) and
 * returns the short /r/:slug URL (the slug = id is the unguessable key).
 * Reentrant/idempotent.
 *
 * `destination` is required only on creation (real product link). On subsequent
 * calls the persisted destination is kept (stable in the already-posted link).
 */
export async function getOrCreateWrapper(
  deps: WrapperRepoDeps,
  p: {
    accountId: string;
    batchId: string;
    groupId: string;
    canonicalProductId: string;
    destination: string;
  },
): Promise<PublicWrapper> {
  const existing = await deps.store.find(
    p.batchId,
    p.groupId,
    p.canonicalProductId,
  );
  const row =
    existing ??
    (await deps.store.insert({
      id: deps.generateSlug(),
      accountId: p.accountId,
      batchId: p.batchId,
      groupId: p.groupId,
      canonicalProductId: p.canonicalProductId,
      destination: p.destination,
    }));

  return buildPublic(deps, row);
}

function buildPublic(
  deps: Pick<WrapperRepoDeps, "baseUrl">,
  row: WrapperRow,
): PublicWrapper {
  const base = deps.baseUrl.replace(/\/+$/, "");
  return {
    id: row.id,
    url: `${base}/r/${encodeURIComponent(row.id)}`,
    destination: row.destination,
  };
}
