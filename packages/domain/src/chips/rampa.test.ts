// Rampa de aquecimento — curva pura do limite + dias decorridos (sem DB).

import { describe, expect, it } from "vitest";

import { curvaAquecimento, diasDecorridos, DIAS_RAMPA } from "./rampa.js";
import { diaNoFuso } from "./saldo.js";

describe("curvaAquecimento", () => {
  it("dia 0 parte de uma fração do alvo (nunca 0)", () => {
    // alvo 200, dia 0 → ceil(200/7) = 29.
    expect(curvaAquecimento(0, 200)).toBe(29);
    expect(curvaAquecimento(0, 200)).toBeGreaterThanOrEqual(1);
  });

  it("é monotônica não-decrescente ao longo da rampa", () => {
    const serie = Array.from({ length: DIAS_RAMPA + 1 }, (_, d) => curvaAquecimento(d, 200));
    for (let i = 1; i < serie.length; i++) {
      expect(serie[i]!).toBeGreaterThanOrEqual(serie[i - 1]!);
    }
  });

  it("atinge o alvo cheio no dia DIAS_RAMPA e além", () => {
    expect(curvaAquecimento(DIAS_RAMPA, 200)).toBe(200);
    expect(curvaAquecimento(DIAS_RAMPA + 5, 200)).toBe(200);
  });

  it("nunca ultrapassa o alvo", () => {
    for (let d = 0; d <= DIAS_RAMPA + 2; d++) {
      expect(curvaAquecimento(d, 200)).toBeLessThanOrEqual(200);
    }
  });

  it("alvo <= 0 → limite 0 (sem envios)", () => {
    expect(curvaAquecimento(0, 0)).toBe(0);
    expect(curvaAquecimento(3, -10)).toBe(0);
  });

  it("dias negativos (relógio recuado) tratados como dia 0", () => {
    expect(curvaAquecimento(-2, 200)).toBe(curvaAquecimento(0, 200));
  });

  it("com alvo>0 o limite é sempre ≥1", () => {
    // alvo 1: ceil(1*1/7)=1 já no dia 0.
    expect(curvaAquecimento(0, 1)).toBe(1);
  });
});

describe("diasDecorridos", () => {
  const TZ = "America/Sao_Paulo";

  it("mesmo dia-calendário → 0", () => {
    const inicio = new Date("2026-06-21T03:00:00.000Z"); // 00h BRT
    const agora = new Date("2026-06-21T23:00:00.000Z"); // 20h BRT, mesmo dia
    expect(diasDecorridos(inicio, agora, TZ)).toBe(0);
  });

  it("conta por dia-CALENDÁRIO no fuso (1 virada = 1 dia)", () => {
    const ini = new Date("2026-06-21T12:00:00.000Z"); // 09h BRT dia 21
    const dep = new Date("2026-06-22T12:00:00.000Z"); // 09h BRT dia 22
    expect(diasDecorridos(ini, dep, TZ)).toBe(1);
  });

  it("7 dias-calendário → DIAS_RAMPA (aquecido)", () => {
    const ini = new Date("2026-06-01T12:00:00.000Z");
    const dep = new Date("2026-06-08T12:00:00.000Z");
    expect(diasDecorridos(ini, dep, TZ)).toBe(7);
  });

  it("relógio recuado → 0 (defensivo)", () => {
    const ini = new Date("2026-06-10T12:00:00.000Z");
    const dep = new Date("2026-06-05T12:00:00.000Z");
    expect(diasDecorridos(ini, dep, TZ)).toBe(0);
  });
});

describe("diaNoFuso — detecção de virada de dia (base do reset diário)", () => {
  const TZ = "America/Sao_Paulo";

  it("mesma data-civil → mesmo dia (no-op do reset)", () => {
    const a = diaNoFuso(new Date("2026-06-21T03:00:00.000Z"), TZ); // 00h BRT
    const b = diaNoFuso(new Date("2026-06-21T23:59:00.000Z"), TZ); // 20:59 BRT
    expect(a.toISOString()).toBe(b.toISOString());
  });

  it("cruzar a meia-noite no FUSO vira o dia (gatilho do reset)", () => {
    // 02:30Z = 23:30 BRT do dia 21; 03:30Z = 00:30 BRT do dia 22.
    const antes = diaNoFuso(new Date("2026-06-22T02:30:00.000Z"), TZ);
    const depois = diaNoFuso(new Date("2026-06-22T03:30:00.000Z"), TZ);
    expect(antes.toISOString()).not.toBe(depois.toISOString());
    expect(depois.toISOString().slice(0, 10)).toBe("2026-06-22");
  });
});
