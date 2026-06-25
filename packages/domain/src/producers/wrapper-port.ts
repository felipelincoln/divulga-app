// PRODUCERS — borda do CLICK-TRACKING: liga a WrapperPort do pipeline ao
// redirect_wrapper no Prisma (get-or-create idempotente por campanha×grupo).
//
// O pipeline (linkDoGrupo) chama `deps.wrapper({contaId, batchId, grupoId,
// destino})` p/ trocar o link REAL do produto pela URL curta `/r/:slug` (UM
// segmento = o id/slug curto do wrapper). Aqui materializamos essa porta sobre
// `obterOuCriarWrapper` (lógica pura do módulo redirect) + um WrapperStore Prisma.
//
// O store roda DENTRO de withConta(contaId) — a RLS exige `app.account_id` no
// INSERT (o redirect_wrapper tem policy por conta). buscar/inserir compartilham
// a mesma tx p/ que o get-or-create seja atômico; o INSERT usa ON CONFLICT
// (batch_id, grupo_id) DO NOTHING e relê o existente (idempotente sob corrida e
// sob replay — o link já postado é estável).

import {
  getOrCreateWrapper,
  generateShortSlug,
  type WrapperRow,
  type WrapperStore,
} from "../redirect/wrapper-repo.js";
import { withAccount, type PrismaClient } from "@divulga/db";
import type { WrapperPort } from "./tipos.js";

export interface WrapperPortDeps {
  db: PrismaClient;
  /** Base pública do redirector (ex. https://r.divulga.app). Sem barra final. */
  baseUrl: string;
  /** Gera o slug curto (PK = identificador público na rota). Default = base62 9-11ch. */
  generateSlug?: () => string;
}

/** Store Prisma do redirect_wrapper, escopado a uma conta (sob RLS withConta). */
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
      // ON CONFLICT (batch_id, grupo_id, produto_canonico_id) DO NOTHING →
      // mantém o destino já postado; relemos o vencedor (corrida) p/ devolver o
      // row canônico.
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
 * Materializa a `WrapperPort` injetada no pipeline. Devolve a URL `/r/` curta
 * pra um (campanha×grupo), criando o redirect_wrapper na 1ª vez (destino = link
 * real do produto) e reusando-o depois.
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
