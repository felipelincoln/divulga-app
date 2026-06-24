// PRODUCERS — carregadores do CampanhaSnapshot a partir do banco.
//
// Fiação fina de LEITURA: monta o `CampanhaSnapshot` (template/cupom/variáveis/
// grupos elegíveis/preview/cooldown) que o pipeline consome. Vive aqui (domínio)
// e não na api porque DUAS bordas precisam dele:
//   - a api (colagem manual)         → por `campanhaId`;
//   - o worker (ingestão onInbound)  → por `grupoEntradaJid`.
// Os dois reusam a MESMA montagem (`montarSnapshot`) — sem divergência.

import { withConta } from "@divulga/db";
import type { PrismaClient, Prisma } from "@divulga/db";
import type { ContaId, GrupoId } from "@divulga/queue";

import type { Cupom, VariavelLib } from "../montagem/tipos.js";
import type { CampanhaSnapshot } from "./tipos.js";

/** Linha de campanha já com os includes que a montagem precisa. */
type CampanhaComInclude = Prisma.CampanhaGetPayload<{
  include: { template: true; cupom: true; grupos: { include: { grupo: true } } };
}>;

const SNAPSHOT_INCLUDE = {
  template: true,
  cupom: true,
  grupos: { include: { grupo: true } },
} satisfies Prisma.CampanhaInclude;

/**
 * Monta o `CampanhaSnapshot` a partir da linha de campanha (com includes) e da
 * conta. Pura LEITURA — sem efeitos. Compartilhada pelos dois carregadores.
 */
async function montarSnapshot(
  tx: Prisma.TransactionClient,
  contaId: string,
  c: CampanhaComInclude,
): Promise<CampanhaSnapshot> {
  const conta = await tx.conta.findUnique({ where: { id: contaId } });
  const cooldownDuracaoMs =
    c.cooldownDuracaoOverrideMs ?? conta?.cooldownDuracaoMs ?? 43_200_000;

  // grupos-alvo elegíveis (estado ativo, membership ∈ {ativo,curado}, habilitado).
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
    campanhaId: c.id,
    contaId: contaId as ContaId,
    grupos,
    template: {
      corpo: c.template?.corpo ?? "$link_produto",
      version: c.template?.version ?? 1,
    },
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
}

/**
 * Carrega o snapshot da campanha do banco por `campanhaId` (rota colagem da api).
 */
export async function carregarCampanhaSnapshot(
  db: PrismaClient,
  contaId: string,
  campanhaId: string,
): Promise<CampanhaSnapshot | null> {
  return withConta(
    contaId,
    async (tx) => {
      const c = await tx.campanha.findUnique({
        where: { id: campanhaId },
        include: SNAPSHOT_INCLUDE,
      });
      if (!c) return null;
      return montarSnapshot(tx, contaId, c);
    },
    db,
  );
}

/**
 * Resolve a campanha ATIVA que escuta um grupo de entrada e devolve seu snapshot
 * (rota ingestão `onInbound` do worker). Casa o `grupoEntradaJid`:
 *   - `conta.grupoEntradaJid === grupoEntradaJid` (modelo central de 1 grupo), OU
 *   - `campanha.fonteConfig.grupo_entrada_jid === grupoEntradaJid` (por-campanha).
 * Empate (>1 ativa) → mais recente (determinístico). Nenhuma → null
 * (`onInbound` devolve `ignorado_sem_campanha`).
 */
export async function carregarCampanhaPorGrupoEntrada(
  db: PrismaClient,
  contaId: string,
  grupoEntradaJid: string,
): Promise<CampanhaSnapshot | null> {
  return withConta(
    contaId,
    async (tx) => {
      const conta = await tx.conta.findUnique({
        where: { id: contaId },
        select: { grupoEntradaJid: true },
      });
      const central = conta?.grupoEntradaJid === grupoEntradaJid;

      // Campanhas ativas com fonte=grupo_entrada (ordenadas mais-recente-primeiro
      // p/ desempate determinístico).
      const candidatas = await tx.campanha.findMany({
        where: {
          contaId,
          status: "ativa",
          estado: "ativo",
          fonte: "grupo_entrada",
        },
        include: SNAPSHOT_INCLUDE,
        orderBy: { criadoEm: "desc" },
      });

      const alvo = candidatas.find((c) => {
        // modelo central: a conta tem 1 grupo de entrada → qualquer campanha ativa casa.
        if (central) return true;
        // por-campanha: fonteConfig.grupo_entrada_jid casa o jid.
        const cfg = c.fonteConfig as { grupo_entrada_jid?: string } | null;
        return cfg?.grupo_entrada_jid === grupoEntradaJid;
      });
      if (!alvo) return null;

      return montarSnapshot(tx, contaId, alvo);
    },
    db,
  );
}
