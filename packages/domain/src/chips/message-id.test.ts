// messageId determinístico — caminho feliz + estabilidade (sem DB). DESIGN §3.

import { describe, expect, it } from "vitest";

import type { IdPedido } from "@divulga/queue";

import { derivarMessageId } from "./message-id.js";

describe("derivarMessageId", () => {
  it("é determinístico: o mesmo id_pedido dá sempre o mesmo messageId", () => {
    const id = "pedido-abc-123" as IdPedido;
    expect(derivarMessageId(id)).toBe(derivarMessageId(id));
  });

  it("ids diferentes dão messageIds diferentes", () => {
    const a = derivarMessageId("pedido-a" as IdPedido);
    const b = derivarMessageId("pedido-b" as IdPedido);
    expect(a).not.toBe(b);
  });

  it("formato: 32 chars HEX uppercase", () => {
    const m = derivarMessageId("qualquer-id" as IdPedido);
    expect(m).toMatch(/^[0-9A-F]{32}$/);
  });
});
