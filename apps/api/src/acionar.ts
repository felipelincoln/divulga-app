// @divulga/api — ACIONADORES dos producers (colagem de campanha + disparo rápido).
//
// Fiação fina: carrega o CampanhaSnapshot do banco e delega a LÓGICA aos
// producers de @divulga/domain. A API NÃO reimplementa nada — só monta o
// snapshot (template/cupom/variáveis/grupos elegíveis) e chama processarLink /
// dispararRapido. O envio real sai pela outbox → relay → fila.

import { randomUUID } from "node:crypto";

import { prisma, withConta } from "@divulga/db";
import { criarShopeeDoEnv, type ShopeeClient } from "@divulga/shopee";
import { runtimeControlesDaConta, shopeeDaConta } from "@divulga/workers";
import {
  abrirLinkStatus,
  carregarCampanhaSnapshot as carregarCampanhaSnapshotDb,
  criarWrapperPort,
  dispararRapido,
  forcar,
  prepararPostsCampanha,
  processarLink,
  semearContagemLinkStatus,
  type CampanhaSnapshot,
  type DisparoRapidoEntrada,
  type PipelineDeps,
  type ProcessarLinkResultado,
  type ReverterDeps,
} from "@divulga/domain";
import type { Cancelamento } from "@divulga/contracts";
import type { ContaId } from "@divulga/queue";
import type { Context } from "./context.js";

/**
 * Carrega o snapshot da campanha do banco: grupos-alvo ELEGÍVEIS (estado ativo,
 * membership ∈ {ativo,curado}, habilitado), template, variáveis, cupom, preview
 * e duração de cooldown (override da campanha ?? conta). A montagem mora em
 * @divulga/domain (producers/snapshot) — reusada pela ingestão do worker.
 */
export function carregarCampanhaSnapshot(
  contaId: string,
  campanhaId: string,
): Promise<CampanhaSnapshot | null> {
  return carregarCampanhaSnapshotDb(prisma, contaId, campanhaId);
}

/**
 * Wrapper de click-tracking (/r/) do ambiente. `undefined` se o env não estiver
 * setado → o pipeline degrada p/ link cru (embrulharParaTracking é no-op). MESMA
 * fiação do worker (pipelineDepsDaConta) p/ que colagem/disparo embrulhem igual.
 */
function wrapperDoEnv() {
  const segredoToken = process.env.REDIRECT_TOKEN_SECRET;
  const baseUrl = process.env.REDIRECT_BASE_URL;
  if (!segredoToken || !baseUrl) return undefined;
  return criarWrapperPort({ db: prisma, segredoToken, baseUrl });
}

/** Deps default dos producers — Shopee REAL (construído do ambiente). */
export function depsPadrao(shopee: ShopeeClient = criarShopeeDoEnv()): PipelineDeps {
  return { shopee, db: prisma, wrapper: wrapperDoEnv() };
}

/**
 * Deps dos producers JÁ com as chaves DA CONTA (C7): resolve o ShopeeClient
 * por-conta (decifra o appSecret na borda; memoizado). Com chaves ativas,
 * `deps.shopee.conta` fica exposto → a colagem com `converterAfiliado` gera link
 * real. Sem chaves → fachada só-central (genérico).
 */
export async function depsPadraoDaConta(contaId: string): Promise<PipelineDeps> {
  return { shopee: await shopeeDaConta(contaId), db: prisma, wrapper: wrapperDoEnv() };
}

/**
 * Rota CAMPANHA via COLAGEM: a UI cola 1 link → resolve/reserva/monta/grava por
 * grupo. (Sem onInbound/dedup de wire; o pipeline é o mesmo da ingestão.)
 * Resolve as deps por-conta (chaves Shopee da conta) ANTES de processar.
 *
 * A3 — ABRE o campanha_link_status (log por link): `abrirLinkStatus` cria a linha
 * ⌛ recebido ANTES do pipeline e `semearContagemLinkStatus` semeia a contagem
 * esperada DEPOIS (ou fecha já ❌/⚠️ quando nada disparou). Antes, só a ingestão
 * (grupo de entrada) abria o log; a colagem ficava fora do registro. Sem
 * messageId/key reais (colagem não vem do wire), usamos placeholders sintéticos —
 * a reação no zap é só p/ a fonte=grupo_entrada (a colagem mostra status na UI).
 */
export async function acionarColagem(
  contaId: string,
  campanhaId: string,
  linkCru: string,
  deps?: PipelineDeps,
): Promise<ProcessarLinkResultado> {
  const d = deps ?? (await depsPadraoDaConta(contaId));
  const campanha = await carregarCampanhaSnapshot(contaId, campanhaId);
  if (!campanha) {
    throw new Error(`campanha ${campanhaId} não encontrada`);
  }

  // A3 — abre a linha de log ⌛ ANTES de processar (colagem não tem msg de wire).
  const linkStatusId = await abrirLinkStatus(
    { db: prisma },
    {
      contaId,
      campanhaId,
      messageId: `colagem:${randomUUID()}`,
      key: null,
      linkCru,
    },
  );

  const r = await processarLink(d, { contaId: contaId as ContaId, campanha, linkCru });

  // A3 — semeia a contagem esperada (em_andamento) ou fecha já quando nada saiu
  // (❌ link inválido/sem cobertura · ⚠️ tudo em cooldown). O fechamento por
  // entrega real é agregado pelo feedback de campanha no terminal.
  await semearContagemLinkStatus({ db: prisma }, linkStatusId, contaId, r, r.ciclo ?? null);

  return r;
}

/** Rota DISPARO RÁPIDO: msg crua + grupos ad-hoc (passagem-livre). */
export async function acionarDisparoRapido(
  e: DisparoRapidoEntrada,
  deps?: PipelineDeps,
): Promise<{ aceitos: number }> {
  const d = deps ?? (await depsPadraoDaConta(e.contaId as string));
  return dispararRapido(d, e);
}

// ── CONTROLES §1 — FORÇAR (resolve+monta na borda; delega ao domínio forcar) ──

export interface ForcarLinkEntrada {
  contaId: string;
  campanhaId: string;
  linkCru: string;
  /** subconjunto de grupos-alvo (ausente = todos os alvos elegíveis). */
  gruposIds?: readonly string[];
  /** idempotency-key da AÇÃO de forçar (header) — deriva o forcado_seq. */
  idempotencyKey: string;
  /** quem forçou (auditoria). */
  quem: string;
}

export interface ForcarItem {
  grupoId: string;
  resultado: "forcado" | "bloqueado";
  idPedido?: string;
  jaExistia?: boolean;
  motivo?: "original_em_voo";
}

export type ForcarLinkResultado =
  | { desfecho: "link_invalido" | "erro_transitorio" }
  | {
      desfecho: "resolvido";
      produtoCanonicoId: string;
      forcados: number;
      bloqueados: number;
      itens: ForcarItem[];
    };

/**
 * Acionador de FORÇAR: resolve o link→produto e monta o `post` por grupo
 * (`prepararPostsCampanha`, que reusa o pipeline testado), depois delega CADA
 * (produto × grupo) ao domínio `forcar` — que cuida da reserva forçada
 * (forcado_seq), do bloqueio-por-original-em-voo, da auditoria e da gravação
 * pedido+outbox numa TX. O relay deposita os pedidos forçados na fila.
 *
 * Idempotente por idempotency_key (mesma chave p/ todos os grupos do clique;
 * o domínio dedup por acao_forcar). A política de disparo da campanha viaja no
 * pedido forçado (mesmas janelas/intervalo); rate_key = grupo (como a campanha).
 */
export async function forcarLink(e: ForcarLinkEntrada): Promise<ForcarLinkResultado> {
  const deps = await depsPadraoDaConta(e.contaId);
  const campanha = await carregarCampanhaSnapshot(e.contaId, e.campanhaId);
  if (!campanha) throw new Error(`campanha ${e.campanhaId} não encontrada`);

  const prep = await prepararPostsCampanha(
    deps,
    { contaId: e.contaId as ContaId, campanha, linkCru: e.linkCru },
    e.gruposIds,
  );
  if (prep.desfecho !== "resolvido") return { desfecho: prep.desfecho };

  const politicaDisparo = campanha.politica
    ? {
        janela: campanha.politica.janela,
        dias_semana: campanha.politica.dias_semana,
        intervalo_seg: campanha.politica.intervalo_seg,
      }
    : undefined;

  const itens: ForcarItem[] = [];
  let forcados = 0;
  let bloqueados = 0;

  for (const p of prep.posts) {
    const r = await forcar(
      { db: prisma },
      {
        contaId: e.contaId,
        campanhaId: e.campanhaId,
        linkCru: e.linkCru,
        produtoCanonicoId: prep.produtoCanonicoId,
        grupoId: p.grupoId,
        // idempotency-key por (clique × grupo): a derivação do forcado_seq tem de
        // ser ÚNICA por grupo (senão dois grupos colidiriam na auditoria por
        // (conta × idempotency_key)). Mantém idempotência do clique inteiro.
        idempotencyKey: `${e.idempotencyKey}:${p.grupoId}`,
        quem: e.quem,
        post: p.post,
        templateVersion: p.templateVersion,
        rateKey: p.rateKey,
        ...(politicaDisparo ? { politicaDisparo } : {}),
        cooldownDuracaoMs: campanha.cooldownDuracaoMs,
      },
    );
    if (r.resultado === "forcado") {
      forcados++;
      itens.push({ grupoId: p.grupoId, resultado: "forcado", idPedido: r.idPedido, jaExistia: r.jaExistia });
    } else {
      bloqueados++;
      itens.push({ grupoId: p.grupoId, resultado: "bloqueado", motivo: r.motivo });
    }
  }

  return { desfecho: "resolvido", produtoCanonicoId: prep.produtoCanonicoId, forcados, bloqueados, itens };
}

// ── CONTROLES §2 — REVERTER (hooks vivos via runtime da orquestração) ────────

/**
 * Monta as `ReverterDeps` p/ os routers (campanhas/disparo). No ALL-IN-ONE a
 * orquestração publicou `{ fila, registry }` por conta em `runtimeControlesDaConta`
 * → o reverter cancela pendentes de VERDADE (fila.cancelar) e revoga enviados pelo
 * transporte VIVO do chip que despachou (transportePorChip). No deploy SPLIT (api/
 * workers separados) o runtime fica null NESTE processo e caímos p/ stubs
 * conservadores no-op: cancelar=∅ + transporte=null → tudo "nao_acionavel", sem
 * efeito destrutivo. O revoke cross-process é // WIRE-PROD (infra depois).
 *
 * `jidDoGrupo` é sempre real (lookup local em Grupo.jid). `notif` vem do ctx.
 */
export function depsReverter(ctx: Context): ReverterDeps {
  const rt = runtimeControlesDaConta(ctx.contaId);
  return {
    db: ctx.db,
    fila: rt
      ? rt.fila
      : {
          // SPLIT: sem fila viva neste processo → nada a cancelar (// WIRE-PROD).
          async cancelar(_contaId: string, _alvo: Cancelamento) {
            return { cancelados: [], ignorados: [] };
          },
        },
    transportePorChip: rt ? rt.transportePorChip : () => null,
    jidDoGrupo: async (grupoId: string) => {
      const g = await withConta(
        ctx.contaId,
        (tx) => tx.grupo.findUnique({ where: { id: grupoId }, select: { jid: true } }),
        ctx.db,
      );
      return g?.jid ?? null;
    },
    notif: ctx.notif,
  };
}
