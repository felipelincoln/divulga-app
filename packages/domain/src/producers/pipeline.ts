// PRODUCERS §1 — PIPELINE de 1 link (compartilhado: ingestão ↔ colagem).
//
// Núcleo reutilizado por ambas as fontes (CampanhaFonte.grupo_entrada e
// .colagem). Ordem das operações:
//
//   A. RESOLVER (rede; cache-first, fora de TX) — 3 desfechos da Shopee.
//   B. DEDUP por PRODUTO CANÔNICO — emerge das reservas por (produto×grupo×ciclo).
//   C. SELECIONAR grupos-alvo elegíveis (já filtrados no snapshot).
//   D. Por grupo, numa ÚNICA TX withConta: RESERVA → MONTA → PEDIDO+OUTBOX.
//
// Invariantes:
//  - reserva + gravação do pedido na MESMA TX ⇒ nunca reserva-fantasma nem
//    pedido-sem-reserva; se a montagem lança, o rollback inclui a reserva.
//  - id_pedido determinístico ⇒ replay/double-click são no-op (a fila faz upsert
//    idempotente + tombstone-check; aqui a outbox usa skipDuplicates).
//  - o pedido NÃO vai à fila aqui — só à outbox; o RELAY (§4) o deposita.

import { Prisma } from "@divulga/db";
import { withConta } from "@divulga/db";
import {
  getOrCreateProdutoCanonico,
  getOrCreateLinkAfiliado,
  gravarResolucao,
  lerResolucao,
  reconstruirLinkProduto,
  registrarSubidMapa,
  registrarSubidCampanhaMapa,
  ShopeeError,
} from "@divulga/shopee";
import type { ProdutoCanonico as ShopeeProduto } from "@divulga/shopee";
import type { Pedido } from "@divulga/contracts";

import { NOTIF_NOOP } from "../notificacoes/port.js";
import { montarPost } from "../montagem/montar.js";
import type { ProdutoCanonico as MontagemProduto } from "../montagem/tipos.js";
import { cicloCooldown, idPedidoCampanha } from "./ids.js";
import type {
  PipelineDeps,
  ProcessarLinkEntrada,
  ProcessarLinkResultado,
} from "./tipos.js";

/** subId Shopee aceita só alfanum, ≤50 — derivamos um namespace seguro do id. */
function subIdSeguro(id: string): string {
  return id.replace(/[^A-Za-z0-9]/g, "").slice(0, 50) || "x";
}

/** Traduz o produto canônico da Shopee p/ o produto da montagem (pura). */
function paraMontagem(prod: ShopeeProduto): MontagemProduto {
  return {
    shopId: prod.shopId,
    itemId: prod.itemId,
    nome: prod.nome,
    preco: prod.precoMin,
    imagemSegura: prod.imagemUrl,
    degradado: prod.degradado,
  };
}

/**
 * Resolve o link (cache-first) e devolve o produto canônico + id, ou um desfecho
 * de borda. Roda FORA de qualquer TX de grupo (faz rede).
 */
async function resolver(
  deps: PipelineDeps,
  contaId: string,
  linkCru: string,
): Promise<
  | { ok: true; produtoCanonicoId: string; produto: ShopeeProduto }
  | { ok: false; desfecho: "link_invalido" | "erro_transitorio" }
> {
  const agora = (deps.now ?? (() => new Date()))();

  // A.1 — cache HIT recente?
  const cache = await lerResolucao(contaId, linkCru, deps.db);
  if (cache) {
    if (cache.desfecho === "invalido_definitivo") {
      return { ok: false, desfecho: "link_invalido" };
    }
    if (cache.desfecho === "falha_transitoria") {
      return { ok: false, desfecho: "erro_transitorio" };
    }
    // resolvido: precisamos do produto p/ montar. Mesmo com HIT, re-resolvemos
    // p/ o snapshot do produto (barato no fake; no real o produto_canonico já
    // tem o dado). Aqui resolvemos via central — o cache cobre a decisão.
  }

  // A.2 — miss/resolvido: resolve via chave central (3 desfechos).
  const desf = await deps.shopee.central.resolver(linkCru, contaId);

  if (desf.tipo === "invalido_definitivo") {
    await gravarResolucao(contaId, linkCru, { desfecho: "invalido_definitivo" }, deps.db);
    return { ok: false, desfecho: "link_invalido" };
  }
  if (desf.tipo === "falha_transitoria") {
    await gravarResolucao(
      contaId,
      linkCru,
      {
        desfecho: "falha_transitoria",
        tentativas: (cache?.tentativas ?? 0) + 1,
        proximaTentativaEm: new Date(agora.getTime() + 60_000),
      },
      deps.db,
    );
    return { ok: false, desfecho: "erro_transitorio" };
  }

  // resolvido → get-or-create do produto canônico (cross-conta, sem RLS).
  const { id: produtoCanonicoId } = await getOrCreateProdutoCanonico(desf.produto, deps.db);
  await gravarResolucao(
    contaId,
    linkCru,
    { desfecho: "resolvido", produtoCanonicoId },
    deps.db,
  );
  return { ok: true, produtoCanonicoId, produto: desf.produto };
}

/**
 * CLICK-TRACKING: embrulha o link REAL (genérico/afiliado) no redirect_wrapper
 * e devolve a URL curta `/r/:batch/:grupo/:token` — é ela que vai no post (o
 * redirector 302 pro real e conta o clique). Get-or-create idempotente por
 * (campanha×grupo). Sem `deps.wrapper` (default), devolve o link cru inalterado
 * (degradação graciosa). batch_id = campanha_id (metricas.md §atribuição).
 */
async function embrulharParaTracking(
  deps: PipelineDeps,
  e: ProcessarLinkEntrada,
  produtoCanonicoId: string,
  grupoId: string,
  linkReal: string,
): Promise<string> {
  if (!deps.wrapper) return linkReal;
  return deps.wrapper({
    contaId: e.contaId,
    batchId: e.campanha.campanhaId,
    grupoId,
    // chave POR PRODUTO: cada produto da campanha tem seu wrapper (destino/slug).
    produtoCanonicoId,
    destino: linkReal,
  });
}

/**
 * Gera o link do post para um grupo: afiliado (se a campanha converte E há
 * chaves da conta) ou genérico reconstruído do par canônico (NUNCA o originUrl
 * colado). O link real é então EMBRULHADO no redirect_wrapper p/ click-tracking
 * (a URL `/r/` é o que vai no post). Faz rede no MISS — roda ANTES da TX do
 * grupo (o cache + o get-or-create do wrapper cobrem o replay).
 */
async function linkDoGrupo(
  deps: PipelineDeps,
  e: ProcessarLinkEntrada,
  produtoCanonicoId: string,
  produto: ShopeeProduto,
  grupoId: string,
): Promise<string> {
  const generico = reconstruirLinkProduto({ shopId: produto.shopId, itemId: produto.itemId });
  if (!e.campanha.converterAfiliado || !deps.shopee.conta) {
    return embrulharParaTracking(deps, e, produtoCanonicoId, grupoId, generico);
  }
  try {
    // subId2 = a MESMA derivação que vai no link (subIdSeguro do grupoId). O
    // relatório Shopee devolve este subId2 no utmContent; a reconciliação faz
    // lerSubidMapa(contaId, subId2) p/ recuperar o grupo. Sem registrar o mapa,
    // TODA comissão de campanha própria cai em "não atribuído". Registramos
    // ANTES de gerar o link (append-only/idempotente; ON CONFLICT DO NOTHING).
    const subId2Grupo = subIdSeguro(grupoId);
    const subId1Campanha = subIdSeguro(e.campanha.campanhaId);
    await registrarSubidMapa(e.contaId, subId2Grupo, grupoId, deps.db);
    // subId1 = subIdSeguro(campanha_id) é namespaced/lossy → grava o mapa inverso
    // subId1→campanha_id (append-only) p/ a reconciliação resolver a campanha do
    // relatório Shopee. Sem isto a comissão atribuiria pelo subId cru. (C9)
    await registrarSubidCampanhaMapa(e.contaId, subId1Campanha, e.campanha.campanhaId, deps.db);
    const { shortLink } = await getOrCreateLinkAfiliado(
      {
        contaId: e.contaId,
        produtoCanonicoId,
        campanhaId: e.campanha.campanhaId,
        grupoId,
      },
      () =>
        deps.shopee.conta!.gerarLinkAfiliado(
          { shopId: produto.shopId, itemId: produto.itemId },
          { campanha: subId1Campanha, grupo: subId2Grupo },
        ),
      deps.db,
    );
    return embrulharParaTracking(deps, e, produtoCanonicoId, grupoId, shortLink);
  } catch (err) {
    // CHAVES DA CONTA falharam EM OPERAÇÃO (era ativa) → avisa o usuário e pausa a
    // campanha (nunca cai pra genérico em silêncio). Efeito colateral aditivo: a
    // notificação é best-effort e o throw original PROPAGA inalterado (rollback).
    if (err instanceof ShopeeError && err.kind === "chaves_invalidas") {
      await (deps.notif ?? NOTIF_NOOP).emitir({
        tipo: "chaves_shopee_falharam",
        entidadeRef: e.contaId,
      });
    }
    throw err;
  }
}

/** Um post já montado p/ um grupo (sem reserva/pedido gravados). */
export interface PostPreparado {
  grupoId: string;
  post: Pedido["post"];
  templateVersion: number;
  link: string;
  rateKey: string;
}

export type PrepararResultado =
  | { desfecho: "link_invalido" | "erro_transitorio" }
  | {
      desfecho: "resolvido";
      produtoCanonicoId: string;
      ciclo: bigint;
      posts: PostPreparado[];
    };

/**
 * PREPARA (sem gravar) os posts de um link p/ um subconjunto de grupos — reusa o
 * MESMO resolve + geração de link (afiliado/genérico + wrapper de tracking) +
 * montagem do `processarLink`, mas NÃO toca reserva/pedido/outbox. É o pré-passo
 * que CONTROLES §1 (Forçar) precisa: resolver o link→produto e montar o `post`
 * antes de delegar ao domínio `forcar` (que cuida da reserva forçada + auditoria).
 *
 * `gruposIds`, quando dado, restringe aos grupos pedidos QUE TAMBÉM são alvo
 * elegíveis da campanha (interseção com o snapshot); ausente = todos os alvos.
 */
export async function prepararPostsCampanha(
  deps: PipelineDeps,
  e: ProcessarLinkEntrada,
  gruposIds?: readonly string[],
): Promise<PrepararResultado> {
  const agora = (deps.now ?? (() => new Date()))();

  const res = await resolver(deps, e.contaId, e.linkCru);
  if (!res.ok) return { desfecho: res.desfecho };
  const { produtoCanonicoId, produto } = res;

  const alvo = e.campanha.grupos as readonly string[];
  const grupos = gruposIds
    ? alvo.filter((g) => gruposIds.includes(g))
    : alvo;

  const ciclo = cicloCooldown(agora.getTime(), e.campanha.cooldownDuracaoMs);
  const posts: PostPreparado[] = [];

  for (const grupoId of grupos) {
    const idPedido = idPedidoCampanha({ contaId: e.contaId, produtoCanonicoId, grupoId, ciclo });
    const link = await linkDoGrupo(deps, e, produtoCanonicoId, produto, grupoId);
    const { post, templateVersion } = montarPost({
      idPedido,
      produto: paraMontagem(produto),
      link,
      template: e.campanha.template,
      variaveis: e.campanha.variaveis,
      cupom: e.campanha.cupom ?? null,
      preview: e.campanha.preview,
      modo: e.campanha.previewModo === "midia" ? "midia" : "card",
    });
    posts.push({ grupoId, post, templateVersion, link, rateKey: grupoId });
  }

  return { desfecho: "resolvido", produtoCanonicoId, ciclo, posts };
}

/**
 * §1 — processa 1 link: resolve, dedup por produto canônico (via reservas),
 * fan-out por grupo (reserva→monta→pedido+outbox). Idêntico p/ ingestão e
 * colagem.
 */
export async function processarLink(
  deps: PipelineDeps,
  e: ProcessarLinkEntrada,
): Promise<ProcessarLinkResultado> {
  const agora = (deps.now ?? (() => new Date()))();
  const vazio: ProcessarLinkResultado = {
    desfecho: "resolvido",
    gruposEsperados: 0,
    gruposDisparados: 0,
    gruposEmCooldown: 0,
    jaProcessado: false,
  };

  // Etapa A — resolver.
  const res = await resolver(deps, e.contaId, e.linkCru);
  if (!res.ok) {
    // NOTIFICAÇÃO (efeito colateral aditivo): falha transitória da Shopee = o link
    // não resolveu agora → "resolução indisponível" (entidade=campanha; reenfileire
    // manual). Coalesce na janela do catálogo. `link_invalido` é desfecho normal de
    // borda (link ruim do usuário) e NÃO notifica.
    if (res.desfecho === "erro_transitorio") {
      await (deps.notif ?? NOTIF_NOOP).emitir({
        tipo: "resolucao_indisponivel",
        entidadeRef: e.campanha.campanhaId,
      });
    }
    return { ...vazio, desfecho: res.desfecho };
  }
  const { produtoCanonicoId, produto } = res;

  // Etapa C — grupos-alvo (já filtrados no snapshot).
  const grupos = e.campanha.grupos;
  if (grupos.length === 0) {
    // resolvido mas sem cobertura → reação ❌ "sem cobertura".
    // NOTIF: `grupo_descoberto` NÃO é fiado aqui. O gate do catálogo exige um
    // PEDIDO já `aguardando_cobertura` no grupo, que só nasce quando a campanha
    // tem grupo-alvo mas a fila não acha chip curado — transição que vive no
    // substrato @divulga/queue (aguardando_cobertura), não no pipeline (que aqui
    // nem chega a gravar pedido por não ter grupo). Fiar na borda da fila que
    // marca `aguardando_cobertura`, chamando emitir({tipo:'grupo_descoberto',
    // entidadeRef: grupoId}) — o próprio emitir() reconfere o gate. Deferido.
    return { ...vazio, desfecho: "resolvido", produtoCanonicoId, gruposEsperados: 0 };
  }

  const ciclo = cicloCooldown(agora.getTime(), e.campanha.cooldownDuracaoMs);

  let gruposDisparados = 0;
  let gruposEmCooldown = 0;

  // Etapa D — por grupo: reserva → monta → pedido+outbox (uma TX por grupo).
  for (const grupoId of grupos) {
    const idPedido = idPedidoCampanha({
      contaId: e.contaId,
      produtoCanonicoId,
      grupoId,
      ciclo,
    });

    // Link gerado FORA da TX (faz rede; idempotente por cache).
    const link = await linkDoGrupo(deps, e, produtoCanonicoId, produto, grupoId);

    const disparou = await withConta(
      e.contaId,
      async (tx) => {
        // (1) RESERVA ATÔMICA — INSERT ... ON CONFLICT DO UPDATE quando `liberada`.
        // Reserva `tentativa`/`definitiva` no ciclo → DO NOTHING (dedup natural: o
        // produto já está em voo ou já entregou neste ciclo). Reserva `liberada`
        // (terminal não-entregue do ciclo anterior) é VAGA LIVRE → re-arma p/ a
        // re-tentativa no mesmo ciclo (sem isto `liberada` seria beco sem saída).
        // O WHERE no DO UPDATE devolve 1 só quando de fato re-armou.
        const reservou = await tx.$executeRaw`
          INSERT INTO reserva_cooldown
            (conta_id, produto_canonico_id, grupo_id, ciclo_cooldown, forcado_seq,
             id_pedido, estado, criado_em, atualizado_em)
          VALUES (${e.contaId}, ${produtoCanonicoId}, ${grupoId},
                  ${ciclo}, '', ${idPedido}, 'tentativa'::"ReservaCooldownEstado",
                  ${agora}, ${agora})
          ON CONFLICT (conta_id, produto_canonico_id, grupo_id, ciclo_cooldown, forcado_seq)
          DO UPDATE SET
            estado = 'tentativa'::"ReservaCooldownEstado",
            id_pedido = EXCLUDED.id_pedido,
            atualizado_em = ${agora}
          WHERE reserva_cooldown.estado = 'liberada'::"ReservaCooldownEstado"
        `;
        if (reservou === 0) {
          return false; // já reservado (tentativa/definitiva) neste ciclo → PULA.
        }

        // (2) MONTA — função pura (zero I/O). Lança → rollback (reserva incluída).
        const { post, templateVersion } = montarPost({
          idPedido,
          produto: paraMontagem(produto),
          link,
          template: e.campanha.template,
          variaveis: e.campanha.variaveis,
          cupom: e.campanha.cupom ?? null,
          preview: e.campanha.preview,
          modo: e.campanha.previewModo === "midia" ? "midia" : "card",
        });

        // (3) PEDIDO + OUTBOX na MESMA TX.
        const envelope: Pedido = {
          id_pedido: idPedido,
          conta_id: e.contaId as Pedido["conta_id"],
          grupo_id: grupoId as Pedido["grupo_id"],
          origem: { tipo: "campanha", campanha_id: e.campanha.campanhaId as never },
          batch_id: e.campanha.campanhaId as Pedido["batch_id"],
          rate_key: grupoId as string as Pedido["rate_key"], // campanha: rate_key = grupo
          post,
          template_version: templateVersion,
          ...(e.campanha.politica
            ? {
                politica_disparo: {
                  janela: e.campanha.politica.janela,
                  dias_semana: e.campanha.politica.dias_semana,
                  intervalo_seg: e.campanha.politica.intervalo_seg,
                },
              }
            : {}),
        };

        await tx.pedido.createMany({
          data: [pedidoRow(envelope, agora)],
          skipDuplicates: true,
        });
        await tx.outbox.createMany({
          data: [
            {
              contaId: e.contaId,
              idPedido,
              payload: envelope as unknown as Prisma.InputJsonValue,
              entregueAFila: false,
            },
          ],
          skipDuplicates: true,
        });
        return true;
      },
      deps.db,
    );

    if (disparou) gruposDisparados++;
    else gruposEmCooldown++;
  }

  return {
    desfecho: "resolvido",
    produtoCanonicoId,
    gruposEsperados: grupos.length,
    gruposDisparados,
    gruposEmCooldown,
    jaProcessado: gruposDisparados === 0 && gruposEmCooldown === grupos.length,
    ciclo,
  };
}

/**
 * Linha do pedido (createMany) a partir do envelope.
 *
 * GATING INICIAL: o `pedido` é gravado AQUI (FK da outbox exige que ele exista
 * antes), então o relay `depositar` o vê como `duplicado` e NÃO re-aplica gating.
 * Por isso o sub_estado inicial é semeado aqui, espelhando `gatingInicial` da
 * fila:
 *  - SEM politica_disparo (disparo rápido) → nasce `elegivel` (passagem-livre).
 *  - COM politica → nasce `aguardando_janela` com disponivel_em = agora; o
 *    `tickGating` da fila promove a `elegivel` respeitando janela/dias/intervalo
 *    por rate_key (a posse do gating fino fica na fila).
 */
export function pedidoRow(envelope: Pedido, agora: Date): Prisma.PedidoCreateManyInput {
  const passagemLivre = !envelope.politica_disparo;
  return {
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
    subEstado: passagemLivre ? "elegivel" : "aguardando_janela",
    disponivelEm: agora,
    depositadoEm: agora,
  };
}
