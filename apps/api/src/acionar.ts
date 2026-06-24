// @divulga/api — ACIONADORES dos producers (colagem de campanha + disparo rápido).
//
// Fiação fina: carrega o CampanhaSnapshot do banco e delega a LÓGICA aos
// producers de @divulga/domain. A API NÃO reimplementa nada — só monta o
// snapshot (template/cupom/variáveis/grupos elegíveis) e chama processarLink /
// dispararRapido. O envio real sai pela outbox → relay → fila.

import { prisma, withConta } from "@divulga/db";
import { criarFakeShopeeClient, type ShopeeClient } from "@divulga/shopee";
import {
  dispararRapido,
  processarLink,
  type CampanhaSnapshot,
  type DisparoRapidoEntrada,
  type PipelineDeps,
  type ProcessarLinkResultado,
} from "@divulga/domain";
import type { ContaId, GrupoId } from "@divulga/queue";
import type { Cupom, VariavelLib } from "@divulga/domain";

/**
 * Carrega o snapshot da campanha do banco: grupos-alvo ELEGÍVEIS (estado ativo,
 * membership ∈ {ativo,curado}, habilitado), template, variáveis, cupom, preview
 * e duração de cooldown (override da campanha ?? conta).
 */
export async function carregarCampanhaSnapshot(
  contaId: string,
  campanhaId: string,
): Promise<CampanhaSnapshot | null> {
  return withConta(
    contaId,
    async (tx) => {
      const c = await tx.campanha.findUnique({
        where: { id: campanhaId },
        include: { template: true, cupom: true, grupos: { include: { grupo: true } } },
      });
      if (!c) return null;

      const conta = await tx.conta.findUnique({ where: { id: contaId } });
      const cooldownDuracaoMs = c.cooldownDuracaoOverrideMs ?? conta?.cooldownDuracaoMs ?? 43_200_000;

      // grupos-alvo elegíveis.
      const grupos: GrupoId[] = c.grupos
        .filter(
          (cg) =>
            cg.grupo.estado === "ativo" &&
            cg.grupo.habilitado &&
            (cg.grupo.membership === "ativo" || cg.grupo.membership === "curado"),
        )
        .map((cg) => cg.grupoId as GrupoId);

      // variáveis da conta (slug → valores).
      const vars = await tx.variavel.findMany({
        where: { contaId, estado: "ativo" },
        include: { valores: true },
      });
      const variaveis: VariavelLib[] = vars.map((v) => ({
        slug: v.slug.replace(/^\$/, ""),
        valores: v.valores.map((vv) => vv.valor),
      }));

      const cupom: Cupom | null = c.cupom
        ? {
            tipo: c.cupom.tipo,
            valor: Number(c.cupom.valor),
            tetoDesconto: c.cupom.tetoDesconto ? Number(c.cupom.tetoDesconto) : null,
            codigo: c.cupom.codigo,
            shopIdRestricao: c.cupom.shopIdRestricao,
            minimoCompra: c.cupom.minimoCompra ? Number(c.cupom.minimoCompra) : null,
            validadeInicio: c.cupom.validadeInicio,
            validadeFim: c.cupom.validadeFim,
            ativo: c.cupom.status === "ativo",
          }
        : null;

      const janela = c.janela as { inicio: string; fim: string } | null;

      return {
        campanhaId,
        contaId: contaId as ContaId,
        grupos,
        template: { corpo: c.template?.corpo ?? "$link_produto", version: c.template?.version ?? 1 },
        variaveis,
        cupom,
        preview: {
          titulo: c.previewTitulo,
          descricao: c.previewDescricao,
          imagem: c.previewImagem,
          corFundo: c.previewCorFundo,
        },
        previewModo: c.previewModo,
        politica:
          janela && c.intervaloMs != null
            ? {
                janela,
                dias_semana: c.diasSemana,
                intervalo_seg: Math.round(c.intervaloMs / 1000),
              }
            : undefined,
        converterAfiliado: c.converterAfiliado,
        cooldownDuracaoMs,
      } satisfies CampanhaSnapshot;
    },
    prisma,
  );
}

/** Deps default dos producers (Shopee fake em dev; injetar o real em prod). */
export function depsPadrao(shopee: ShopeeClient = criarFakeShopeeClient()): PipelineDeps {
  return { shopee, db: prisma };
}

/**
 * Rota CAMPANHA via COLAGEM: a UI cola 1 link → resolve/reserva/monta/grava por
 * grupo. (Sem onInbound/dedup de wire; o pipeline é o mesmo da ingestão.)
 */
export async function acionarColagem(
  contaId: string,
  campanhaId: string,
  linkCru: string,
  deps: PipelineDeps = depsPadrao(),
): Promise<ProcessarLinkResultado> {
  const campanha = await carregarCampanhaSnapshot(contaId, campanhaId);
  if (!campanha) {
    throw new Error(`campanha ${campanhaId} não encontrada`);
  }
  return processarLink(deps, { contaId: contaId as ContaId, campanha, linkCru });
}

/** Rota DISPARO RÁPIDO: msg crua + grupos ad-hoc (passagem-livre). */
export async function acionarDisparoRapido(
  e: DisparoRapidoEntrada,
  deps: PipelineDeps = depsPadrao(),
): Promise<{ aceitos: number }> {
  return dispararRapido(deps, e);
}
