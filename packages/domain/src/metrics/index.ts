// @divulga/domain — METRICS module. metricas.md / 03-api-contratos §7 /
// 01-data-model §11-13.
//
// The REPORTING layer: reads the public signals of the other layers (click,
// commission, receipt, deliveries, acquisition) and assembles the numbers for the
// user. Does NOT send, does NOT decide anything in the flow — it only observes
// (read-only / aggregations).
//
// Each number comes LABELED by the reliability of its source:
//   - click      → FIRM    (real-time, from the click_event)
//   - commission → LAGGING (reconciled by conversionId via @divulga/shopee)
//   - receipt    → FLOOR   (LID pseudonym, partial, never rate/%)
// + explicit window + `unattributed` (orphans counted, never discarded).
//
// Two fronts:
//  §A reconciliation — ingests the Shopee report → IDEMPOTENT `commission` upsert
//                      by conversionId (live REPLACED when validated; the
//                      (campaign,group) attribution is immutable; disappearance =
//                      cancelled; unattributed → off-platform bucket).
//  §B queries        — overview, by-campaign, by-group, funnel (clicks→commission),
//                      readers (receipt=FLOOR), acquisition (invite).
//
// IMPORTANT: this index is the module's OWN barrel (the root barrel
// packages/domain/src/index.ts is wired separately — several tracks in parallel).

// ── Types ───────────────────────────────────────────────────────────────────
export type {
  SourceReliability,
  Window,
  Labeled,
  Overview,
  CampaignRow,
  GroupRow,
  ReportByCampaign,
  ReportByGroup,
  Funnel,
  ReaderRow,
  ReadersReport,
  CaptureRow,
  CaptureReport,
} from "./types.js";

// ── §A Commission reconciliation ─────────────────────────────────────────────
export {
  reconcileCommission,
  registerOffPlatformCommission,
  parseUtmContent,
} from "./reconciliation.js";
export type {
  ShopeeConversion,
  CommissionReport,
  ReconciliationResult,
  SubIdsParsed,
} from "./reconciliation.js";

// ── §B Queries (read-only / aggregations) ───────────────────────────────────
export {
  overview,
  byCampaign,
  byGroup,
  funnel,
  readers,
  acquisition,
} from "./queries.js";
