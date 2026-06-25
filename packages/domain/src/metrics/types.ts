// @divulga/domain — METRICS module: types.
//
// Source of behavior: /Users/felipe/Repos/divulga/metricas.md +
// planejamento/03-api-contratos.md §7 (Métricas) + 01-data-model.md §11-13.
//
// The reporting layer READS the public signals from the other layers and assembles
// the numbers. It does not send, it decides nothing in the flow — it only observes
// (read-only). Every number comes LABELED by source reliability, because the
// sources have different natures:
//
//   - Click      (own redirector)      → FIRM   (real-time, every tap)
//   - Commission (Shopee, reconciled)  → LAGGED (validation ~D+1, paid the next month)
//   - Receipt    (transport)           → FLOOR  (partial, LID pseudonym, never a rate)
//
// And always with an explicit WINDOW + `unattributed` (orphans counted, never
// dropped silently).

// ────────────────────────────────────────────────────────────────────────────
// Source reliability
// ────────────────────────────────────────────────────────────────────────────

/**
 * Reliability label that accompanies EVERY number (metricas.md §Garantias):
 *  - `firm`   → redirector click (real-time, every tap).
 *  - `lagged` → Shopee commission (conversion/money, validation ~D+1).
 *  - `floor`  → read receipt (partial, lower bound — never a rate/%).
 */
export type SourceReliability = "firm" | "lagged" | "floor";

/**
 * Explicit report window. The Shopee commission closes within a ≤90-day window;
 * every aggregation carries the `[since, until)` interval that produced the
 * number (metricas.md §Atribuição "Janela explícita do relatório").
 */
export interface Window {
  readonly since: Date;
  readonly until: Date;
}

/**
 * Envelope of a labeled number: the `value`, the `source_reliability` that says
 * how much you can trust it, and the `window` that produced it. A firm click is
 * never mixed with a lagged commission or a floor receipt in the same number
 * without a label (metricas.md §Garantias / 03-api §7).
 */
export interface Labeled<T = number> {
  readonly value: T;
  readonly source_reliability: SourceReliability;
  readonly window: Window;
}

// ────────────────────────────────────────────────────────────────────────────
// Overview
// ────────────────────────────────────────────────────────────────────────────

/**
 * Top-level KPIs (03-api §7 GET /metricas/visao-geral). Each KPI labeled by its
 * source; `unattributed` = orphan clicks (no matching send), counted separately,
 * NEVER dropped silently (metricas.md §Atribuição).
 */
export interface Overview {
  readonly window: Window;
  /** Product clicks (real-time). FIRM. */
  readonly clicks: Labeled;
  /** Live commission (projected conversionReport). LAGGED. */
  readonly estimated_commission: Labeled;
  /** Validated commission (validatedReport confirmed/payable). LAGGED. */
  readonly confirmed_commission: Labeled;
  /** Deliveries (producer terminal `delivered`, per batch×group). */
  readonly deliveries: Labeled;
  /** Distinct readers by pseudonymous LID. FLOOR. */
  readonly distinct_readers: Labeled;
  /** Orphan clicks (batch×group with no send). Counted, never dropped. */
  readonly unattributed: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Per campaign / per group
// ────────────────────────────────────────────────────────────────────────────

/** Row per campaign (03-api §7 GET /metricas/por-campanha). */
export interface CampaignRow {
  readonly campaign_id: string;
  readonly clicks: number;
  /** # of conversions (non-cancelled commission rows). */
  readonly conversions: number;
  readonly estimated_commission: number;
  readonly confirmed_commission: number;
  readonly deliveries: number;
}

/** Row per group of a campaign (03-api §7 GET /metricas/por-grupo). */
export interface GroupRow {
  readonly group_id: string;
  readonly clicks: number;
  readonly conversions: number;
  readonly estimated_commission: number;
  readonly confirmed_commission: number;
  readonly deliveries: number;
  /**
   * DEAD GROUP signal: it delivered but the click does not follow. The detection
   * comes from the click (real-time), before any sale (metricas.md §O que entrega).
   */
  readonly dead_group: boolean;
}

/**
 * Per-campaign report: the aggregate is FIRM on the click and LAGGED on the
 * commission, so the envelope carries BOTH labels — the consumer knows clicks are
 * real-time and commission is a projection.
 */
export interface ReportByCampaign {
  readonly window: Window;
  readonly rows: readonly CampaignRow[];
  readonly clicks_source: SourceReliability; // firm
  readonly commission_source: SourceReliability; // lagged
  readonly unattributed: number;
}

export interface ReportByGroup {
  readonly window: Window;
  readonly campaign_id: string;
  readonly rows: readonly GroupRow[];
  readonly clicks_source: SourceReliability; // firm
  readonly commission_source: SourceReliability; // lagged
  readonly unattributed: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Funnel
// ────────────────────────────────────────────────────────────────────────────

/**
 * Send → click (firm) → conversion (lagged) funnel (03-api §7 GET
 * /metricas/funil). An account WITHOUT Shopee keys has a funnel that STOPS at
 * the click (`no_affiliate=true`): the zero on commission is the ABSENCE of an
 * affiliate, not a lost sale — the flag makes the boundary explicit
 * (metricas.md §O que entrega).
 */
export interface Funnel {
  readonly window: Window;
  readonly campaign_id: string;
  readonly send: number; // deliveries (producer)
  readonly click: number; // FIRM
  readonly conversion: number; // LAGGED — # of conversions
  readonly estimated_commission: number; // LAGGED
  readonly confirmed_commission: number; // LAGGED
  /** Account without keys → funnel stops at the click (no affiliate = no commission). */
  readonly no_affiliate: boolean;
}

// ────────────────────────────────────────────────────────────────────────────
// Readers (read receipt = FLOOR)
// ────────────────────────────────────────────────────────────────────────────

/** Ranking of most-engaged member by pseudonymous LID (FLOOR). */
export interface ReaderRow {
  readonly lid: string;
  /** # of receipts for the LID in the window (engagement proxy). */
  readonly engagement: number;
}

/**
 * Readers (03-api §7 GET /metricas/leitores). Always FLOOR: `distinct_readers`
 * is "≥N read", NEVER a rate/%/census. `members − readers` does not give the
 * non-readers (metricas.md §O que NÃO promete).
 */
export interface ReadersReport {
  readonly window: Window;
  readonly campaign_id?: string;
  /** "≥N read" — lower bound, never a rate. FLOOR. */
  readonly distinct_readers: Labeled;
  readonly ranking: readonly ReaderRow[];
  /** Receipts with low coverage (unstable socket) — a floor-health signal. */
  readonly low_coverage: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Capture (invite click = router)
// ────────────────────────────────────────────────────────────────────────────

/** Row per invite link/source (03-api §7 GET /metricas/captacao). */
export interface CaptureRow {
  readonly invite_link_id: string;
  readonly source_label: string | null;
  readonly clicks: number;
  /** Clicks routed to a group (new member joining). */
  readonly routed: number;
  /** "click with no eligible group" — capacity-exhausted signal (waiting page). */
  readonly no_eligible_group: number;
}

/**
 * Capture (03-api §7 GET /metricas/captacao). The invite click is FIRM (from the
 * invite redirector, real-time) and DISTINCT from the product click. Exposes
 * "click with no eligible group" as a capacity-exhausted signal (metricas.md
 * §O que entrega / §Conversa com roteador-de-convite).
 */
export interface CaptureReport {
  readonly window: Window;
  readonly rows: readonly CaptureRow[];
  readonly source_reliability: SourceReliability; // firm
  readonly clicks_no_eligible_group_total: number;
}
