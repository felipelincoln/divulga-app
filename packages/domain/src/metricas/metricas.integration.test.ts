// Integração: MÉTRICAS (camada de relatório) contra o Postgres real (DATABASE_URL).
//
// Cobre, por metricas.md / 03-api §7 / 01-data-model §11-13:
//  - rótulo de confiabilidade correto por métrica (clique=firme, comissão=defasada,
//    recibo=piso);
//  - reconciliação de comissão IDEMPOTENTE por conversionId (ao-vivo substituída,
//    não somada; estimada→confirmada quando valida);
//  - atribuição por GRUPO via subIds (parse posicional do utmContent + subid_mapa);
//  - não-atribuído contabilizado (clique órfão sem envio; conversion sem subId
//    conhecido);
//  - janela respeitada (fora da janela não conta);
//  - sumiço de conversionId → cancelada (não soma);
//  - funil para no clique sem chaves (sem_afiliado); grupo morto pelo clique;
//  - leitores PISO por LID distinto; captação por link/origem + sem grupo elegível.

import { randomUUID } from "node:crypto";

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { prisma, withConta, CONTA_PADRAO } from "@divulga/db";
import { registrarSubidMapa } from "@divulga/shopee";

import {
  reconciliarComissao,
  registrarComissaoForaPlataforma,
  parseUtmContent,
} from "./reconciliacao.js";
import { visaoGeral, porCampanha, porGrupo, funil, leitores, captacao } from "./consultas.js";

const CONTA = CONTA_PADRAO;

// subId1 (campanha) e subId2 (grupo) são namespaced e SEM hífen (o hífen é o
// separador posicional do utmContent; a Shopee rejeita `-` no subId — erro 11001).
// Por isso NÃO se usa o campanha_id (uuid, cheio de hífens) como subId1 cru: o
// subId1 é um token próprio (ex. `wf`+hex) mapeado ao campanha_id pelo
// `campanhaIdResolver`. Aqui mantemos um mapa subId1→campanha_id por teste.
let subId1ToCampanha: Map<string, string>;
function resolverCampanha(s: string): string {
  return subId1ToCampanha.get(s) ?? s;
}
/** Registra um subId1 (hyphen-free) apontando p/ um campanha_id (uuid). */
function mapearSubId1(subId1: string, campanhaId: string): string {
  subId1ToCampanha.set(subId1, campanhaId);
  return subId1;
}

// Janela larga de teste (todos os timestamps de fixtures caem dentro).
const DESDE = new Date("2026-06-01T00:00:00.000Z");
const ATE = new Date("2026-07-01T00:00:00.000Z");
const TS = new Date("2026-06-15T12:00:00.000Z"); // dentro da janela

async function garantirConta(): Promise<void> {
  await prisma.conta.upsert({
    where: { id: CONTA },
    update: {},
    create: { id: CONTA, nome: "Conta de teste" },
  });
}

async function criarGrupo(): Promise<string> {
  const id = randomUUID();
  await withConta(CONTA, (tx) =>
    tx.grupo.create({ data: { id, contaId: CONTA, jid: `${id}@g.us`, subject: "grupo" } }),
  );
  return id;
}

async function criarCampanha(): Promise<string> {
  const id = randomUUID();
  await withConta(CONTA, (tx) =>
    tx.campanha.create({ data: { id, contaId: CONTA, nome: "Campanha" } }),
  );
  return id;
}

/** Cria um pedido ENTREGUE (envio do producer) p/ (campanha, grupo). */
async function criarPedidoEntregue(
  campanhaId: string,
  grupoId: string,
  depositadoEm = TS,
): Promise<string> {
  const idPedido = randomUUID();
  await withConta(CONTA, (tx) =>
    tx.pedido.create({
      data: {
        idPedido,
        contaId: CONTA,
        grupoId,
        origem: "campanha",
        batchId: campanhaId,
        rateKey: grupoId,
        post: { tipo: "card", texto: "oi" },
        estado: "entregue",
        depositadoEm,
      },
    }),
  );
  return idPedido;
}

async function criarClique(
  campanhaId: string,
  grupoId: string,
  ts = TS,
  tipo: "produto" | "captacao" = "produto",
): Promise<void> {
  await withConta(CONTA, (tx) =>
    tx.cliqueEvento.create({
      data: { contaId: CONTA, batchId: campanhaId, grupoId, ts, tipo },
    }),
  );
}

async function criarRecibo(
  messageId: string,
  userLid: string,
  criadoEm = TS,
  cobertura: "normal" | "baixa" = "normal",
): Promise<void> {
  await withConta(CONTA, (tx) =>
    tx.reciboLeitura.create({
      data: { contaId: CONTA, messageId, userLid, cobertura, criadoEm, readAt: criadoEm },
    }),
  );
}

async function criarDespacho(
  idPedido: string,
  campanhaId: string,
  messageId: string,
): Promise<void> {
  // despacho exige um chip; cria um chip mínimo.
  const chipId = randomUUID();
  await withConta(CONTA, async (tx) => {
    await tx.chip.create({ data: { id: chipId, contaId: CONTA, label: "chip" } });
    await tx.despacho.create({
      data: { idPedido, contaId: CONTA, chipId, messageId, batchId: campanhaId },
    });
  });
}

async function limpar(): Promise<void> {
  await withConta(CONTA, async (tx) => {
    await tx.cliqueEvento.deleteMany({});
    await tx.comissao.deleteMany({});
    await tx.comissaoForaPlataforma.deleteMany({});
    await tx.reciboLeitura.deleteMany({});
    await tx.conviteCliqueEvento.deleteMany({});
    await tx.conviteLinkGrupo.deleteMany({});
    await tx.conviteLink.deleteMany({});
    await tx.subidMapa.deleteMany({});
    await tx.despacho.deleteMany({});
    await tx.pedido.deleteMany({});
    await tx.chaveShopeeConta.deleteMany({});
    await tx.chip.deleteMany({});
    await tx.campanha.deleteMany({});
    await tx.grupo.deleteMany({});
  });
}

beforeAll(garantirConta);
beforeEach(async () => {
  subId1ToCampanha = new Map();
  await limpar();
});
afterEach(limpar);

const RECON_OPTS = { campanhaIdResolver: resolverCampanha } as const;

/**
 * Monta o utmContent `subId1-subId2` para uma (campanha, subId2): registra um
 * subId1 hyphen-free derivado do campanha_id (uuid sem hífens) e mapeia ao
 * campanha_id pelo resolver. Assim o parse posicional `split('-')` recupera
 * exatamente `[subId1, subId2]` (o uuid cru, cheio de hífens, NÃO serviria de
 * subId — a Shopee rejeita `-`).
 */
function utm(campanhaId: string, subId2: string): string {
  const subId1 = mapearSubId1(`c${campanhaId.replace(/-/g, "")}`, campanhaId);
  return `${subId1}-${subId2}`;
}

/** reconciliarComissao já com o resolver de campanha do teste. */
async function recon(rel: Parameters<typeof reconciliarComissao>[1]) {
  return reconciliarComissao(CONTA, rel, RECON_OPTS);
}

// ════════════════════════════════════════════════════════════════════════════
// parseUtmContent (puro)
// ════════════════════════════════════════════════════════════════════════════
describe("parseUtmContent", () => {
  it("parse posicional split('-'): subId1=campanha, subId2=grupo", () => {
    expect(parseUtmContent("wfCAMP-wfGRUPO")).toEqual({ campanha: "wfCAMP", grupo: "wfGRUPO" });
    expect(parseUtmContent("wfCAMP-wfGRUPO-extra")).toEqual({
      campanha: "wfCAMP",
      grupo: "wfGRUPO",
    });
  });

  it("retorna null quando falta o 2º subId (vai pro balde não-atribuído)", () => {
    expect(parseUtmContent("wfCAMP")).toBeNull();
    expect(parseUtmContent("")).toBeNull();
    expect(parseUtmContent("-wfGRUPO")).toBeNull();
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Reconciliação de comissão
// ════════════════════════════════════════════════════════════════════════════
describe("reconciliarComissao", () => {
  it("atribui por grupo via subIds (subId2→grupo no subid_mapa)", async () => {
    const campanha = await criarCampanha();
    const grupo = await criarGrupo();
    const subId2 = "wfgrupoX";
    await registrarSubidMapa(CONTA, subId2, grupo);

    const r = await recon({
      desde: DESDE,
      ate: ATE,
      conversions: [{ conversionId: "cv1", utmContent: utm(campanha, subId2), receitaAoVivo: 10 }],
    });

    expect(r.atribuidas).toBe(1);
    expect(r.nao_atribuidas).toBe(0);

    const row = await withConta(CONTA, (tx) =>
      tx.comissao.findUnique({ where: { conversionId: "cv1" } }),
    );
    expect(row?.campanhaId).toBe(campanha);
    expect(row?.grupoId).toBe(grupo);
    expect(Number(row?.receitaAoVivo)).toBe(10);
    expect(row?.estado).toBe("ao_vivo");
  });

  it("idempotente por conversionId: re-puxar SUBSTITUI a receita ao-vivo (não soma)", async () => {
    const campanha = await criarCampanha();
    const grupo = await criarGrupo();
    await registrarSubidMapa(CONTA, "g2", grupo);
    const u = utm(campanha, "g2");

    await recon({
      desde: DESDE,
      ate: ATE,
      conversions: [{ conversionId: "cv2", utmContent: u, receitaAoVivo: 10 }],
    });
    // 2ª puxada com valor revisado.
    await recon({
      desde: DESDE,
      ate: ATE,
      conversions: [{ conversionId: "cv2", utmContent: u, receitaAoVivo: 7 }],
    });

    const all = await withConta(CONTA, (tx) => tx.comissao.findMany({}));
    expect(all).toHaveLength(1); // não duplicou
    expect(Number(all[0]!.receitaAoVivo)).toBe(7); // substituiu, não somou (≠17)
  });

  it("estimada→confirmada quando valida (estado ao_vivo→validada)", async () => {
    const campanha = await criarCampanha();
    const grupo = await criarGrupo();
    await registrarSubidMapa(CONTA, "g3", grupo);
    const u = utm(campanha, "g3");

    await recon({
      desde: DESDE,
      ate: ATE,
      conversions: [{ conversionId: "cv3", utmContent: u, receitaAoVivo: 10 }],
    });
    await recon({
      desde: DESDE,
      ate: ATE,
      conversions: [{ conversionId: "cv3", utmContent: u, receitaAoVivo: 10, receitaValidada: 9 }],
    });

    const row = await withConta(CONTA, (tx) =>
      tx.comissao.findUnique({ where: { conversionId: "cv3" } }),
    );
    expect(row?.estado).toBe("validada");
    expect(Number(row?.receitaValidada)).toBe(9);
  });

  it("não-atribuído: utmContent não parseável OU subId2 desconhecido → balde fora", async () => {
    const campanha = await criarCampanha();
    const r = await recon({
      desde: DESDE,
      ate: ATE,
      conversions: [
        { conversionId: "x1", utmContent: "semgrupo", receitaAoVivo: 5 }, // não parseia
        { conversionId: "x2", utmContent: utm(campanha, "desconhecido"), receitaAoVivo: 5 }, // subId2 sem mapa
      ],
    });
    expect(r.atribuidas).toBe(0);
    expect(r.nao_atribuidas).toBe(2);
    const all = await withConta(CONTA, (tx) => tx.comissao.findMany({}));
    expect(all).toHaveLength(0); // nada gravado em comissao
  });

  it("atribuição IMUTÁVEL: subId reportado diferente entre puxadas = anomalia, não re-atribui", async () => {
    const campanha = await criarCampanha();
    const grupoA = await criarGrupo();
    const grupoB = await criarGrupo();
    await registrarSubidMapa(CONTA, "ga", grupoA);
    await registrarSubidMapa(CONTA, "gb", grupoB);

    await recon({
      desde: DESDE,
      ate: ATE,
      conversions: [{ conversionId: "cv4", utmContent: utm(campanha, "ga"), receitaAoVivo: 10 }],
    });

    const anomalias: unknown[] = [];
    const r = await reconciliarComissao(
      CONTA,
      {
        desde: DESDE,
        ate: ATE,
        conversions: [{ conversionId: "cv4", utmContent: utm(campanha, "gb"), receitaAoVivo: 10 }],
      },
      { campanhaIdResolver: resolverCampanha, onAnomalia: (i) => anomalias.push(i) },
    );

    expect(r.anomalias_atribuicao).toBe(1);
    expect(anomalias).toHaveLength(1);
    const row = await withConta(CONTA, (tx) =>
      tx.comissao.findUnique({ where: { conversionId: "cv4" } }),
    );
    expect(row?.grupoId).toBe(grupoA); // continua no grupo original, NÃO re-atribuiu
  });

  it("sumiço de conversionId na janela re-puxada → cancelada (não soma)", async () => {
    const campanha = await criarCampanha();
    const grupo = await criarGrupo();
    await registrarSubidMapa(CONTA, "gs", grupo);
    const u = utm(campanha, "gs");

    await recon({
      desde: DESDE,
      ate: ATE,
      conversions: [
        { conversionId: "cvA", utmContent: u, receitaAoVivo: 10 },
        { conversionId: "cvB", utmContent: u, receitaAoVivo: 20 },
      ],
    });
    // 2ª puxada da MESMA janela: cvB sumiu (estorno).
    const r = await recon({
      desde: DESDE,
      ate: ATE,
      conversions: [{ conversionId: "cvA", utmContent: u, receitaAoVivo: 10 }],
    });
    expect(r.canceladas).toBe(1);

    const cvB = await withConta(CONTA, (tx) =>
      tx.comissao.findUnique({ where: { conversionId: "cvB" } }),
    );
    expect(cvB?.estado).toBe("cancelada");

    // a métrica não soma a cancelada.
    const vg = await visaoGeral(CONTA, { desde: DESDE, ate: ATE });
    expect(vg.comissao_estimada.valor).toBe(10); // só cvA (cvB cancelada não soma)
  });

  it("registra comissão fora da plataforma: X de Y veio de nós, resto é fora", async () => {
    const campanha = await criarCampanha();
    const grupo = await criarGrupo();
    await registrarSubidMapa(CONTA, "gf", grupo);
    await recon({
      desde: DESDE,
      ate: ATE,
      conversions: [
        { conversionId: "cf1", utmContent: utm(campanha, "gf"), receitaAoVivo: 30, receitaValidada: 30 },
      ],
    });

    const fora = await registrarComissaoForaPlataforma(
      CONTA,
      { desde: DESDE, ate: ATE },
      100, // total validatedReport da conta
    );
    expect(fora.atribuido_nossas).toBe(30);
    expect(fora.resto_fora).toBe(70);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Consultas — rótulos de confiabilidade + atribuição + janela
// ════════════════════════════════════════════════════════════════════════════
describe("consultas / rótulos de confiabilidade", () => {
  it("visão geral: clique=firme, comissão=defasada, leitores=piso", async () => {
    const campanha = await criarCampanha();
    const grupo = await criarGrupo();
    await registrarSubidMapa(CONTA, "vg", grupo);

    await criarPedidoEntregue(campanha, grupo);
    await criarClique(campanha, grupo);
    await criarRecibo("m1", "lidA");
    await recon({
      desde: DESDE,
      ate: ATE,
      conversions: [
        { conversionId: "vg1", utmContent: utm(campanha, "vg"), receitaAoVivo: 5, receitaValidada: 4 },
      ],
    });

    const vg = await visaoGeral(CONTA, { desde: DESDE, ate: ATE });
    expect(vg.cliques.fonte_confiabilidade).toBe("firme");
    expect(vg.comissao_estimada.fonte_confiabilidade).toBe("defasada");
    expect(vg.comissao_confirmada.fonte_confiabilidade).toBe("defasada");
    expect(vg.leitores_distintos.fonte_confiabilidade).toBe("piso");
    expect(vg.cliques.valor).toBe(1);
    expect(vg.comissao_estimada.valor).toBe(5);
    expect(vg.comissao_confirmada.valor).toBe(4);
    expect(vg.entregas.valor).toBe(1);
    expect(vg.leitores_distintos.valor).toBe(1);
    // janela explícita no envelope.
    expect(vg.janela.desde).toEqual(DESDE);
    expect(vg.janela.ate).toEqual(ATE);
  });

  it("clique órfão (sem envio) é contabilizado como não-atribuído, não no total", async () => {
    const campanha = await criarCampanha();
    const grupoComEnvio = await criarGrupo();
    const grupoOrfao = await criarGrupo();

    await criarPedidoEntregue(campanha, grupoComEnvio);
    await criarClique(campanha, grupoComEnvio); // atribuído
    await criarClique(campanha, grupoOrfao); // órfão (sem pedido)

    const vg = await visaoGeral(CONTA, { desde: DESDE, ate: ATE });
    expect(vg.cliques.valor).toBe(1); // só o atribuído
    expect(vg.nao_atribuido).toBe(1); // o órfão, contabilizado à parte
  });

  it("janela respeitada: clique/comissão/recibo fora da janela não contam", async () => {
    const campanha = await criarCampanha();
    const grupo = await criarGrupo();
    await registrarSubidMapa(CONTA, "jw", grupo);
    await criarPedidoEntregue(campanha, grupo, TS);

    const FORA = new Date("2026-08-15T12:00:00.000Z"); // fora de [DESDE, ATE)
    await criarClique(campanha, grupo, FORA);
    await criarRecibo("mf", "lidFora", FORA);
    await recon({
      desde: new Date("2026-08-01T00:00:00.000Z"),
      ate: new Date("2026-09-01T00:00:00.000Z"),
      conversions: [{ conversionId: "jwfora", utmContent: utm(campanha, "jw"), receitaAoVivo: 9 }],
    });

    const vg = await visaoGeral(CONTA, { desde: DESDE, ate: ATE });
    expect(vg.cliques.valor).toBe(0);
    expect(vg.comissao_estimada.valor).toBe(0);
    expect(vg.leitores_distintos.valor).toBe(0);
    expect(vg.nao_atribuido).toBe(0);
  });

  it("por-campanha e por-grupo: cliques firme + comissão defasada, atribuídos por grupo", async () => {
    const campanha = await criarCampanha();
    const grupoA = await criarGrupo();
    const grupoB = await criarGrupo();
    await registrarSubidMapa(CONTA, "pa", grupoA);

    await criarPedidoEntregue(campanha, grupoA);
    await criarPedidoEntregue(campanha, grupoB);
    await criarClique(campanha, grupoA);
    await criarClique(campanha, grupoA);
    await criarClique(campanha, grupoB);
    await recon({
      desde: DESDE,
      ate: ATE,
      conversions: [
        { conversionId: "pc1", utmContent: utm(campanha, "pa"), receitaAoVivo: 12, receitaValidada: 10 },
      ],
    });

    const pc = await porCampanha(CONTA, { desde: DESDE, ate: ATE });
    expect(pc.fonte_cliques).toBe("firme");
    expect(pc.fonte_comissao).toBe("defasada");
    const linha = pc.linhas.find((l) => l.campanha_id === campanha)!;
    expect(linha.cliques).toBe(3);
    expect(linha.entregas).toBe(2);
    expect(linha.conversoes).toBe(1);
    expect(linha.comissao_estimada).toBe(12);
    expect(linha.comissao_confirmada).toBe(10);

    const pg = await porGrupo(CONTA, campanha, { desde: DESDE, ate: ATE });
    const lA = pg.linhas.find((l) => l.grupo_id === grupoA)!;
    const lB = pg.linhas.find((l) => l.grupo_id === grupoB)!;
    expect(lA.cliques).toBe(2);
    expect(lA.comissao_confirmada).toBe(10); // atribuída ao grupo A via subId2
    expect(lB.cliques).toBe(1);
    expect(lB.comissao_confirmada).toBe(0); // sem comissão atribuída
  });

  it("grupo morto: entregou mas sem clique (detecção pelo clique)", async () => {
    const campanha = await criarCampanha();
    const vivo = await criarGrupo();
    const morto = await criarGrupo();
    await criarPedidoEntregue(campanha, vivo);
    await criarPedidoEntregue(campanha, morto);
    await criarClique(campanha, vivo);

    const pg = await porGrupo(CONTA, campanha, { desde: DESDE, ate: ATE });
    expect(pg.linhas.find((l) => l.grupo_id === vivo)!.grupo_morto).toBe(false);
    expect(pg.linhas.find((l) => l.grupo_id === morto)!.grupo_morto).toBe(true);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Funil
// ════════════════════════════════════════════════════════════════════════════
describe("funil", () => {
  it("sem chaves ativas → sem_afiliado=true (funil para no clique)", async () => {
    const campanha = await criarCampanha();
    const grupo = await criarGrupo();
    await criarPedidoEntregue(campanha, grupo);
    await criarClique(campanha, grupo);

    const f = await funil(CONTA, campanha, { desde: DESDE, ate: ATE });
    expect(f.envio).toBe(1);
    expect(f.clique).toBe(1);
    expect(f.conversao).toBe(0);
    expect(f.sem_afiliado).toBe(true);
  });

  it("com chaves ativas → sem_afiliado=false e conversão contabilizada", async () => {
    const campanha = await criarCampanha();
    const grupo = await criarGrupo();
    await registrarSubidMapa(CONTA, "fa", grupo);
    await withConta(CONTA, (tx) =>
      tx.chaveShopeeConta.create({
        data: { contaId: CONTA, appId: "app", appSecretRef: "ref", estado: "ativa" },
      }),
    );
    await criarPedidoEntregue(campanha, grupo);
    await criarClique(campanha, grupo);
    await recon({
      desde: DESDE,
      ate: ATE,
      conversions: [
        { conversionId: "fn1", utmContent: utm(campanha, "fa"), receitaAoVivo: 8, receitaValidada: 7 },
      ],
    });

    const f = await funil(CONTA, campanha, { desde: DESDE, ate: ATE });
    expect(f.sem_afiliado).toBe(false);
    expect(f.conversao).toBe(1);
    expect(f.comissao_confirmada).toBe(7);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Leitores (PISO)
// ════════════════════════════════════════════════════════════════════════════
describe("leitores", () => {
  it("leitores distintos por LID (PISO) + ranking de engajamento", async () => {
    await criarRecibo("m1", "lidA");
    await criarRecibo("m2", "lidA"); // mesmo LID, 2 recibos
    await criarRecibo("m3", "lidB");
    await criarRecibo("m4", "lidC", TS, "baixa"); // cobertura baixa

    const r = await leitores(CONTA, { desde: DESDE, ate: ATE });
    expect(r.leitores_distintos.fonte_confiabilidade).toBe("piso");
    expect(r.leitores_distintos.valor).toBe(3); // A, B, C distintos
    expect(r.ranking[0]!.lid).toBe("lidA"); // mais engajado
    expect(r.ranking[0]!.engajamento).toBe(2);
    expect(r.cobertura_baixa).toBe(1);
  });

  it("filtra por campanha via messageId→envio (despacho), nunca LID→envio", async () => {
    const campanha = await criarCampanha();
    const grupo = await criarGrupo();
    const idPedido = await criarPedidoEntregue(campanha, grupo);
    await criarDespacho(idPedido, campanha, "msgCamp");
    await criarRecibo("msgCamp", "lidX"); // recibo da campanha
    await criarRecibo("msgOutra", "lidY"); // recibo de outra mensagem

    const r = await leitores(CONTA, { desde: DESDE, ate: ATE, campanhaId: campanha });
    expect(r.leitores_distintos.valor).toBe(1); // só lidX (casou por messageId)
    expect(r.ranking.map((x) => x.lid)).toEqual(["lidX"]);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Captação (convite)
// ════════════════════════════════════════════════════════════════════════════
describe("captacao", () => {
  it("cliques de convite por link/origem (FIRME) + sem grupo elegível", async () => {
    const grupo = await criarGrupo();
    const linkId = randomUUID();
    await withConta(CONTA, (tx) =>
      tx.conviteLink.create({ data: { id: linkId, contaId: CONTA, nome: "Link", origemLabel: "insta" } }),
    );
    await withConta(CONTA, async (tx) => {
      await tx.conviteCliqueEvento.create({
        data: { contaId: CONTA, conviteLinkId: linkId, origemLabel: "insta", ts: TS, roteadoParaGrupoId: grupo },
      });
      await tx.conviteCliqueEvento.create({
        data: { contaId: CONTA, conviteLinkId: linkId, origemLabel: "insta", ts: TS, roteadoParaGrupoId: grupo },
      });
      await tx.conviteCliqueEvento.create({
        data: { contaId: CONTA, conviteLinkId: linkId, origemLabel: "insta", ts: TS, semGrupoElegivel: true },
      });
    });

    const c = await captacao(CONTA, { desde: DESDE, ate: ATE });
    expect(c.fonte_confiabilidade).toBe("firme");
    const linha = c.linhas.find((l) => l.convite_link_id === linkId)!;
    expect(linha.cliques).toBe(3);
    expect(linha.roteados).toBe(2);
    expect(linha.sem_grupo_elegivel).toBe(1);
    expect(c.cliques_sem_grupo_elegivel_total).toBe(1);
  });
});
