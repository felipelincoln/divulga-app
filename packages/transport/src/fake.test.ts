import { describe, expect, it, vi } from "vitest";

import { criarTransporte, type CriarTransporteDeps } from "./factory.js";
import { FakeTransport, type FakeConfig } from "./fake.js";
import {
  criarEchoGuard,
  InMemoryOutboundStore,
  type EchoGuard,
} from "./echo-guard.js";

import type {
  AuthStore,
  TransportConfig,
  ChipId,
  Jid,
  MessageId,
  GrupoDescoberto,
  InboundEvento,
  Recibo,
  SendErroResultado,
} from "@divulga/contracts";

// ── Helpers de fixture ───────────────────────────────────────────────────────
// ids.ts mistura dois flavors de brand (manual em Jid/MessageId; Zod-inferido nos
// eventos via z.infer). São o mesmo string em runtime. As fixtures fluem tanto p/
// params manual-branded (Transport.send) quanto p/ campos Zod-branded (eventos),
// então o helper devolve a INTERSEÇÃO dos dois — assinável em ambos os lados.
type AnyJid = Jid & InboundEvento["group_jid"];
type AnyMsg = MessageId & InboundEvento["message_id"];
const jid = (s: string) => s as unknown as AnyJid;
const msg = (s: string) => s as unknown as AnyMsg;

const CHIP = "chip-1" as ChipId;
const GRUPO_JID = jid("120363000@g.us");
const MSG = msg("msg-determin-1");

function authStore(): AuthStore {
  let blob: unknown = null;
  return {
    loadAuth: async () => blob,
    saveAuth: async (b) => {
      blob = b;
    },
  };
}

const config: TransportConfig = { jitter_min_ms: 0, jitter_max_ms: 0 };

const grupos: GrupoDescoberto[] = [
  { jid: GRUPO_JID, subject: "Promo" },
];

function fakeConfig(over: Partial<FakeConfig> = {}): FakeConfig {
  return { telefone: "+5511999999999", grupos, ...over };
}

function deps(
  over: Partial<CriarTransporteDeps> = {},
  guard?: EchoGuard,
): CriarTransporteDeps {
  return {
    authStore: authStore(),
    config,
    leaseGuard: async () => true,
    chip_id: CHIP,
    echoGuard: guard ?? criarEchoGuard(new InMemoryOutboundStore()),
    kind: "fake",
    fakeConfig: fakeConfig(),
    ...over,
  };
}

function novoFake(over: Partial<CriarTransporteDeps> = {}): FakeTransport {
  return criarTransporte(deps(over)) as FakeTransport;
}

const post = { tipo: "card" as const, texto: "oi" };

// ─────────────────────────────────────────────────────────────────────────────
describe("factory criarTransporte", () => {
  it("seleciona FakeTransport com kind=fake", () => {
    const t = criarTransporte(deps());
    expect(t.kind).toBe("fake");
  });

  it("exige fakeConfig quando kind=fake", () => {
    expect(() =>
      criarTransporte(deps({ fakeConfig: undefined })),
    ).toThrow(/fakeConfig/);
  });

  it("baileys: a factory retorna o transporte REAL (kind=baileys), não stub", () => {
    // O BaileysTransport real cumpre a interface; connect()/send() falam o
    // protocolo WhatsApp-Web de verdade (validados no e2e com WA real, não em
    // unit test). Aqui só garantimos que a factory monta o transporte certo.
    const t = criarTransporte(deps({ kind: "baileys" }));
    expect(t.kind).toBe("baileys");
    expect(typeof t.connect).toBe("function");
    expect(typeof t.send).toBe("function");
  });

  it("rejeita TRANSPORT inválido", () => {
    expect(() =>
      criarTransporte(deps({ kind: "zap" as never })),
    ).toThrow(/TRANSPORT inválido/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("handshake: connect → onQr → onOpen → onGroups", () => {
  it("dispara onOpen e onGroups (discovery no open)", async () => {
    const t = novoFake();
    const onOpen = vi.fn();
    const onGroups = vi.fn();
    t.onOpen(onOpen);
    t.onGroups(onGroups);

    await t.connect();

    expect(onOpen).toHaveBeenCalledWith({ telefone: "+5511999999999" });
    expect(onGroups).toHaveBeenCalledWith(grupos);
  });

  it("emite onQr antes de onOpen quando qr_antes_de_abrir", async () => {
    const ordem: string[] = [];
    const t = novoFake({ fakeConfig: fakeConfig({ qr_antes_de_abrir: true }) });
    t.onQr(() => ordem.push("qr"));
    t.onOpen(() => ordem.push("open"));
    t.onGroups(() => ordem.push("groups"));

    await t.connect();

    expect(ordem).toEqual(["qr", "open", "groups"]);
  });

  it("não abre se perdeu o lease (leaseGuard=false)", async () => {
    const t = novoFake({ leaseGuard: async () => false });
    const onOpen = vi.fn();
    t.onOpen(onOpen);

    await t.connect();

    expect(onOpen).not.toHaveBeenCalled();
    await expect(t.send(GRUPO_JID, post, MSG)).rejects.toMatchObject({
      erro: "NotConnected",
    });
  });

  it("unsubscribe remove o hook", async () => {
    const t = novoFake();
    const onOpen = vi.fn();
    const off = t.onOpen(onOpen);
    off();
    await t.connect();
    expect(onOpen).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("send", () => {
  it("retorna SendAck com messageId determinístico", async () => {
    const t = novoFake();
    await t.connect();
    const ack = await t.send(GRUPO_JID, post, MSG);
    expect(ack.message_id).toBe(MSG);
    expect(ack.aceito_em).toBeInstanceOf(Date);
  });

  it("reenvio com mesmo messageId é idempotente (devolve ack)", async () => {
    const t = novoFake();
    await t.connect();
    const a = await t.send(GRUPO_JID, post, MSG);
    const b = await t.send(GRUPO_JID, post, MSG);
    expect(a.message_id).toBe(b.message_id);
  });

  it("registra o messageId no echo-guard ANTES do ack", async () => {
    const store = new InMemoryOutboundStore();
    const t = novoFake({ echoGuard: criarEchoGuard(store) });
    await t.connect();
    await t.send(GRUPO_JID, post, MSG);
    expect(store.tamanho).toBe(1);
  });

  it("rejeita NotConnected se nunca conectou", async () => {
    const t = novoFake();
    await expect(t.send(GRUPO_JID, post, MSG)).rejects.toMatchObject({
      erro: "NotConnected",
    });
  });

  it("simula send_falha 'sempre' (sem ack, sem echo-guard)", async () => {
    const store = new InMemoryOutboundStore();
    const t = novoFake({
      echoGuard: criarEchoGuard(store),
      fakeConfig: fakeConfig({
        send_falha: { erro: "NotParticipant", quando: "sempre" },
      }),
    });
    await t.connect();
    await expect(t.send(GRUPO_JID, post, MSG)).rejects.toMatchObject({
      erro: "NotParticipant",
    } satisfies Partial<SendErroResultado>);
    // não foi pro wire → não registrou no guard.
    expect(store.tamanho).toBe(0);
  });

  it("simula send_falha 'n_vezes' e depois passa", async () => {
    const t = novoFake({
      fakeConfig: fakeConfig({
        send_falha: { erro: "SendFailed", quando: "n_vezes", n: 2 },
      }),
    });
    await t.connect();
    await expect(t.send(GRUPO_JID, post, MSG)).rejects.toMatchObject({
      erro: "SendFailed",
    });
    await expect(t.send(GRUPO_JID, post, MSG)).rejects.toMatchObject({
      erro: "SendFailed",
    });
    const ack = await t.send(GRUPO_JID, post, MSG);
    expect(ack.message_id).toBe(MSG);
  });

  it("respeita latencia_ack_ms", async () => {
    vi.useFakeTimers();
    try {
      const t = novoFake({ fakeConfig: fakeConfig({ latencia_ack_ms: 50 }) });
      await t.connect();
      const p = t.send(GRUPO_JID, post, MSG);
      await vi.advanceTimersByTimeAsync(50);
      const ack = await p;
      expect(ack.message_id).toBe(MSG);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("ban / desconexão dispara onLoggedOut", () => {
  it("ban_apos_n_envios emite onLoggedOut(terminal) e depois recusa sends", async () => {
    const onLoggedOut = vi.fn();
    const t = novoFake({ fakeConfig: fakeConfig({ ban_apos_n_envios: 1 }) });
    t.onLoggedOut(onLoggedOut);
    await t.connect();

    await t.send(GRUPO_JID, post, MSG); // 1º envio ok → dispara ban
    expect(onLoggedOut).toHaveBeenCalledWith(
      expect.objectContaining({ classe: "terminal" }),
    );

    await expect(
      t.send(GRUPO_JID, post, msg("msg-2")),
    ).rejects.toMatchObject({ erro: "NotConnected" });
  });

  it("simularQueda(transitorio) emite onLoggedOut transitório", async () => {
    const onLoggedOut = vi.fn();
    const t = novoFake();
    t.onLoggedOut(onLoggedOut);
    await t.connect();

    t.simularQueda("transitorio", "408");

    expect(onLoggedOut).toHaveBeenCalledWith({
      classe: "transitorio",
      motivo: "408",
    });
  });

  it("simularQueda(terminal) marca socket morto", async () => {
    const t = novoFake();
    await t.connect();
    t.simularQueda("terminal");
    await expect(t.send(GRUPO_JID, post, MSG)).rejects.toMatchObject({
      erro: "NotConnected",
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("drivers de simulação: inbound / receipts + echo-guard", () => {
  const inbound: InboundEvento = {
    group_jid: GRUPO_JID,
    message_id: MSG,
    text: "alguém respondeu",
    key: {},
  };

  it("simularInbound (não-fromMe) entrega aos hooks", async () => {
    const t = novoFake();
    const onInbound = vi.fn();
    t.onInbound(onInbound);
    const entregue = await t.simularInbound(inbound);
    expect(entregue).toBe(true);
    expect(onInbound).toHaveBeenCalledWith(inbound);
  });

  it("echo-guard BARRA o próprio eco fromMe (messageId nosso)", async () => {
    const store = new InMemoryOutboundStore();
    const t = novoFake({ echoGuard: criarEchoGuard(store) });
    await t.connect();
    await t.send(GRUPO_JID, post, MSG); // registra MSG como nosso

    const onInbound = vi.fn();
    t.onInbound(onInbound);

    const entregue = await t.simularInbound(inbound, { fromMe: true });
    expect(entregue).toBe(false);
    expect(onInbound).not.toHaveBeenCalled();
  });

  it("echo-guard DEIXA PASSAR fromMe de messageId que não é nosso", async () => {
    const t = novoFake();
    await t.connect();
    const onInbound = vi.fn();
    t.onInbound(onInbound);

    const outro: InboundEvento = {
      ...inbound,
      message_id: msg("msg-de-terceiro"),
    };
    const entregue = await t.simularInbound(outro, { fromMe: true });
    expect(entregue).toBe(true);
    expect(onInbound).toHaveBeenCalledWith(outro);
  });

  it("simularReceipts dispara onReceipts", () => {
    const t = novoFake();
    const onReceipts = vi.fn();
    t.onReceipts(onReceipts);
    const recibos: Recibo[] = [
      { message_id: MSG, user_jid: "lid-1", delivered_at: new Date() },
    ];
    t.simularReceipts(recibos);
    expect(onReceipts).toHaveBeenCalledWith(recibos);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("echo-guard DURÁVEL sobrevive a 'restart'", () => {
  it("um store compartilhado mantém o sent entre instâncias de transporte", async () => {
    const store = new InMemoryOutboundStore();
    const guard = criarEchoGuard(store);

    // 1ª instância (antes do restart): envia e registra MSG.
    const t1 = novoFake({ echoGuard: guard });
    await t1.connect();
    await t1.send(GRUPO_JID, post, MSG);

    // "restart": nova instância de transporte, MESMO store durável.
    const t2 = novoFake({ echoGuard: guard });
    await t2.connect();
    const onInbound = vi.fn();
    t2.onInbound(onInbound);

    // o eco fromMe chega DEPOIS do restart — ainda é barrado pela camada durável.
    const entregue = await t2.simularInbound(
      { group_jid: GRUPO_JID, message_id: MSG, text: "eco", key: {} },
      { fromMe: true },
    );
    expect(entregue).toBe(false);
    expect(onInbound).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("ações no-op registráveis (react/revoke/logout/destroy)", () => {
  it("grava as chamadas para asserção", async () => {
    const t = novoFake();
    await t.connect();
    await t.react(GRUPO_JID, MSG, "✅");
    await t.revoke(GRUPO_JID, MSG);
    await t.logout();
    await t.destroy();
    expect(t.chamadas).toEqual([
      { acao: "react", jid: GRUPO_JID, messageId: MSG, emoji: "✅" },
      { acao: "revoke", jid: GRUPO_JID, messageId: MSG },
      { acao: "logout" },
      { acao: "destroy" },
    ]);
  });
});
