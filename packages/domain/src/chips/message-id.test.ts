// messageId determinístico — caminho feliz + estabilidade (sem DB). DESIGN §3.

import { describe, expect, it } from "vitest";

import type { JobId } from "@divulga/queue";

import { deriveMessageId } from "./message-id.js";

describe("derivarMessageId", () => {
  it("é determinístico: o mesmo id_pedido dá sempre o mesmo messageId", () => {
    const id = "pedido-abc-123" as JobId;
    expect(deriveMessageId(id)).toBe(deriveMessageId(id));
  });

  it("ids diferentes dão messageIds diferentes", () => {
    const a = deriveMessageId("pedido-a" as JobId);
    const b = deriveMessageId("pedido-b" as JobId);
    expect(a).not.toBe(b);
  });

  it("formato: 32 chars HEX uppercase", () => {
    const m = deriveMessageId("qualquer-id" as JobId);
    expect(m).toMatch(/^[0-9A-F]{32}$/);
  });
});
