// A17 — leituras de grupo do roteador-de-convite. O núcleo é PURO
// (derivarSouAdmin / classificarErroConvite): testável sem socket Baileys.

import { describe, expect, it } from "vitest";

import {
  derivarSouAdmin,
  classificarErroConvite,
  type ParticipanteAdmin,
} from "./baileys.js";

// mesmoUsuario fake: compara o "user" antes do @ (ignora sufixo de device).
const mesmoUsuario = (a: string, b: string): boolean =>
  a.split(/[:@]/)[0] === b.split(/[:@]/)[0];

const participantes: ParticipanteAdmin[] = [
  { id: "5511999@s.whatsapp.net", admin: "superadmin" },
  { id: "5511888@s.whatsapp.net", admin: "admin" },
  { id: "5511777@s.whatsapp.net", admin: null },
];

describe("derivarSouAdmin", () => {
  it("superadmin → true", () => {
    expect(derivarSouAdmin(participantes, "5511999:3@s.whatsapp.net", mesmoUsuario)).toBe(
      true,
    );
  });
  it("admin → true", () => {
    expect(derivarSouAdmin(participantes, "5511888@s.whatsapp.net", mesmoUsuario)).toBe(
      true,
    );
  });
  it("membro comum (admin null) → false", () => {
    expect(derivarSouAdmin(participantes, "5511777@s.whatsapp.net", mesmoUsuario)).toBe(
      false,
    );
  });
  it("número não está no grupo → false", () => {
    expect(derivarSouAdmin(participantes, "5511000@s.whatsapp.net", mesmoUsuario)).toBe(
      false,
    );
  });
  it("meuId ausente → false (sem como casar)", () => {
    expect(derivarSouAdmin(participantes, undefined, mesmoUsuario)).toBe(false);
  });
});

describe("classificarErroConvite", () => {
  it("not-authorized → NotAdmin (chip não serve)", () => {
    expect(classificarErroConvite("not-authorized")).toBe("NotAdmin");
  });
  it("forbidden/403 → NotAdmin", () => {
    expect(classificarErroConvite("Request failed: 403 forbidden")).toBe("NotAdmin");
  });
  it("erro genérico → ReadFailed", () => {
    expect(classificarErroConvite("connection closed")).toBe("ReadFailed");
  });
});
