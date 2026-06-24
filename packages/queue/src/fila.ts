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
import { Prisma, withConta } from "@divulga/db";
import type {
  Cancelamento,
  ChipAck,
  ChipNack,
  FeedbackTerminal,
  Pedido,
  PoliticaDisparo,
} from "@divulga/contracts";

import type {
  CancelResultado,
  ChipId,
  ContaId,
  DepositoResultado,
  Fila,
  GrupoId,
  IdPedido,
  LeaseRaia,
  Reserva,
  ReservaReq,
  TerminalListener,
  Unsubscribe,
} from "./types.js";

interface FilaDeps {
  db: PrismaClient;
  /** Relógio injetável (testes determinísticos). Default = Date.now. */
  now?: () => Date;
}

/** Linha crua do pedido lida via raw SQL (snake_case do Postgres). */
interface PedidoRow {
  id_pedido: string;
  conta_id: string;
  grupo_id: string;
  origem: string;
  batch_id: string;
  rate_key: string;
  post: unknown;
  template_version: number | null;
  politica_disparo: unknown;
  estado: string;
  sub_estado: string | null;
  disponivel_em: Date | null;
  depositado_em: Date;
  terminal_motivo: string | null;
}

class FilaImpl implements Fila {
  private readonly db: PrismaClient;
  private readonly now: () => Date;
  private readonly listeners = new Set<TerminalListener>();

  constructor(deps: FilaDeps) {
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
  private emitTerminais(fs: FeedbackTerminal[]): void {
    for (const f of fs) {
      for (const cb of this.listeners) {
        cb(f);
      }
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  // depositar — idempotente + tombstone-check + gating inicial
  // ───────────────────────────────────────────────────────────────────────

  async depositar(envelope: Pedido): Promise<DepositoResultado> {
    const agora = this.now();
    const { sub_estado, disponivel_em } = gatingInicial(envelope, agora);

    return withConta(
      envelope.conta_id,
      async (tx) => {
        // 1. Tombstone-check: cancelado/terminal não ressuscita.
        const ts = await tx.pedidoTombstone.findUnique({
          where: { idPedido: envelope.id_pedido },
          select: { idPedido: true },
        });
        if (ts) {
          return { resultado: "tombstoned", id_pedido: envelope.id_pedido };
        }

        // 2. Upsert por id_pedido: INSERT ... ON CONFLICT DO NOTHING → duplicado.
        //    createMany c/ skipDuplicates dá o no-op idempotente sem lançar.
        const ins = await tx.pedido.createMany({
          data: [
            {
              idPedido: envelope.id_pedido,
              contaId: envelope.conta_id,
              grupoId: envelope.grupo_id,
              origem: envelope.origem.tipo as Prisma.PedidoCreateManyInput["origem"],
              batchId: envelope.batch_id,
              rateKey: envelope.rate_key,
              post: envelope.post as Prisma.InputJsonValue,
              templateVersion: envelope.template_version ?? null,
              politicaDisparo: envelope.politica_disparo
                ? (envelope.politica_disparo as Prisma.InputJsonValue)
                : Prisma.JsonNull,
              estado: "pendente",
              subEstado: sub_estado,
              disponivelEm: disponivel_em,
              depositadoEm: agora,
            },
          ],
          skipDuplicates: true,
        });

        if (ins.count === 0) {
          return { resultado: "duplicado", id_pedido: envelope.id_pedido };
        }
        return { resultado: "depositado", id_pedido: envelope.id_pedido };
      },
      this.db,
    );
  }

  // ───────────────────────────────────────────────────────────────────────
  // cancelar — compare-and-set sobre `pendente`, + tombstone + feedback
  // ───────────────────────────────────────────────────────────────────────

  async cancelar(
    conta_id: ContaId,
    alvo: Cancelamento,
  ): Promise<CancelResultado> {
    const agora = this.now();

    const out = await withConta(
      conta_id,
      async (tx) => {
        // Universo-alvo (p/ separar cancelados de ignorados).
        const where: Prisma.PedidoWhereInput =
          alvo.tipo === "id_pedido"
            ? { idPedido: alvo.id_pedido }
            : { batchId: alvo.batch_id };

        const alvos = await tx.pedido.findMany({
          where,
          select: {
            idPedido: true,
            estado: true,
            subEstado: true,
            batchId: true,
            origem: true,
          },
        });

        const cancelados: IdPedido[] = [];
        const ignorados: IdPedido[] = [];
        const feedback: FeedbackTerminal[] = [];

        for (const p of alvos) {
          // Só cancela o que está VISÍVEL (pendente, fora de lease). Já terminal
          // ou em_lease → a decisão fica com o consumidor (ack/nack).
          if (p.estado !== "pendente" || p.subEstado === "em_lease") {
            ignorados.push(p.idPedido as IdPedido);
            continue;
          }
          // CAS: só afeta `pendente` NÃO-em_lease (aguardando_*/elegivel).
          const upd = await tx.pedido.updateMany({
            where: {
              idPedido: p.idPedido,
              estado: "pendente",
              NOT: { subEstado: "em_lease" },
            },
            data: {
              estado: "nao_entregue",
              subEstado: null,
              terminalMotivo: "cancelado pelo producer",
              disponivelEm: null,
            },
          });
          if (upd.count === 0) {
            // Corrida cancel vs. consumo: virou em_lease/terminal entre o read e o write.
            ignorados.push(p.idPedido as IdPedido);
            continue;
          }
          // Tombstone durável → replay vira no-op.
          await tx.pedidoTombstone.create({
            data: {
              idPedido: p.idPedido,
              contaId: conta_id,
              estadoFinal: "cancelado",
              terminalizadoEm: agora,
            },
          });
          cancelados.push(p.idPedido as IdPedido);
          feedback.push(
            montarFeedback(p, conta_id, "nao_entregue", "cancelado", agora),
          );
        }

        return { cancelados, ignorados, feedback };
      },
      this.db,
    );

    this.emitTerminais(out.feedback);
    return { cancelados: out.cancelados, ignorados: out.ignorados };
  }

  // ───────────────────────────────────────────────────────────────────────
  // reservarProximo — o PUXAR (FOR UPDATE SKIP LOCKED), exclusivo por raia
  // ───────────────────────────────────────────────────────────────────────

  async reservarProximo(req: ReservaReq): Promise<Reserva | null> {
    if (req.raias.length === 0) return null;
    const agora = this.now();
    const adquirir = req.adquirir_lease ?? true;
    const leaseRaiaTtl = req.lease_raia_ttl_ms ?? req.lease_ttl_ms;

    try {
      return await withConta(
        req.conta_id,
        async (tx) => {
        // 1. Exclusividade por raia: descobre quais raias este owner detém AGORA
        //    (lease vivo) e, se permitido, adquire o lease das livres/expiradas.
        //    Guardamos o EPOCH de cada raia detida — o consumidor o usa p/ o
        //    heartbeat (renovarLeaseRaia exige o epoch exato; sem isso a raia
        //    expira com o socket vivo = split-brain sob o piso de cadência).
        const detidas: GrupoId[] = [];
        const raiasDetidas: Array<{ grupo: GrupoId; epoch: number }> = [];
        for (const grupo of req.raias) {
          const epoch = await acquireRaiaIfPossible(
            tx,
            req.conta_id,
            grupo,
            req.owner,
            adquirir ? leaseRaiaTtl : 0,
            agora,
            adquirir,
          );
          if (epoch !== null) {
            detidas.push(grupo);
            raiasDetidas.push({ grupo, epoch });
          }
        }
        if (detidas.length === 0) return null;

        // 2. Pull FIFO entre elegíveis com FOR UPDATE SKIP LOCKED, sobre as raias
        //    detidas. SKIP LOCKED garante que pulls concorrentes nunca colidem.
        const rows = await tx.$queryRaw<PedidoRow[]>`
          SELECT id_pedido, conta_id, grupo_id, origem, batch_id, rate_key,
                 post, template_version, politica_disparo, estado, sub_estado,
                 disponivel_em, depositado_em, terminal_motivo
          FROM pedido
          WHERE conta_id = ${req.conta_id}
            AND grupo_id = ANY(${detidas}::text[])
            AND estado = 'pendente'
            AND sub_estado = 'elegivel'
            AND (disponivel_em IS NULL OR disponivel_em <= ${agora})
          ORDER BY depositado_em ASC, id_pedido ASC
          FOR UPDATE SKIP LOCKED
          LIMIT 1
        `;

        const row = rows[0];
        if (!row) return null;

        // 3. Marca em_lease + grava lease_id/expira (anti-ABA via lease_id novo).
        const leaseId = randomLeaseId();
        const leaseExpira = new Date(agora.getTime() + req.lease_ttl_ms);
        await tx.$executeRaw`
          UPDATE pedido
          SET sub_estado = 'em_lease',
              disponivel_em = ${leaseExpira},
              terminal_motivo = ${leaseId},
              atualizado_em = ${agora}
          WHERE id_pedido = ${row.id_pedido}
        `;

        const reserva = rowToReserva(row, leaseId, leaseExpira, raiasDetidas);

        // 4. SEAM transacional: o hook do consumidor (despacho atômico — débito
        //    de saldo + INSERT despacho) commita JUNTO com a reserva. Devolver
        //    `{abortar:true}` → rollback limpo (vira null fora da TX); lançar →
        //    aborta a TX e propaga.
        if (req.aoReservar) {
          const r = await req.aoReservar(tx, reserva);
          if (r?.abortar) throw new RollbackSemErro();
        }

        return reserva;
        },
        this.db,
      );
    } catch (e) {
      // Sentinela de rollback limpo (ex.: saldo zerou na corrida) → null, sem erro.
      if (e instanceof RollbackSemErro) return null;
      throw e;
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  // ack — feedback terminal entregue (chip → fila)
  // ───────────────────────────────────────────────────────────────────────

  async ack(conta_id: ContaId, ack: ChipAck): Promise<void> {
    await this.terminalizar(
      conta_id,
      ack.id_pedido,
      "entregue",
      "entregue",
      "ack_consumidor",
      undefined,
    );
  }

  async nack(conta_id: ContaId, nack: ChipNack): Promise<void> {
    await this.terminalizar(
      conta_id,
      nack.id_pedido,
      "nao_entregue",
      "nao_entregue",
      "nack_consumidor",
      nack.motivo,
    );
  }

  private async terminalizar(
    conta_id: ContaId,
    id_pedido: IdPedido,
    estadoPedido: "entregue" | "nao_entregue",
    estadoFinalTombstone: "entregue" | "nao_entregue",
    causa: "ack_consumidor" | "nack_consumidor",
    motivo: string | undefined,
  ): Promise<void> {
    const agora = this.now();

    const feedback = await withConta(
      conta_id,
      async (tx) => {
        const p = await tx.pedido.findUnique({
          where: { idPedido: id_pedido },
          select: { idPedido: true, estado: true, batchId: true, origem: true },
        });
        if (!p) return null;
        // Idempotência: se já terminal, não re-emite (ack/nack at-least-once).
        if (p.estado !== "pendente") return null;

        // CAS: só fecha se ainda pendente (em_lease vira terminal aqui).
        const upd = await tx.pedido.updateMany({
          where: { idPedido: id_pedido, estado: "pendente" },
          data: {
            estado: estadoPedido,
            subEstado: null,
            terminalMotivo: motivo ?? causa,
            disponivelEm: null,
          },
        });
        if (upd.count === 0) return null;

        await tx.pedidoTombstone.create({
          data: {
            idPedido: id_pedido,
            contaId: conta_id,
            estadoFinal: estadoFinalTombstone,
            terminalizadoEm: agora,
          },
        });

        return montarFeedback(p, conta_id, estadoPedido, causa, agora, motivo);
      },
      this.db,
    );

    if (feedback) this.emitTerminais([feedback]);
  }

  // ───────────────────────────────────────────────────────────────────────
  // ciclo do lease de raia
  // ───────────────────────────────────────────────────────────────────────

  async adquirirLeaseRaia(
    conta_id: ContaId,
    grupo_id: GrupoId,
    owner: ChipId,
    ttl_ms: number,
  ): Promise<LeaseRaia | null> {
    const agora = this.now();
    return withConta(
      conta_id,
      (tx) => acquireRaia(tx, conta_id, grupo_id, owner, ttl_ms, agora),
      this.db,
    );
  }

  async renovarLeaseRaia(
    conta_id: ContaId,
    grupo_id: GrupoId,
    owner: ChipId,
    epoch: number,
    ttl_ms: number,
  ): Promise<boolean> {
    const agora = this.now();
    const novoExpira = new Date(agora.getTime() + ttl_ms);
    return withConta(
      conta_id,
      async (tx) => {
        // Heartbeat: estende SÓ se ainda for o dono com o epoch esperado.
        const r = await tx.$executeRaw`
          UPDATE lease_raia
          SET expira_em = ${novoExpira}, atualizado_em = ${agora}
          WHERE grupo_id = ${grupo_id}
            AND chip_id = ${owner}
            AND epoch = ${epoch}
            AND expira_em > ${agora}
        `;
        return r > 0;
      },
      this.db,
    );
  }

  async liberarLeaseRaia(
    conta_id: ContaId,
    grupo_id: GrupoId,
    owner: ChipId,
    epoch: number,
  ): Promise<void> {
    const agora = this.now();
    await withConta(
      conta_id,
      async (tx) => {
        // Soltar (overflow/handoff): só o dono atual c/ epoch certo libera.
        // Marca expirado (não deleta — preserva epoch p/ anti-ABA do próximo).
        await tx.$executeRaw`
          UPDATE lease_raia
          SET expira_em = ${agora}, atualizado_em = ${agora}
          WHERE grupo_id = ${grupo_id}
            AND chip_id = ${owner}
            AND epoch = ${epoch}
        `;
      },
      this.db,
    );
  }

  async reapStaleLeases(conta_id: ContaId): Promise<GrupoId[]> {
    const agora = this.now();
    return withConta(
      conta_id,
      async (tx) => {
        // Leases de raia expirados (chip morto/caiu) → a raia fica livre p/ outro
        // chip assumir. Não deletamos: o expira_em < now já a torna adquirível;
        // retornamos as raias afetadas p/ o orquestrador reagir.
        const rows = await tx.$queryRaw<{ grupo_id: string }[]>`
          SELECT grupo_id FROM lease_raia
          WHERE conta_id = ${conta_id} AND expira_em < ${agora}
        `;
        return rows.map((r) => r.grupo_id as GrupoId);
      },
      this.db,
    );
  }

  async reapStalePedidos(conta_id: ContaId): Promise<IdPedido[]> {
    const agora = this.now();
    return withConta(
      conta_id,
      async (tx) => {
        // Lease de PEDIDO expirado (consumidor caiu sem ack/nack) → reapresenta:
        // volta em_lease → elegivel. Lease expirado sozinho NÃO é terminal.
        const rows = await tx.$queryRaw<{ id_pedido: string }[]>`
          UPDATE pedido
          SET sub_estado = 'elegivel',
              disponivel_em = NULL,
              terminal_motivo = NULL,
              atualizado_em = ${agora}
          WHERE conta_id = ${conta_id}
            AND estado = 'pendente'
            AND sub_estado = 'em_lease'
            AND disponivel_em IS NOT NULL
            AND disponivel_em < ${agora}
          RETURNING id_pedido
        `;
        return rows.map((r) => r.id_pedido as IdPedido);
      },
      this.db,
    );
  }

  // ───────────────────────────────────────────────────────────────────────
  // tick de gating — promove aguardando_janela → elegivel, espaçando por rate_key
  // ───────────────────────────────────────────────────────────────────────

  async tickGating(conta_id: ContaId): Promise<IdPedido[]> {
    const agora = this.now();
    return withConta(
      conta_id,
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
        const promovidos = await tx.$queryRaw<{ id_pedido: string }[]>`
          WITH travados AS (
            SELECT id_pedido, rate_key, disponivel_em, depositado_em,
                   COALESCE((politica_disparo->>'intervalo_seg')::int, 0) AS intervalo_seg
            FROM pedido
            WHERE conta_id = ${conta_id}
              AND estado = 'pendente'
              AND sub_estado = 'aguardando_janela'
              AND (disponivel_em IS NULL OR disponivel_em <= ${agora})
            FOR UPDATE SKIP LOCKED
          ),
          eleitos AS (
            SELECT DISTINCT ON (t.rate_key) t.id_pedido, t.rate_key
            FROM travados t
            LEFT JOIN rate_key_liberacao l
              ON l.conta_id = ${conta_id} AND l.rate_key = t.rate_key
            WHERE l.ultima_em IS NULL
               OR l.ultima_em + (t.intervalo_seg || ' seconds')::interval <= ${agora}
            ORDER BY t.rate_key, t.disponivel_em ASC NULLS FIRST, t.depositado_em ASC
          ),
          promovidos AS (
            UPDATE pedido p
            SET sub_estado = 'elegivel', atualizado_em = ${agora}
            FROM eleitos e
            WHERE p.id_pedido = e.id_pedido
            RETURNING p.id_pedido, p.rate_key
          ),
          carimbo AS (
            INSERT INTO rate_key_liberacao (conta_id, rate_key, ultima_em)
            SELECT ${conta_id}, rate_key, ${agora} FROM promovidos
            ON CONFLICT (conta_id, rate_key)
              DO UPDATE SET ultima_em = EXCLUDED.ultima_em
          )
          SELECT id_pedido FROM promovidos
        `;
        return promovidos.map((r) => r.id_pedido as IdPedido);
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
class RollbackSemErro extends Error {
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
export function intervaloLiberado(
  ultimaEm: Date | null | undefined,
  intervaloSeg: number,
  agora: Date,
): boolean {
  if (!ultimaEm) return true; // nunca liberada → libera.
  return ultimaEm.getTime() + intervaloSeg * 1000 <= agora.getTime();
}

/**
 * Gating inicial no depósito:
 *  - SEM politica_disparo (disparo rápido, intervalo 0) → nasce elegivel agora.
 *  - COM politica → se a janela/dia está aberta agora, elegivel imediato; senão
 *    aguardando_janela com disponivel_em = próxima abertura da janela. O
 *    espaçamento por intervalo_seg da rate_key é aplicado no tick de promoção.
 */
function gatingInicial(
  envelope: Pedido,
  agora: Date,
): { sub_estado: "elegivel" | "aguardando_janela"; disponivel_em: Date } {
  const pol = envelope.politica_disparo;
  if (!pol) {
    return { sub_estado: "elegivel", disponivel_em: agora };
  }
  const proxima = proximaAbertura(pol, agora);
  if (proxima <= agora) {
    return { sub_estado: "elegivel", disponivel_em: agora };
  }
  return { sub_estado: "aguardando_janela", disponivel_em: proxima };
}

/**
 * Próxima abertura da janela (HH:MM em dias_semana), avaliada em UTC para
 * determinismo nos testes. O ajuste fino de fuso da conta é responsabilidade do
 * producer ao montar a política; aqui só gateamos pela data já normalizada.
 */
function proximaAbertura(pol: PoliticaDisparo, agora: Date): Date {
  const [hIni, mIni] = pol.janela.inicio.split(":").map((s) => Number(s));
  const [hFim, mFim] = pol.janela.fim.split(":").map((s) => Number(s));
  const dias = new Set(pol.dias_semana);

  for (let d = 0; d <= 7; d++) {
    const cand = new Date(agora);
    cand.setUTCDate(agora.getUTCDate() + d);
    const dow = cand.getUTCDay();
    if (dias.size > 0 && !dias.has(dow)) continue;

    const ini = new Date(cand);
    ini.setUTCHours(hIni ?? 0, mIni ?? 0, 0, 0);
    const fim = new Date(cand);
    fim.setUTCHours(hFim ?? 23, mFim ?? 59, 0, 0);

    if (d === 0) {
      // hoje: se dentro da janela, já abriu; se antes, abre no início de hoje.
      if (agora >= ini && agora <= fim) return agora;
      if (agora < ini) return ini;
      // depois do fim de hoje → tenta os próximos dias.
      continue;
    }
    return ini;
  }
  // Sem dia elegível na semana à frente — segura indefinidamente (fallback).
  return new Date(agora.getTime() + 7 * 24 * 60 * 60 * 1000);
}

/**
 * Adquire o lease da raia se livre/expirado; INSERT ... ON CONFLICT DO UPDATE
 * só rouba quando expira_em < now, bumpando epoch (anti-ABA). Renova se já é dono.
 */
async function acquireRaia(
  tx: Prisma.TransactionClient,
  conta_id: ContaId,
  grupo_id: GrupoId,
  owner: ChipId,
  ttl_ms: number,
  agora: Date,
): Promise<LeaseRaia | null> {
  const expira = new Date(agora.getTime() + ttl_ms);
  const rows = await tx.$queryRaw<
    { grupo_id: string; conta_id: string; chip_id: string; epoch: number; expira_em: Date }[]
  >`
    INSERT INTO lease_raia (grupo_id, conta_id, chip_id, expira_em, epoch, criado_em, atualizado_em)
    VALUES (${grupo_id}, ${conta_id}, ${owner}, ${expira}, 0, ${agora}, ${agora})
    ON CONFLICT (grupo_id) DO UPDATE
      SET chip_id = EXCLUDED.chip_id,
          expira_em = EXCLUDED.expira_em,
          epoch = lease_raia.epoch + 1,
          atualizado_em = ${agora}
      WHERE lease_raia.expira_em < ${agora}
         OR lease_raia.chip_id = ${owner}
    RETURNING grupo_id, conta_id, chip_id, epoch, expira_em
  `;
  const r = rows[0];
  if (!r) return null; // outro chip detém o lease vivo.
  return {
    grupo_id: r.grupo_id as GrupoId,
    conta_id: r.conta_id as ContaId,
    owner: r.chip_id as ChipId,
    epoch: r.epoch,
    expira_em: r.expira_em,
  };
}

/**
 * Variante usada no pull: se `adquirir`, tenta adquirir/renovar o lease; senão
 * só confirma que o owner já detém o lease vivo da raia. Retorna o EPOCH do lease
 * detido (p/ o heartbeat renovar com o epoch exato) ou `null` se o owner não pode
 * servir esta raia agora.
 */
async function acquireRaiaIfPossible(
  tx: Prisma.TransactionClient,
  conta_id: ContaId,
  grupo_id: GrupoId,
  owner: ChipId,
  ttl_ms: number,
  agora: Date,
  adquirir: boolean,
): Promise<number | null> {
  if (adquirir) {
    const lease = await acquireRaia(tx, conta_id, grupo_id, owner, ttl_ms, agora);
    return lease ? lease.epoch : null;
  }
  const rows = await tx.$queryRaw<{ epoch: number }[]>`
    SELECT epoch FROM lease_raia
    WHERE grupo_id = ${grupo_id}
      AND chip_id = ${owner}
      AND expira_em > ${agora}
  `;
  return rows.length > 0 ? rows[0]!.epoch : null;
}

function rowToReserva(
  row: PedidoRow,
  leaseId: string,
  expira: Date,
  raiasDetidas: ReadonlyArray<{ grupo: GrupoId; epoch: number }>,
): Reserva {
  const pedido = rowToPedido(row);
  return {
    pedido,
    id_pedido: row.id_pedido as IdPedido,
    grupo_id: row.grupo_id as GrupoId,
    lease_id: leaseId,
    lease_expira_em: expira,
    raias_detidas: raiasDetidas,
  };
}

function rowToPedido(row: PedidoRow): Pedido {
  const origem =
    row.origem === "campanha"
      ? { tipo: "campanha" as const, campanha_id: row.batch_id as never }
      : { tipo: "disparo_rapido" as const, disparo_id: row.batch_id as never };
  return {
    id_pedido: row.id_pedido as IdPedido,
    conta_id: row.conta_id as ContaId,
    grupo_id: row.grupo_id as GrupoId,
    origem,
    batch_id: row.batch_id as never,
    rate_key: row.rate_key as never,
    post: row.post as Pedido["post"],
    template_version: row.template_version ?? undefined,
    politica_disparo: (row.politica_disparo as Pedido["politica_disparo"]) ?? undefined,
  };
}

function montarFeedback(
  p: { idPedido: string; batchId: string; origem: string },
  conta_id: ContaId,
  estado: "entregue" | "nao_entregue",
  causa: "ack_consumidor" | "nack_consumidor" | "cancelado" | "despacho_incerto",
  agora: Date,
  motivo?: string,
): FeedbackTerminal {
  const origem =
    p.origem === "campanha"
      ? { tipo: "campanha" as const, campanha_id: p.batchId as never }
      : { tipo: "disparo_rapido" as const, disparo_id: p.batchId as never };
  return {
    id_pedido: p.idPedido as IdPedido,
    conta_id,
    batch_id: p.batchId as never,
    origem,
    estado,
    causa,
    motivo,
    terminalizado_em: agora,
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
export function criarFila(deps: FilaDeps): Fila {
  return new FilaImpl(deps);
}
