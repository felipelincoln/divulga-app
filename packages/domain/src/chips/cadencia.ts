// CADÊNCIA — piso de espaçamento por chip + jitter, sem busy-wait. DESIGN §6.
//
// O piso de cadência é o anti-ban CENTRAL: dilui o volume do dia ao longo da
// janela ativa da conta. O loop do ChipRunner ESPERA (await sleep) até o próximo
// envio permitido — nunca busy-wait, nunca puxa antes da hora.
//
//   piso_ms = ceil( janela_ativa_horas * 3600 / limite_efetivo_do_dia ) * 1000
//
// - limite_efetivo_do_dia = saldo_diario.limite_efetivo (NÃO o saldo restante —
//   saldo parcial não comprime o espaçamento). Durante warmup é o limite da rampa.
// - jitter (chip.jitterMinMs/MaxMs) é somado EM VOLTA do piso (anti-fingerprint),
//   não substitui o piso.
//
// Estado em memória do runner (proximo_envio_permitido_em). Crash-safety: após
// restart o chip recomeça respeitando o piso a partir do próximo envio (no pior
// caso envia um pouco mais cedo — aceitável, o piso ainda dilui o volume).

import type { ChipId } from "@divulga/queue";

export interface CadenciaConfig {
  /** Horas da janela ativa dos chips no dia (base do piso). 24 = dia inteiro. */
  janelaAtivaHoras: number;
  /** Limite efetivo do dia (saldo_diario.limite_efetivo). */
  limiteEfetivoDia: number;
  /** Jitter mínimo somado em volta do piso (ms). */
  jitterMinMs: number;
  /** Jitter máximo somado em volta do piso (ms). */
  jitterMaxMs: number;
}

/** Gerador de aleatório injetável (testes determinísticos). */
export type Rng = () => number;

function randInt(min: number, max: number, rng: Rng): number {
  if (max <= min) return min;
  // clamp: rng() é [0,1); o Math.min protege o caso-limite rng()===1.
  return Math.min(max, min + Math.floor(rng() * (max - min + 1)));
}

/**
 * Piso de cadência (ms) p/ um limite efetivo numa janela. Limite 0 → piso = a
 * janela inteira (sem envios; o gate de saldo trata o chip lotado antes disso).
 */
export function pisoMs(cfg: { janelaAtivaHoras: number; limiteEfetivoDia: number }): number {
  const janelaSeg = cfg.janelaAtivaHoras * 3600;
  if (cfg.limiteEfetivoDia <= 0) return Math.ceil(janelaSeg) * 1000;
  return Math.ceil(janelaSeg / cfg.limiteEfetivoDia) * 1000;
}

/**
 * Estado de cadência por chip (in-memory do runner). `proximo[chip]` é o epoch-ms
 * a partir do qual o chip pode enviar de novo.
 */
export class Cadencia {
  private readonly proximo = new Map<string, number>();
  private readonly configs = new Map<string, CadenciaConfig>();
  private readonly rng: Rng;

  constructor(rng: Rng = Math.random) {
    this.rng = rng;
  }

  /** Recomputa quando o limite muda (passo da rampa, reset diário). */
  configurar(chipId: ChipId, cfg: CadenciaConfig): void {
    this.configs.set(chipId, cfg);
  }

  pisoMs(chipId: ChipId): number {
    const cfg = this.configs.get(chipId);
    if (!cfg) return 0;
    return pisoMs(cfg);
  }

  /**
   * Após um envio: agenda o próximo = now + INTERVALO randomizado (jitter).
   *
   * O intervalo entre envios é o anti-ban por RATE (+ anti-fingerprint). NÃO
   * somamos mais o "piso janela/limite": espalhar o volume do dia pela janela
   * inteira (ex.: 200/dia em 24h ≈ 7min/msg) é lento demais para uso real
   * (broadcast de achadinho é em rajada). O VOLUME diário continua limitado pelo
   * GATE DE SALDO (limite_efetivo), não pelo espaçamento. A segurança do rate é
   * ajustada pelo intervalo `chip.jitterMin/MaxMs` (ex.: 10–30s em produção).
   */
  registrarEnvio(chipId: ChipId, now: Date): void {
    const cfg = this.configs.get(chipId);
    const intervalo = cfg ? randInt(cfg.jitterMinMs, cfg.jitterMaxMs, this.rng) : 0;
    this.proximo.set(chipId, now.getTime() + intervalo);
  }

  /** Epoch-ms do próximo envio permitido (0 = pode enviar já). */
  proximoEnvioPermitidoEm(chipId: ChipId): number {
    return this.proximo.get(chipId) ?? 0;
  }

  /** Quanto falta (ms) p/ o próximo envio; <=0 = já liberado. */
  esperaMs(chipId: ChipId, now: Date): number {
    return this.proximoEnvioPermitidoEm(chipId) - now.getTime();
  }
}
