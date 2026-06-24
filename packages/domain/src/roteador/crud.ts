// CRUD de convite_link — links ILIMITADOS, cada um com seu subconjunto de grupos.
//
// Convenções do data-model: nunca hard-delete (arquivar = tombstone lógico);
// estado {ativo,desabilitado,arquivado}; tudo sob RLS via withConta. O N:N
// convite_link ↔ grupo vive em convite_link_grupo (com espaco_estimado p/ a
// reserva otimista, inicializado em 0 — recalculado no 1º roteamento).

import type { PrismaClient } from "@divulga/db";
import { withConta } from "@divulga/db";

import type {
  ConviteLinkView,
  CriarConviteLinkInput,
} from "./tipos.js";

export interface ConviteLinkStoreDeps {
  db: PrismaClient;
}

export class ConviteLinkStore {
  private readonly db: PrismaClient;

  constructor(deps: ConviteLinkStoreDeps) {
    this.db = deps.db;
  }

  /** Cria um link com seu subconjunto de grupos. */
  async criar(contaId: string, input: CriarConviteLinkInput): Promise<ConviteLinkView> {
    return withConta(
      contaId,
      async (tx) => {
        await tx.conviteLink.create({
          data: {
            id: input.id,
            contaId,
            nome: input.nome,
            criterio: input.criterio ?? "menos_cheio",
            origemLabel: input.origemLabel ?? null,
            grupos: {
              create: dedup(input.grupoIds).map((grupoId) => ({ grupoId })),
            },
          },
        });
        return (await carregar(tx, input.id))!;
      },
      this.db,
    );
  }

  /** Lê um link (com grupos). null se inexistente. */
  async obter(contaId: string, id: string): Promise<ConviteLinkView | null> {
    return withConta(contaId, (tx) => carregar(tx, id), this.db);
  }

  /** Lista os links da conta (default: só não-arquivados). */
  async listar(
    contaId: string,
    opts: { incluirArquivados?: boolean } = {},
  ): Promise<ConviteLinkView[]> {
    return withConta(
      contaId,
      async (tx) => {
        const rows = await tx.conviteLink.findMany({
          where: opts.incluirArquivados ? {} : { estado: { not: "arquivado" } },
          include: { grupos: { select: { grupoId: true } } },
          orderBy: { criadoEm: "asc" },
        });
        return rows.map(toView);
      },
      this.db,
    );
  }

  /** Renomeia / troca critério / troca origem default. */
  async atualizar(
    contaId: string,
    id: string,
    patch: { nome?: string; criterio?: "menos_cheio"; origemLabel?: string | null },
  ): Promise<ConviteLinkView | null> {
    return withConta(
      contaId,
      async (tx) => {
        await tx.conviteLink.update({
          where: { id },
          data: {
            ...(patch.nome !== undefined ? { nome: patch.nome } : {}),
            ...(patch.criterio !== undefined ? { criterio: patch.criterio } : {}),
            ...(patch.origemLabel !== undefined ? { origemLabel: patch.origemLabel } : {}),
          },
        });
        return carregar(tx, id);
      },
      this.db,
    );
  }

  /**
   * Define EXATAMENTE o conjunto de grupos do link (substitui). Remove os que
   * saíram, insere os novos, mantém os existentes (preservando espaco_estimado).
   */
  async definirGrupos(
    contaId: string,
    id: string,
    grupoIds: string[],
  ): Promise<ConviteLinkView | null> {
    const alvo = dedup(grupoIds);
    return withConta(
      contaId,
      async (tx) => {
        const atuais = await tx.conviteLinkGrupo.findMany({
          where: { conviteLinkId: id },
          select: { grupoId: true },
        });
        const atuaisSet = new Set(atuais.map((g) => g.grupoId));
        const alvoSet = new Set(alvo);

        const remover = atuais.filter((g) => !alvoSet.has(g.grupoId)).map((g) => g.grupoId);
        const inserir = alvo.filter((g) => !atuaisSet.has(g));

        if (remover.length > 0) {
          await tx.conviteLinkGrupo.deleteMany({
            where: { conviteLinkId: id, grupoId: { in: remover } },
          });
        }
        if (inserir.length > 0) {
          await tx.conviteLinkGrupo.createMany({
            data: inserir.map((grupoId) => ({ conviteLinkId: id, grupoId })),
          });
        }
        // toca atualizado_em do link.
        await tx.conviteLink.update({ where: { id }, data: {} });
        return carregar(tx, id);
      },
      this.db,
    );
  }

  /** Habilita (estado=ativo, limpa desabilitado_em). */
  async habilitar(contaId: string, id: string): Promise<ConviteLinkView | null> {
    return this.setEstado(contaId, id, "ativo");
  }

  /** Desabilita (estado=desabilitado) — não roteia, mas não some. */
  async desabilitar(contaId: string, id: string): Promise<ConviteLinkView | null> {
    return this.setEstado(contaId, id, "desabilitado");
  }

  /** Arquiva (tombstone lógico). NUNCA hard-delete. */
  async arquivar(contaId: string, id: string): Promise<ConviteLinkView | null> {
    return this.setEstado(contaId, id, "arquivado");
  }

  private async setEstado(
    contaId: string,
    id: string,
    estado: "ativo" | "desabilitado" | "arquivado",
  ): Promise<ConviteLinkView | null> {
    return withConta(
      contaId,
      async (tx) => {
        const now = new Date();
        await tx.conviteLink.update({
          where: { id },
          data: {
            estado,
            desabilitadoEm: estado === "desabilitado" ? now : null,
            arquivadoEm: estado === "arquivado" ? now : null,
          },
        });
        return carregar(tx, id);
      },
      this.db,
    );
  }
}

function dedup(ids: string[]): string[] {
  return [...new Set(ids)];
}

async function carregar(
  tx: Parameters<Parameters<typeof withConta>[1]>[0],
  id: string,
): Promise<ConviteLinkView | null> {
  const row = await tx.conviteLink.findUnique({
    where: { id },
    include: { grupos: { select: { grupoId: true } } },
  });
  return row ? toView(row) : null;
}

function toView(row: {
  id: string;
  nome: string;
  criterio: string;
  origemLabel: string | null;
  estado: string;
  grupos: { grupoId: string }[];
}): ConviteLinkView {
  return {
    id: row.id,
    nome: row.nome,
    criterio: row.criterio as "menos_cheio",
    origemLabel: row.origemLabel,
    estado: row.estado as ConviteLinkView["estado"],
    grupoIds: row.grupos.map((g) => g.grupoId),
  };
}
