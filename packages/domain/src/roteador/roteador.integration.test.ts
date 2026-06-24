// Integração do ROTEADOR DE CONVITE contra o Postgres real (DATABASE_URL).
//
// Cobre: CRUD (link ilimitado com subconjunto de grupos; habilitar/desabilitar/
// arquivar), roteamento (melhor grupo = menos cheio), RESERVA OTIMISTA não estoura
// sob 2 cliques concorrentes, grupo cheio/inelegível pula, e cache de invite (TTL +
// re-busca via transporte). O transporte é um fake (LeitorConviteTransporte).

import { randomUUID } from "node:crypto";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { prisma, withConta, CONTA_PADRAO } from "@divulga/db";

import { ConviteLinkStore } from "./crud.js";
import { Roteador } from "./roteador.js";
import type { LeitorConviteTransporte } from "./tipos.js";

const CONTA = CONTA_PADRAO;
let agora = new Date("2026-06-24T12:00:00.000Z");
const clock = () => agora;

// ── Fake do transporte: invite code por grupo + contador de chamadas. ──────────
class FakeTransporte implements LeitorConviteTransporte {
  codes = new Map<string, string>(); // grupoId → invite code
  membros = new Map<string, number>();
  inelegiveis = new Set<string>(); // grupos sem chip admin (lança)
  chamadasInvite = new Map<string, number>();

  async lerInviteCode(grupoId: string): Promise<string> {
    this.chamadasInvite.set(grupoId, (this.chamadasInvite.get(grupoId) ?? 0) + 1);
    if (this.inelegiveis.has(grupoId)) {
      throw new Error("sem chip admin operável");
    }
    return this.codes.get(grupoId) ?? `code-${grupoId}`;
  }

  async lerContagemMembros(grupoId: string): Promise<number> {
    return this.membros.get(grupoId) ?? 0;
  }
}

let store: ConviteLinkStore;
let transporte: FakeTransporte;

async function garantirConta(): Promise<void> {
  await prisma.conta.upsert({
    where: { id: CONTA },
    update: {},
    create: { id: CONTA, nome: "Conta de teste" },
  });
}

/** Cria um grupo com contagem de membros lida AGORA (snapshot fresco p/ reseed). */
async function criarGrupo(
  membros: number,
  opts: { membership?: string } = {},
): Promise<string> {
  const id = randomUUID();
  await withConta(CONTA, (tx) =>
    tx.grupo.create({
      data: {
        id,
        contaId: CONTA,
        jid: `${id}@g.us`,
        subject: "g",
        membership: (opts.membership ?? "ativo") as never,
        membrosCount: membros,
        membrosCountLidoEm: agora,
      },
    }),
  );
  return id;
}

async function espacoEstimado(linkId: string, grupoId: string): Promise<number> {
  const row = await prisma.conviteLinkGrupo.findUnique({
    where: { conviteLinkId_grupoId: { conviteLinkId: linkId, grupoId } },
    select: { espacoEstimado: true },
  });
  return row?.espacoEstimado ?? -1;
}

async function limpar(): Promise<void> {
  await withConta(CONTA, async (tx) => {
    await tx.conviteCliqueEvento.deleteMany({});
    await tx.conviteLinkGrupo.deleteMany({});
    await tx.conviteLink.deleteMany({});
    await tx.grupoInviteCache.deleteMany({});
    // Limpa residência que FK-referencia grupo (de suítes vizinhas que partilham a
    // CONTA_PADRAO) p/ poder apagar os grupos sem violar FK.
    await tx.subidMapa.deleteMany({});
    await tx.chipGrupo.deleteMany({});
    await tx.grupo.deleteMany({});
  });
}

beforeAll(async () => {
  await garantirConta();
});
beforeEach(async () => {
  agora = new Date("2026-06-24T12:00:00.000Z");
  await limpar();
  transporte = new FakeTransporte();
  store = new ConviteLinkStore({ db: prisma });
});
afterEach(async () => {
  await limpar();
});
afterAll(async () => {
  await prisma.$disconnect();
});

function novoRoteador(over: Partial<ConstructorParameters<typeof Roteador>[0]> = {}): Roteador {
  return new Roteador({
    db: prisma,
    transporte,
    limiteMembros: 100,
    now: clock,
    ...over,
  });
}

// ════════════════════════════════════════════════════════════════════════════
describe("CRUD de convite_link (ilimitado, subconjunto de grupos)", () => {
  it("cria um link com APENAS um subconjunto dos grupos da conta", async () => {
    const g1 = await criarGrupo(10);
    const g2 = await criarGrupo(10);
    await criarGrupo(10); // g3 NÃO entra no link

    const view = await store.criar(CONTA, {
      id: "link-a",
      nome: "Nicho A",
      grupoIds: [g1, g2],
      origemLabel: "instagram",
    });

    expect(view.id).toBe("link-a");
    expect(view.estado).toBe("ativo");
    expect(view.grupoIds.sort()).toEqual([g1, g2].sort());
    expect(view.origemLabel).toBe("instagram");
  });

  it("links ILIMITADOS: vários links, cada um com seu conjunto", async () => {
    const g1 = await criarGrupo(10);
    const g2 = await criarGrupo(10);
    await store.criar(CONTA, { id: "l1", nome: "1", grupoIds: [g1] });
    await store.criar(CONTA, { id: "l2", nome: "2", grupoIds: [g2] });
    await store.criar(CONTA, { id: "l3", nome: "3", grupoIds: [g1, g2] });

    const todos = await store.listar(CONTA);
    expect(todos.map((l) => l.id).sort()).toEqual(["l1", "l2", "l3"]);
    expect(todos.find((l) => l.id === "l3")!.grupoIds.sort()).toEqual([g1, g2].sort());
  });

  it("definirGrupos substitui o conjunto preservando espaço dos mantidos", async () => {
    const g1 = await criarGrupo(10);
    const g2 = await criarGrupo(10);
    const g3 = await criarGrupo(10);
    await store.criar(CONTA, { id: "l", nome: "l", grupoIds: [g1, g2] });

    // reconcilia o espaço (snapshot fresco) e gasta 1 num clique.
    await novoRoteador().reconciliarEspaco(CONTA, "l");
    await novoRoteador().rotear(CONTA, "l"); // 1 reserva no melhor (empate→g1/g2)
    const antes1 = await espacoEstimado("l", g1);
    const antes2 = await espacoEstimado("l", g2);

    await store.definirGrupos(CONTA, "l", [g1, g3]); // remove g2, mantém g1, add g3
    const view = await store.obter(CONTA, "l");
    expect(view!.grupoIds.sort()).toEqual([g1, g3].sort());
    // g1 manteve seu espaco_estimado; g3 entra em 0 (semeado no próximo rotear).
    expect(await espacoEstimado("l", g1)).toBe(antes1);
    expect(await espacoEstimado("l", g3)).toBe(0);
    // sanity: g2 saiu.
    expect(await espacoEstimado("l", g2)).toBe(-1);
    expect(antes2).toBeGreaterThanOrEqual(0);
  });

  it("habilitar/desabilitar/arquivar (nunca hard-delete)", async () => {
    const g1 = await criarGrupo(10);
    await store.criar(CONTA, { id: "l", nome: "l", grupoIds: [g1] });

    await store.desabilitar(CONTA, "l");
    expect((await store.obter(CONTA, "l"))!.estado).toBe("desabilitado");

    await store.habilitar(CONTA, "l");
    expect((await store.obter(CONTA, "l"))!.estado).toBe("ativo");

    await store.arquivar(CONTA, "l");
    const arq = await store.obter(CONTA, "l");
    expect(arq!.estado).toBe("arquivado"); // ainda existe (tombstone lógico)
    // listar default oculta arquivados; com flag aparece.
    expect((await store.listar(CONTA)).find((l) => l.id === "l")).toBeUndefined();
    expect(
      (await store.listar(CONTA, { incluirArquivados: true })).find((l) => l.id === "l"),
    ).toBeDefined();
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe("roteamento — melhor grupo (menos cheio)", () => {
  it("escolhe o grupo MENOS cheio entre os do link", async () => {
    const cheio = await criarGrupo(90); // 10 vagas
    const vazio = await criarGrupo(10); // 90 vagas
    await store.criar(CONTA, { id: "l", nome: "l", grupoIds: [cheio, vazio] });

    const rot = novoRoteador();
    await rot.reconciliarEspaco(CONTA, "l");
    const r = await rot.rotear(CONTA, "l");
    expect(r.tipo).toBe("roteado");
    if (r.tipo === "roteado") {
      expect(r.grupoId).toBe(vazio);
      expect(r.url).toBe(`https://chat.whatsapp.com/code-${vazio}`);
    }
    // registrou o clique roteado.
    const ev = await prisma.conviteCliqueEvento.findFirst({ where: { conviteLinkId: "l" } });
    expect(ev?.roteadoParaGrupoId).toBe(vazio);
    expect(ev?.semGrupoElegivel).toBe(false);
  });

  it("link inexistente/arquivado/desabilitado → link_invalido", async () => {
    const g1 = await criarGrupo(10);
    await store.criar(CONTA, { id: "l", nome: "l", grupoIds: [g1] });
    await store.desabilitar(CONTA, "l");

    expect((await novoRoteador().rotear(CONTA, "l")).tipo).toBe("link_invalido");
    expect((await novoRoteador().rotear(CONTA, "nao-existe")).tipo).toBe("link_invalido");
  });

  it("propaga a origemLabel do clique (ou cai no default do link)", async () => {
    const g1 = await criarGrupo(10);
    await store.criar(CONTA, { id: "l", nome: "l", grupoIds: [g1], origemLabel: "default-src" });
    const rot = novoRoteador();
    await rot.reconciliarEspaco(CONTA, "l");

    await rot.rotear(CONTA, "l", "tiktok");
    await rot.rotear(CONTA, "l"); // usa default do link

    const evs = await prisma.conviteCliqueEvento.findMany({
      where: { conviteLinkId: "l" },
      orderBy: { ts: "asc" },
    });
    expect(evs.map((e) => e.origemLabel)).toEqual(["tiktok", "default-src"]);
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe("reserva otimista — não estoura sob concorrência", () => {
  it("dois cliques CONCORRENTES com 1 vaga só não estouram o limite", async () => {
    // único grupo com 1 vaga (99/100). 2 cliques simultâneos: 1 roteia, 1 sem_grupo.
    const g = await criarGrupo(99); // espaço = 1
    await store.criar(CONTA, { id: "l", nome: "l", grupoIds: [g] });
    // semeia o espaço primeiro (reseed determinístico, sem corrida no seed).
    const rot = novoRoteador();
    // dispara o reseed via um rotear "frio" não conta — em vez disso semeamos
    // explicitamente chamando os dois em paralelo APÓS garantir o seed:
    await semearEspaco("l", g, 1);

    const [a, b] = await Promise.all([rot.rotear(CONTA, "l"), rot.rotear(CONTA, "l")]);
    const tipos = [a.tipo, b.tipo].sort();
    expect(tipos).toEqual(["roteado", "sem_grupo"]);
    // espaço nunca foi negativo (limite respeitado).
    expect(await espacoEstimado("l", g)).toBe(0);
  });

  it("distribui cliques concorrentes entre grupos com espaço (não convergem todos no mais vazio)", async () => {
    // 2 grupos, 1 vaga cada. 2 cliques concorrentes → 1 em cada (não os 2 no mesmo).
    const g1 = await criarGrupo(99); // 1 vaga
    const g2 = await criarGrupo(99); // 1 vaga
    await store.criar(CONTA, { id: "l", nome: "l", grupoIds: [g1, g2] });
    await semearEspaco("l", g1, 1);
    await semearEspaco("l", g2, 1);

    const rot = novoRoteador();
    const [a, b] = await Promise.all([rot.rotear(CONTA, "l"), rot.rotear(CONTA, "l")]);
    expect(a.tipo).toBe("roteado");
    expect(b.tipo).toBe("roteado");
    const destinos = new Set(
      [a, b].map((r) => (r.tipo === "roteado" ? r.grupoId : null)),
    );
    expect(destinos).toEqual(new Set([g1, g2])); // um clique em cada
    expect(await espacoEstimado("l", g1)).toBe(0);
    expect(await espacoEstimado("l", g2)).toBe(0);
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe("grupo cheio / inelegível → pula pro próximo", () => {
  it("grupo cheio (espaço 0) é pulado; roteia pro que tem espaço", async () => {
    const cheio = await criarGrupo(100); // 0 vagas
    const ok = await criarGrupo(50); // 50 vagas
    await store.criar(CONTA, { id: "l", nome: "l", grupoIds: [cheio, ok] });

    const rot = novoRoteador();
    await rot.reconciliarEspaco(CONTA, "l");
    const r = await rot.rotear(CONTA, "l");
    expect(r.tipo).toBe("roteado");
    if (r.tipo === "roteado") expect(r.grupoId).toBe(ok);
  });

  it("grupo sem chip admin (invite falha) → re-rota pro próximo e devolve o espaço", async () => {
    const semAdmin = await criarGrupo(10); // mais vazio, mas inelegível
    const bom = await criarGrupo(50);
    await store.criar(CONTA, { id: "l", nome: "l", grupoIds: [semAdmin, bom] });
    transporte.inelegiveis.add(semAdmin); // lerInviteCode lança

    const rot = novoRoteador();
    await rot.reconciliarEspaco(CONTA, "l");
    const r = await rot.rotear(CONTA, "l");
    expect(r.tipo).toBe("roteado");
    if (r.tipo === "roteado") expect(r.grupoId).toBe(bom);
    // o espaço reservado no grupo inelegível foi devolvido (rollback).
    expect(await espacoEstimado("l", semAdmin)).toBe(100 - 10);
    // cache marcado inválido.
    const c = await prisma.grupoInviteCache.findUnique({ where: { grupoId: semAdmin } });
    expect(c?.valido).toBe(false);
  });

  it("TODOS cheios → sem_grupo (página de espera) e registra o clique", async () => {
    const c1 = await criarGrupo(100);
    const c2 = await criarGrupo(100);
    await store.criar(CONTA, { id: "l", nome: "l", grupoIds: [c1, c2] });

    const rot = novoRoteador();
    await rot.reconciliarEspaco(CONTA, "l");
    const r = await rot.rotear(CONTA, "l");
    expect(r.tipo).toBe("sem_grupo");
    const ev = await prisma.conviteCliqueEvento.findFirst({ where: { conviteLinkId: "l" } });
    expect(ev?.semGrupoElegivel).toBe(true);
    expect(ev?.roteadoParaGrupoId).toBeNull();
  });

  it("grupo com membership cheio/inelegivel é ignorado mesmo com espaço estimado", async () => {
    const flagCheio = await criarGrupo(10, { membership: "cheio" });
    const bom = await criarGrupo(50);
    await store.criar(CONTA, { id: "l", nome: "l", grupoIds: [flagCheio, bom] });
    // força espaço positivo no grupo marcado cheio (snapshot obsoleto).
    await semearEspaco("l", flagCheio, 90);
    await semearEspaco("l", bom, 50);

    const r = await novoRoteador().rotear(CONTA, "l");
    expect(r.tipo).toBe("roteado");
    if (r.tipo === "roteado") expect(r.grupoId).toBe(bom);
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe("cache de invite — TTL respeitado", () => {
  it("usa o cache fresco e NÃO chama o transporte de novo", async () => {
    const g = await criarGrupo(10);
    await store.criar(CONTA, { id: "l", nome: "l", grupoIds: [g] });
    const rot = novoRoteador({ inviteTtlMs: 60_000 });

    await semearEspaco("l", g, 90);
    await rot.rotear(CONTA, "l"); // 1ª: lê via transporte e cacheia
    await semearEspaco("l", g, 90); // recarrega espaço p/ um 2º clique
    await rot.rotear(CONTA, "l"); // 2ª: cache fresco → não relê

    expect(transporte.chamadasInvite.get(g)).toBe(1);
  });

  it("cache expirado (TTL) → re-busca via transporte (chip admin)", async () => {
    const g = await criarGrupo(10);
    await store.criar(CONTA, { id: "l", nome: "l", grupoIds: [g] });
    const rot = novoRoteador({ inviteTtlMs: 60_000 });

    await semearEspaco("l", g, 90);
    await rot.rotear(CONTA, "l"); // cacheia em t0
    agora = new Date(agora.getTime() + 120_000); // avança > TTL
    await semearEspaco("l", g, 90);
    await rot.rotear(CONTA, "l"); // cache velho → relê

    expect(transporte.chamadasInvite.get(g)).toBe(2);
  });

  it("invite code revogado (cache.valido=false) força re-busca", async () => {
    const g = await criarGrupo(10);
    await store.criar(CONTA, { id: "l", nome: "l", grupoIds: [g] });
    const rot = novoRoteador({ inviteTtlMs: 60_000 });

    await semearEspaco("l", g, 90);
    await rot.rotear(CONTA, "l"); // cacheia
    await withConta(CONTA, (tx) =>
      tx.grupoInviteCache.update({ where: { grupoId: g }, data: { valido: false } }),
    );
    await semearEspaco("l", g, 90);
    await rot.rotear(CONTA, "l"); // valido=false → relê

    expect(transporte.chamadasInvite.get(g)).toBe(2);
    const c = await prisma.grupoInviteCache.findUnique({ where: { grupoId: g } });
    expect(c?.valido).toBe(true); // re-revalidado
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe("reconciliarEspaco — snapshot fresco vira verdade; velho é preservado", () => {
  it("aplica limite - membros nos grupos com leitura FRESCA", async () => {
    const g = await criarGrupo(30); // membrosCountLidoEm = agora (fresco)
    await store.criar(CONTA, { id: "l", nome: "l", grupoIds: [g] });

    const n = await novoRoteador({ membrosTtlMs: 60_000 }).reconciliarEspaco(CONTA, "l");
    expect(n).toBe(1);
    expect(await espacoEstimado("l", g)).toBe(100 - 30);
  });

  it("NÃO mexe no estimado quando o snapshot de membros está VELHO (> TTL)", async () => {
    const g = await criarGrupo(30);
    await store.criar(CONTA, { id: "l", nome: "l", grupoIds: [g] });
    await semearEspaco("l", g, 5); // reservas otimistas acumuladas

    // avança o relógio além do TTL → snapshot vira "velho".
    agora = new Date(agora.getTime() + 120_000);
    const n = await novoRoteador({ membrosTtlMs: 60_000 }).reconciliarEspaco(CONTA, "l");
    expect(n).toBe(0); // nada reconciliado
    expect(await espacoEstimado("l", g)).toBe(5); // preservado (não re-inflado)
  });

  it("idempotente: reaplicar o mesmo snapshot dá o mesmo espaço", async () => {
    const g = await criarGrupo(40);
    await store.criar(CONTA, { id: "l", nome: "l", grupoIds: [g] });
    const rot = novoRoteador({ membrosTtlMs: 60_000 });

    await rot.reconciliarEspaco(CONTA, "l");
    const v1 = await espacoEstimado("l", g);
    await rot.reconciliarEspaco(CONTA, "l");
    expect(await espacoEstimado("l", g)).toBe(v1);
  });
});

/** Semeia espaco_estimado de um (link,grupo) de forma determinística p/ os testes. */
async function semearEspaco(linkId: string, grupoId: string, espaco: number): Promise<void> {
  await withConta(CONTA, (tx) =>
    tx.conviteLinkGrupo.update({
      where: { conviteLinkId_grupoId: { conviteLinkId: linkId, grupoId } },
      data: { espacoEstimado: espaco },
    }),
  );
}
