// FILA — substrato Postgres com SELECT ... FOR UPDATE SKIP LOCKED.
//
// DECISÃO CENTRAL (reversão fundamentada do PLANO por BullMQ): a fila é Postgres
// puro sobre a tabela `pedido`. Razões: modelo puxado = pull com WHERE; predicados
// de elegibilidade compõem em SQL; exclusividade-por-raia já é `lease_raia`;
// depósito idempotente + tombstone-check são query local; commit transacional
// único com despacho/saldo na Fase 3; a verdade do pedido/tombstone já mora no PG.
// Redis fica FORA do caminho da fila.
//
// Toda operação roda dentro de withConta(conta_id, tx => ...): a transação seta
// `SET LOCAL app.conta_id` e as policies de RLS isolam por conta. O hot-path
// (reservarProximo) usa raw SQL (FOR UPDATE SKIP LOCKED) — Prisma não expõe isso.

import type { PrismaClient } from "@divulga/db";
import { Prisma, withAccount } from "@divulga/db";
import type {
  Cancellation,
  ChipAck,
  ChipNack,
  TerminalFeedback,
  Job,
  BlastPolicy,
} from "@divulga/contracts";

import type {
  CancelResult,
  ChipId,
  AccountId,
  DepositResult,
  Queue,
  GroupId,
  JobId,
  LaneLease,
  Reservation,
  ReservationReq,
  TerminalListener,
  Unsubscribe,
} from "./types.js";

interface QueueDeps {
  db: PrismaClient;
  /** Relógio injetável (testes determinísticos). Default = Date.now. */
  now?: () => Date;
}

/** Linha crua do pedido lida via raw SQL (snake_case do Postgres). */
interface JobRow {
  job_id: string;
  account_id: string;
  group_id: string;
  source: string;
  batch_id: string;
  rate_key: string;
  post: unknown;
  template_version: number | null;
  blast_policy: unknown;
  state: string;
  sub_state: string | null;
  available_at: Date | null;
  deposited_at: Date;
  terminal_reason: string | null;
}

class QueueImpl implements Queue {
  private readonly db: PrismaClient;
  private readonly now: () => Date;
  private readonly listeners = new Set<TerminalListener>();

  constructor(deps: QueueDeps) {
    this.db = deps.db;
    this.now = deps.now ?? (() => new Date());
  }

  // ───────────────────────────────────────────────────────────────────────
  // feedback (fila → producer)
  // ───────────────────────────────────────────────────────────────────────

  onTerminal(cb: TerminalListener): Unsubscribe {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /**
   * Emite os terminais APÓS o commit. A transação grava o estado terminal +
   * tombstone; o fan-out aos producers acontece fora da TX (best-effort,
   * síncrono p/ testes). Um producer durável usaria a outbox de feedback.
   */
  private emitTerminals(fs: TerminalFeedback[]): void {
    for (const f of fs) {
      for (const cb of this.listeners) {
        cb(f);
      }
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  // depositar — idempotente + tombstone-check + gating inicial
  // ───────────────────────────────────────────────────────────────────────

  async deposit(envelope: Job): Promise<DepositResult> {
    const now = this.now();
    const { sub_state, available_at } = initialGating(envelope, now);

    return withAccount(
      envelope.account_id,
      async (tx) => {
        // 1. Tombstone-check: cancelado/terminal não ressuscita.
        const ts = await tx.jobTombstone.findUnique({
          where: { jobId: envelope.job_id },
          select: { jobId: true },
        });
        if (ts) {
          return { result: "tombstoned", job_id: envelope.job_id };
        }

        // 2. Upsert por id_pedido: INSERT ... ON CONFLICT DO NOTHING → duplicado.
        //    createMany c/ skipDuplicates dá o no-op idempotente sem lançar.
        const ins = await tx.job.createMany({
          data: [
            {
              jobId: envelope.job_id,
              accountId: envelope.account_id,
              groupId: envelope.group_id,
              source: envelope.source.type as Prisma.PedidoCreateManyInput["origem"],
              batchId: envelope.batch_id,
              rateKey: envelope.rate_key,
              post: envelope.post as Prisma.InputJsonValue,
              templateVersion: envelope.template_version ?? null,
              blastPolicy: envelope.blast_policy
                ? (envelope.blast_policy as Prisma.InputJsonValue)
                : Prisma.JsonNull,
              state: "pendente",
              subState: sub_state,
              availableAt: available_at,
              depositedAt: now,
            },
          ],
          skipDuplicates: true,
        });

        if (ins.count === 0) {
          return { result: "duplicado", job_id: envelope.job_id };
        }
        return { result: "depositado", job_id: envelope.job_id };
      },
      this.db,
    );
  }

  // ───────────────────────────────────────────────────────────────────────
  // cancelar — compare-and-set sobre `pendente`, + tombstone + feedback
  // ───────────────────────────────────────────────────────────────────────

  async cancel(
    account_id: AccountId,
    target: Cancellation,
  ): Promise<CancelResult> {
    const now = this.now();

    const out = await withAccount(
      account_id,
      async (tx) => {
        // Universo-alvo (p/ separar cancelados de ignorados).
        const where: Prisma.PedidoWhereInput =
          target.type === "id_pedido"
            ? { jobId: target.job_id }
            : { batchId: target.batch_id };

        const targets = await tx.job.findMany({
          where,
          select: {
            jobId: true,
            state: true,
            subState: true,
            batchId: true,
            source: true,
          },
        });

        const cancelled: JobId[] = [];
        const ignored: JobId[] = [];
        const feedback: TerminalFeedback[] = [];

        for (const p of targets) {
          // Só cancela o que está VISÍVEL (pendente, fora de lease). Já terminal
          // ou em_lease → a decisão fica com o consumidor (ack/nack).
          if (p.state !== "pendente" || p.subState === "em_lease") {
            ignored.push(p.jobId as JobId);
            continue;
          }
          // CAS: só afeta `pendente` NÃO-em_lease (aguardando_*/elegivel).
          const upd = await tx.job.updateMany({
            where: {
              jobId: p.jobId,
              state: "pendente",
              NOT: { subState: "em_lease" },
            },
            data: {
              state: "nao_entregue",
              subState: null,
              terminalReason: "cancelado pelo producer",
              availableAt: null,
            },
          });
          if (upd.count === 0) {
            // Corrida cancel vs. consumo: virou em_lease/terminal entre o read e o write.
            ignored.push(p.jobId as JobId);
            continue;
          }
          // Tombstone durável → replay vira no-op.
          await tx.jobTombstone.create({
            data: {
              jobId: p.jobId,
              accountId: account_id,
              finalState: "cancelado",
              terminalizedAt: now,
            },
          });
          cancelled.push(p.jobId as JobId);
          feedback.push(
            buildFeedback(p, account_id, "nao_entregue", "cancelado", now),
          );
        }

        return { cancelled, ignored, feedback };
      },
      this.db,
    );

    this.emitTerminals(out.feedback);
    return { cancelled: out.cancelled, ignored: out.ignored };
  }

  // ───────────────────────────────────────────────────────────────────────
  // reservarProximo — o PUXAR (FOR UPDATE SKIP LOCKED), exclusivo por raia
  // ───────────────────────────────────────────────────────────────────────

  async reserveNext(req: ReservationReq): Promise<Reservation | null> {
    if (req.lanes.length === 0) return null;
    const now = this.now();
    const acquire = req.acquire_lease ?? true;
    const laneLeaseTtl = req.lane_lease_ttl_ms ?? req.lease_ttl_ms;

    try {
      return await withAccount(
        req.account_id,
        async (tx) => {
        // 1. Exclusividade por raia: descobre quais raias este owner detém AGORA
        //    (lease vivo) e, se permitido, adquire o lease das livres/expiradas.
        //    Guardamos o EPOCH de cada raia detida — o consumidor o usa p/ o
        //    heartbeat (renovarLeaseRaia exige o epoch exato; sem isso a raia
        //    expira com o socket vivo = split-brain sob o piso de cadência).
        const held: GroupId[] = [];
        const heldLanes: Array<{ group: GroupId; epoch: number }> = [];
        for (const group of req.lanes) {
          const epoch = await acquireLaneIfPossible(
            tx,
            req.account_id,
            group,
            req.owner,
            acquire ? laneLeaseTtl : 0,
            now,
            acquire,
          );
          if (epoch !== null) {
            held.push(group);
            heldLanes.push({ group, epoch });
          }
        }
        if (held.length === 0) return null;

        // 2. Pull FIFO entre elegíveis com FOR UPDATE SKIP LOCKED, sobre as raias
        //    detidas. SKIP LOCKED garante que pulls concorrentes nunca colidem.
        const rows = await tx.$queryRaw<JobRow[]>`
          SELECT id_pedido, conta_id, grupo_id, origem, batch_id, rate_key,
                 post, template_version, politica_disparo, estado, sub_estado,
                 disponivel_em, depositado_em, terminal_motivo
          FROM pedido
          WHERE conta_id = ${req.account_id}
            AND grupo_id = ANY(${held}::text[])
            AND estado = 'pendente'
            AND sub_estado = 'elegivel'
            AND (disponivel_em IS NULL OR disponivel_em <= ${now})
          ORDER BY depositado_em ASC, id_pedido ASC
          FOR UPDATE SKIP LOCKED
          LIMIT 1
        `;

        const row = rows[0];
        if (!row) return null;

        // 3. Marca em_lease + grava lease_id/expira (anti-ABA via lease_id novo).
        const leaseId = randomLeaseId();
        const leaseExpires = new Date(now.getTime() + req.lease_ttl_ms);
        await tx.$executeRaw`
          UPDATE pedido
          SET sub_estado = 'em_lease',
              disponivel_em = ${leaseExpires},
              terminal_motivo = ${leaseId},
              atualizado_em = ${now}
          WHERE id_pedido = ${row.job_id}
        `;

        const reservation = rowToReservation(row, leaseId, leaseExpires, heldLanes);

        // 4. SEAM transacional: o hook do consumidor (despacho atômico — débito
        //    de saldo + INSERT despacho) commita JUNTO com a reserva. Devolver
        //    `{abortar:true}` → rollback limpo (vira null fora da TX); lançar →
        //    aborta a TX e propaga.
        if (req.onReserve) {
          const r = await req.onReserve(tx, reservation);
          if (r?.abort) throw new CleanRollback();
        }

        return reservation;
        },
        this.db,
      );
    } catch (e) {
      // Sentinela de rollback limpo (ex.: saldo zerou na corrida) → null, sem erro.
      if (e instanceof CleanRollback) return null;
      throw e;
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  // ack — feedback terminal entregue (chip → fila)
  // ───────────────────────────────────────────────────────────────────────

  async ack(account_id: AccountId, ack: ChipAck): Promise<void> {
    await this.terminalize(
      account_id,
      ack.job_id,
      "entregue",
      "entregue",
      "ack_consumidor",
      undefined,
    );
  }

  async nack(account_id: AccountId, nack: ChipNack): Promise<void> {
    await this.terminalize(
      account_id,
      nack.job_id,
      "nao_entregue",
      "nao_entregue",
      "nack_consumidor",
      nack.reason,
    );
  }

  private async terminalize(
    account_id: AccountId,
    job_id: JobId,
    jobState: "entregue" | "nao_entregue",
    tombstoneFinalState: "entregue" | "nao_entregue",
    cause: "ack_consumidor" | "nack_consumidor",
    reason: string | undefined,
  ): Promise<void> {
    const now = this.now();

    const feedback = await withAccount(
      account_id,
      async (tx) => {
        const p = await tx.job.findUnique({
          where: { jobId: job_id },
          select: { jobId: true, state: true, batchId: true, source: true },
        });
        if (!p) return null;
        // Idempotência: se já terminal, não re-emite (ack/nack at-least-once).
        if (p.state !== "pendente") return null;

        // CAS: só fecha se ainda pendente (em_lease vira terminal aqui).
        const upd = await tx.job.updateMany({
          where: { jobId: job_id, state: "pendente" },
          data: {
            state: jobState,
            subState: null,
            terminalReason: reason ?? cause,
            availableAt: null,
          },
        });
        if (upd.count === 0) return null;

        await tx.jobTombstone.create({
          data: {
            jobId: job_id,
            accountId: account_id,
            finalState: tombstoneFinalState,
            terminalizedAt: now,
          },
        });

        return buildFeedback(p, account_id, jobState, cause, now, reason);
      },
      this.db,
    );

    if (feedback) this.emitTerminals([feedback]);
  }

  // ───────────────────────────────────────────────────────────────────────
  // ciclo do lease de raia
  // ───────────────────────────────────────────────────────────────────────

  async acquireLaneLease(
    account_id: AccountId,
    group_id: GroupId,
    owner: ChipId,
    ttl_ms: number,
  ): Promise<LaneLease | null> {
    const now = this.now();
    return withAccount(
      account_id,
      (tx) => acquireLane(tx, account_id, group_id, owner, ttl_ms, now),
      this.db,
    );
  }

  async renewLaneLease(
    account_id: AccountId,
    group_id: GroupId,
    owner: ChipId,
    epoch: number,
    ttl_ms: number,
  ): Promise<boolean> {
    const now = this.now();
    const newExpires = new Date(now.getTime() + ttl_ms);
    return withAccount(
      account_id,
      async (tx) => {
        // Heartbeat: estende SÓ se ainda for o dono com o epoch esperado.
        const r = await tx.$executeRaw`
          UPDATE lease_raia
          SET expira_em = ${newExpires}, atualizado_em = ${now}
          WHERE grupo_id = ${group_id}
            AND chip_id = ${owner}
            AND epoch = ${epoch}
            AND expira_em > ${now}
        `;
        return r > 0;
      },
      this.db,
    );
  }

  async releaseLaneLease(
    account_id: AccountId,
    group_id: GroupId,
    owner: ChipId,
    epoch: number,
  ): Promise<void> {
    const now = this.now();
    await withAccount(
      account_id,
      async (tx) => {
        // Soltar (overflow/handoff): só o dono atual c/ epoch certo libera.
        // Marca expirado (não deleta — preserva epoch p/ anti-ABA do próximo).
        await tx.$executeRaw`
          UPDATE lease_raia
          SET expira_em = ${now}, atualizado_em = ${now}
          WHERE grupo_id = ${group_id}
            AND chip_id = ${owner}
            AND epoch = ${epoch}
        `;
      },
      this.db,
    );
  }

  async reapStaleLeases(account_id: AccountId): Promise<GroupId[]> {
    const now = this.now();
    return withAccount(
      account_id,
      async (tx) => {
        // Leases de raia expirados (chip morto/caiu) → a raia fica livre p/ outro
        // chip assumir. Não deletamos: o expira_em < now já a torna adquirível;
        // retornamos as raias afetadas p/ o orquestrador reagir.
        const rows = await tx.$queryRaw<{ group_id: string }[]>`
          SELECT grupo_id FROM lease_raia
          WHERE conta_id = ${account_id} AND expira_em < ${now}
        `;
        return rows.map((r) => r.group_id as GroupId);
      },
      this.db,
    );
  }

  async reapStaleJobs(account_id: AccountId): Promise<JobId[]> {
    const now = this.now();
    return withAccount(
      account_id,
      async (tx) => {
        // Lease de PEDIDO expirado (consumidor caiu sem ack/nack) → reapresenta:
        // volta em_lease → elegivel. Lease expirado sozinho NÃO é terminal.
        const rows = await tx.$queryRaw<{ job_id: string }[]>`
          UPDATE pedido
          SET sub_estado = 'elegivel',
              disponivel_em = NULL,
              terminal_motivo = NULL,
              atualizado_em = ${now}
          WHERE conta_id = ${account_id}
            AND estado = 'pendente'
            AND sub_estado = 'em_lease'
            AND disponivel_em IS NOT NULL
            AND disponivel_em < ${now}
          RETURNING id_pedido
        `;
        return rows.map((r) => r.job_id as JobId);
      },
      this.db,
    );
  }

  // ───────────────────────────────────────────────────────────────────────
  // tick de gating — promove aguardando_janela → elegivel, espaçando por rate_key
  // ───────────────────────────────────────────────────────────────────────

  async tickGating(account_id: AccountId): Promise<JobId[]> {
    const now = this.now();
    return withAccount(
      account_id,
      async (tx) => {
        // Espaçamento GLOBAL por rate_key + ENFORCE do intervalo_seg por campanha
        // (C4): no máx. um pedido por rate_key vira elegível por tick, E só quando
        // `ultima_liberacao + intervalo_seg <= agora`. Postgres NÃO permite
        // DISTINCT ON + FOR UPDATE na mesma query, então:
        //  (1) `travados` tranca as linhas devidas com SKIP LOCKED (serializa a
        //      raia entre ticks concorrentes) e lê o intervalo_seg da política;
        //  (2) `eleitos` escolhe o 1º de cada rate_key (DISTINCT ON) FILTRANDO
        //      pela última liberação da rate_key (rate_key_liberacao) +
        //      intervalo_seg;
        //  (3) `promovidos` promove os eleitos a elegivel (RETURNING);
        //  (4) o UPSERT em rate_key_liberacao carimba a liberação na MESMA TX —
        //      atômico: duas instâncias de gating concorrentes nunca promovem
        //      dentro do mesmo intervalo (a 2ª vê o ultima_em bumpado ou trava no
        //      lock da linha). disparo_rapido tem intervalo_seg=0 e nasce elegivel
        //      no depósito, então não entra aqui.
        const promoted = await tx.$queryRaw<{ job_id: string }[]>`
          WITH travados AS (
            SELECT id_pedido, rate_key, disponivel_em, depositado_em,
                   COALESCE((politica_disparo->>'intervalo_seg')::int, 0) AS intervalo_seg
            FROM pedido
            WHERE conta_id = ${account_id}
              AND estado = 'pendente'
              AND sub_estado = 'aguardando_janela'
              AND (disponivel_em IS NULL OR disponivel_em <= ${now})
            FOR UPDATE SKIP LOCKED
          ),
          eleitos AS (
            SELECT DISTINCT ON (t.rate_key) t.id_pedido, t.rate_key
            FROM travados t
            LEFT JOIN rate_key_liberacao l
              ON l.conta_id = ${account_id} AND l.rate_key = t.rate_key
            WHERE l.ultima_em IS NULL
               OR l.ultima_em + (t.intervalo_seg || ' seconds')::interval <= ${now}
            ORDER BY t.rate_key, t.disponivel_em ASC NULLS FIRST, t.depositado_em ASC
          ),
          promovidos AS (
            UPDATE pedido p
            SET sub_estado = 'elegivel', atualizado_em = ${now}
            FROM eleitos e
            WHERE p.id_pedido = e.id_pedido
            RETURNING p.id_pedido, p.rate_key
          ),
          carimbo AS (
            INSERT INTO rate_key_liberacao (conta_id, rate_key, ultima_em)
            SELECT ${account_id}, rate_key, ${now} FROM promovidos
            ON CONFLICT (conta_id, rate_key)
              DO UPDATE SET ultima_em = EXCLUDED.ultima_em
          )
          SELECT id_pedido FROM promovidos
        `;
        return promoted.map((r) => r.job_id as JobId);
      },
      this.db,
    );
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Sentinela de rollback LIMPO do seam `aoReservar`: lançada DENTRO da TX p/
 * forçar o `$transaction` a fazer rollback, capturada FORA p/ virar `null` sem
 * propagar erro. Distingue "abortar sem falha" (saldo zerou) de erro real.
 */
class CleanRollback extends Error {
  constructor() {
    super("rollback-sem-erro");
    this.name = "RollbackSemErro";
  }
}

/**
 * Predicado PURO do enforce de `intervalo_seg` por rate_key (C4) — espelha a
 * cláusula SQL do `tickGating` (`l.ultima_em IS NULL OR l.ultima_em +
 * intervalo_seg <= agora`). Exposto p/ teste determinístico do cálculo do
 * intervalo (a query real é a fonte da verdade; este é o mesmo cálculo em TS).
 *
 * @param ultimaEm    última liberação da rate_key (null = nunca liberada).
 * @param intervaloSeg espaçamento por campanha em segundos (0 = sem espaçamento).
 * @param agora       instante do tick.
 */
export function intervalReleased(
  lastAt: Date | null | undefined,
  intervalSec: number,
  now: Date,
): boolean {
  if (!lastAt) return true; // nunca liberada → libera.
  return lastAt.getTime() + intervalSec * 1000 <= now.getTime();
}

/**
 * Gating inicial no depósito:
 *  - SEM politica_disparo (disparo rápido, intervalo 0) → nasce elegivel agora.
 *  - COM politica → se a janela/dia está aberta agora, elegivel imediato; senão
 *    aguardando_janela com disponivel_em = próxima abertura da janela. O
 *    espaçamento por intervalo_seg da rate_key é aplicado no tick de promoção.
 */
function initialGating(
  envelope: Job,
  now: Date,
): { sub_state: "elegivel" | "aguardando_janela"; available_at: Date } {
  const policy = envelope.blast_policy;
  if (!policy) {
    return { sub_state: "elegivel", available_at: now };
  }
  const next = nextOpening(policy, now);
  if (next <= now) {
    return { sub_state: "elegivel", available_at: now };
  }
  return { sub_state: "aguardando_janela", available_at: next };
}

/**
 * Próxima abertura da janela (HH:MM em dias_semana), avaliada em UTC para
 * determinismo nos testes. O ajuste fino de fuso da conta é responsabilidade do
 * producer ao montar a política; aqui só gateamos pela data já normalizada.
 */
function nextOpening(policy: BlastPolicy, now: Date): Date {
  const [hIni, mIni] = policy.window.start.split(":").map((s) => Number(s));
  const [hFim, mFim] = policy.window.end.split(":").map((s) => Number(s));
  const days = new Set(policy.week_days);

  for (let d = 0; d <= 7; d++) {
    const cand = new Date(now);
    cand.setUTCDate(now.getUTCDate() + d);
    const dow = cand.getUTCDay();
    if (days.size > 0 && !days.has(dow)) continue;

    const ini = new Date(cand);
    ini.setUTCHours(hIni ?? 0, mIni ?? 0, 0, 0);
    const end = new Date(cand);
    end.setUTCHours(hFim ?? 23, mFim ?? 59, 0, 0);

    if (d === 0) {
      // hoje: se dentro da janela, já abriu; se antes, abre no início de hoje.
      if (now >= ini && now <= end) return now;
      if (now < ini) return ini;
      // depois do fim de hoje → tenta os próximos dias.
      continue;
    }
    return ini;
  }
  // Sem dia elegível na semana à frente — segura indefinidamente (fallback).
  return new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
}

/**
 * Adquire o lease da raia se livre/expirado; INSERT ... ON CONFLICT DO UPDATE
 * só rouba quando expira_em < now, bumpando epoch (anti-ABA). Renova se já é dono.
 */
async function acquireLane(
  tx: Prisma.TransactionClient,
  account_id: AccountId,
  group_id: GroupId,
  owner: ChipId,
  ttl_ms: number,
  now: Date,
): Promise<LaneLease | null> {
  const expira = new Date(now.getTime() + ttl_ms);
  const rows = await tx.$queryRaw<
    { group_id: string; account_id: string; chip_id: string; epoch: number; expires_at: Date }[]
  >`
    INSERT INTO lease_raia (grupo_id, conta_id, chip_id, expira_em, epoch, criado_em, atualizado_em)
    VALUES (${group_id}, ${account_id}, ${owner}, ${expira}, 0, ${now}, ${now})
    ON CONFLICT (grupo_id) DO UPDATE
      SET chip_id = EXCLUDED.chip_id,
          expira_em = EXCLUDED.expira_em,
          epoch = lease_raia.epoch + 1,
          atualizado_em = ${now}
      WHERE lease_raia.expira_em < ${now}
         OR lease_raia.chip_id = ${owner}
    RETURNING grupo_id, conta_id, chip_id, epoch, expira_em
  `;
  const r = rows[0];
  if (!r) return null; // outro chip detém o lease vivo.
  return {
    group_id: r.group_id as GroupId,
    account_id: r.account_id as AccountId,
    owner: r.chip_id as ChipId,
    epoch: r.epoch,
    expires_at: r.expires_at,
  };
}

/**
 * Variante usada no pull: se `adquirir`, tenta adquirir/renovar o lease; senão
 * só confirma que o owner já detém o lease vivo da raia. Retorna o EPOCH do lease
 * detido (p/ o heartbeat renovar com o epoch exato) ou `null` se o owner não pode
 * servir esta raia agora.
 */
async function acquireLaneIfPossible(
  tx: Prisma.TransactionClient,
  account_id: AccountId,
  group_id: GroupId,
  owner: ChipId,
  ttl_ms: number,
  now: Date,
  acquire: boolean,
): Promise<number | null> {
  if (acquire) {
    const lease = await acquireLane(tx, account_id, group_id, owner, ttl_ms, now);
    return lease ? lease.epoch : null;
  }
  const rows = await tx.$queryRaw<{ epoch: number }[]>`
    SELECT epoch FROM lease_raia
    WHERE grupo_id = ${group_id}
      AND chip_id = ${owner}
      AND expira_em > ${now}
  `;
  return rows.length > 0 ? rows[0]!.epoch : null;
}

function rowToReservation(
  row: JobRow,
  leaseId: string,
  expira: Date,
  heldLanes: ReadonlyArray<{ group: GroupId; epoch: number }>,
): Reservation {
  const job = rowToJob(row);
  return {
    job,
    job_id: row.job_id as JobId,
    group_id: row.group_id as GroupId,
    lease_id: leaseId,
    lease_expires_at: expira,
    held_lanes: heldLanes,
  };
}

function rowToJob(row: JobRow): Job {
  const source =
    row.source === "campanha"
      ? { type: "campanha" as const, campaign_id: row.batch_id as never }
      : { type: "disparo_rapido" as const, blast_id: row.batch_id as never };
  return {
    job_id: row.job_id as JobId,
    account_id: row.account_id as AccountId,
    group_id: row.group_id as GroupId,
    source,
    batch_id: row.batch_id as never,
    rate_key: row.rate_key as never,
    post: row.post as Job["post"],
    template_version: row.template_version ?? undefined,
    blast_policy: (row.blast_policy as Job["politica_disparo"]) ?? undefined,
  };
}

function buildFeedback(
  p: { jobId: string; batchId: string; source: string },
  account_id: AccountId,
  state: "entregue" | "nao_entregue",
  cause: "ack_consumidor" | "nack_consumidor" | "cancelado" | "despacho_incerto",
  now: Date,
  reason?: string,
): TerminalFeedback {
  const source =
    p.source === "campanha"
      ? { type: "campanha" as const, campaign_id: p.batchId as never }
      : { type: "disparo_rapido" as const, blast_id: p.batchId as never };
  return {
    job_id: p.jobId as JobId,
    account_id,
    batch_id: p.batchId as never,
    source,
    state,
    cause,
    reason,
    terminalized_at: now,
  };
}

function randomLeaseId(): string {
  // Token oponente a ABA — único por reserva. crypto.randomUUID é suficiente.
  return globalThis.crypto.randomUUID();
}

/**
 * Cria a fila Postgres-backed. `deps.db` é o PrismaClient (singleton de
 * @divulga/db). `deps.now` permite relógio injetável em testes.
 */
export function createQueue(deps: QueueDeps): Queue {
  return new QueueImpl(deps);
}
