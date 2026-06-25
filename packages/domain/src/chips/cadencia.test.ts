// Cadência — piso + jitter, sem busy-wait (sem DB). DESIGN §6.

import { describe, expect, it } from "vitest";

import type { ChipId } from "@divulga/queue";

import { Cadence, floorMs } from "./cadencia.js";

const CHIP = "chip-1" as ChipId;

describe("pisoMs", () => {
  it("dilui o limite efetivo na janela: 24h / 200 ≈ 432s", () => {
    expect(floorMs({ activeWindowHours: 24, effectiveDayLimit: 200 })).toBe(432_000);
  });

  it("janela menor → piso maior (mesmo limite)", () => {
    const day = floorMs({ activeWindowHours: 24, effectiveDayLimit: 100 });
    const meio = floorMs({ activeWindowHours: 12, effectiveDayLimit: 100 });
    expect(meio).toBeLessThan(day);
  });

  it("limite 0 → piso = janela inteira (não envia)", () => {
    expect(floorMs({ activeWindowHours: 24, effectiveDayLimit: 0 })).toBe(24 * 3600 * 1000);
  });
});

describe("Cadencia", () => {
  it("usa o limite efetivo (não o saldo restante) p/ o piso", () => {
    const c = new Cadence(() => 0);
    c.configure(CHIP, { activeWindowHours: 24, effectiveDayLimit: 200, jitterMinMs: 0, jitterMaxMs: 0 });
    expect(c.floorMs(CHIP)).toBe(432_000);
  });

  it("registrarEnvio agenda próximo = now + INTERVALO (jitter), sem o piso janela/limite", () => {
    const c = new Cadence(() => 0); // rng=0 → intervalo = jitterMin
    c.configure(CHIP, { activeWindowHours: 24, effectiveDayLimit: 200, jitterMinMs: 5000, jitterMaxMs: 15000 });
    const t0 = new Date("2026-06-23T12:00:00.000Z");
    c.registerSend(CHIP, t0);
    // espera = intervalo (jitterMin), NÃO mais 24h/200. O volume do dia é do saldo.
    expect(c.waitMs(CHIP, t0)).toBe(5000);
    // após o intervalo, liberado.
    const t1 = new Date(t0.getTime() + 6000);
    expect(c.waitMs(CHIP, t1)).toBeLessThanOrEqual(0);
  });

  it("intervalo = jitter randomizado (rng=1 → jitterMax)", () => {
    const c = new Cadence(() => 1);
    c.configure(CHIP, { activeWindowHours: 24, effectiveDayLimit: 200, jitterMinMs: 5000, jitterMaxMs: 15000 });
    const t0 = new Date(0);
    c.registerSend(CHIP, t0);
    expect(c.nextSendAllowedAt(CHIP)).toBe(15000);
  });

  it("sem envio registrado → liberado (espera <= 0)", () => {
    const c = new Cadence(() => 0);
    expect(c.waitMs(CHIP, new Date())).toBeLessThanOrEqual(0);
  });
});
