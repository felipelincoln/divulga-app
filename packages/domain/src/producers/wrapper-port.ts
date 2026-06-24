// PRODUCERS — borda do CLICK-TRACKING: liga a WrapperPort do pipeline ao
// redirect_wrapper no Prisma (get-or-create idempotente por campanha×grupo).
//
// O pipeline (linkDoGrupo) chama `deps.wrapper({contaId, batchId, grupoId,
// destino})` p/ trocar o link REAL do produto pela URL curta `/r/:slug` (UM
// segmento = o id/slug curto do wrapper). Aqui materializamos essa porta sobre
// `obterOuCriarWrapper` (lógica pura do módulo redirect) + um WrapperStore Prisma.
//
// O store roda DENTRO de withConta(contaId) — a RLS exige `app.conta_id` no
// INSERT (o redirect_wrapper tem policy por conta). buscar/inserir compartilham
// a mesma tx p/ que o get-or-create seja atômico; o INSERT usa ON CONFLICT
// (batch_id, grupo_id) DO NOTHING e relê o existente (idempotente sob corrida e
// sob replay — o link já postado é estável).

import {
  obterOuCriarWrapper,
  gerarSlugCurto,
  type WrapperRow,
  type WrapperStore,
} from "../redirect/wrapper-repo.js";
import { withConta, type PrismaClient } from "@divulga/db";
import type { WrapperPort } from "./tipos.js";

export interface WrapperPortDeps {
  db: PrismaClient;
  /** Base pública do redirector (ex. https://r.divulga.app). Sem barra final. */
  baseUrl: string;
  /** Gera o slug curto (PK = identificador público na rota). Default = base62 9-11ch. */
  gerarSlug?: () => string;
}

/** Store Prisma do redirect_wrapper, escopado a uma conta (sob RLS withConta). */
function prismaWrapperStore(
  db: PrismaClient,
  contaId: string,
): WrapperStore {
  return {
    async buscar(batchId, grupoId, produtoCanonicoId) {
      const w = await withConta(
        contaId,
        (tx) =>
          tx.redirectWrapper.findUnique({
            where: {
              batchId_grupoId_produtoCanonicoId: {
                batchId,
                grupoId,
                produtoCanonicoId,
              },
            },
            select: {
              id: true,
              contaId: true,
              batchId: true,
              grupoId: true,
              produtoCanonicoId: true,
              destino: true,
            },
          }),
        db,
      );
      return (w as WrapperRow | null) ?? null;
    },
    async inserir(row) {
      // ON CONFLICT (batch_id, grupo_id, produto_canonico_id) DO NOTHING →
      // mantém o destino já postado; relemos o vencedor (corrida) p/ devolver o
      // row canônico.
      return withConta(
        contaId,
        async (tx) => {
          await tx.redirectWrapper.createMany({
            data: [
              {
                id: row.id,
                contaId: row.contaId,
                batchId: row.batchId,
                grupoId: row.grupoId,
                produtoCanonicoId: row.produtoCanonicoId,
                destino: row.destino,
              },
            ],
            skipDuplicates: true,
          });
          const w = await tx.redirectWrapper.findUnique({
            where: {
              batchId_grupoId_produtoCanonicoId: {
                batchId: row.batchId,
                grupoId: row.grupoId,
                produtoCanonicoId: row.produtoCanonicoId,
              },
            },
            select: {
              id: true,
              contaId: true,
              batchId: true,
              grupoId: true,
              produtoCanonicoId: true,
              destino: true,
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
 * Materializa a `WrapperPort` injetada no pipeline. Devolve a URL `/r/` curta
 * pra um (campanha×grupo), criando o redirect_wrapper na 1ª vez (destino = link
 * real do produto) e reusando-o depois.
 */
export function criarWrapperPort(deps: WrapperPortDeps): WrapperPort {
  const gerarSlug = deps.gerarSlug ?? gerarSlugCurto;
  return async (p) => {
    const { url } = await obterOuCriarWrapper(
      {
        store: prismaWrapperStore(deps.db, p.contaId),
        baseUrl: deps.baseUrl,
        gerarSlug,
      },
      p,
    );
    return url;
  };
}
