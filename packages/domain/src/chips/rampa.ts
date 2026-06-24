// RAMPA DE AQUECIMENTO — curva pura do limite efetivo durante o warmup.
//
// Um chip recém-pareado não dispara o limite cheio de cara (anti-ban): sobe em
// degraus ao longo de ~7 dias até o `limiteAlvo` (= chip.limiteDiario). A LÓGICA
// de agendar/persistir vive no scheduler do worker (iniciarRampaAquecimento);
// aqui só a MATEMÁTICA da curva — pura e testável, sem I/O.

/** Dias do warmup até atingir o limite alvo. */
export const DIAS_RAMPA = 7;

/**
 * Limite efetivo no dia `diasDecorridos` da rampa (0 = primeiro dia).
 *
 * Curva linear em degraus diários: o dia 0 já parte de uma fração do alvo
 * (1/DIAS_RAMPA, nunca 0 — um chip aquecendo ainda envia algo) e cresce até o
 * alvo no dia DIAS_RAMPA. A partir daí (e p/ entradas negativas, defensivo)
 * devolve o alvo cheio.
 *
 *   dia 0 → ceil(alvo*1/7), dia 1 → ceil(alvo*2/7), … , dia ≥7 → alvo.
 *
 * Sempre ≥1 (com alvo>0) e nunca acima do alvo.
 */
export function curvaAquecimento(diasDecorridos: number, limiteAlvo: number): number {
  if (limiteAlvo <= 0) return 0;
  if (diasDecorridos >= DIAS_RAMPA) return limiteAlvo;
  const dia = Math.max(0, Math.floor(diasDecorridos));
  const fracao = (dia + 1) / DIAS_RAMPA; // dia 0 → 1/7, … , dia 6 → 7/7.
  const limite = Math.ceil(limiteAlvo * fracao);
  return Math.min(limiteAlvo, Math.max(1, limite));
}

/**
 * Dias INTEIROS decorridos entre `inicio` e `agora` no fuso da conta. Usa as
 * datas-civis (não o delta de ms) p/ que a virada conte por dia-calendário no
 * fuso — alinhado ao `saldo_diario.dia`. Negativo (relógio recuado) → 0.
 */
export function diasDecorridos(inicio: Date, agora: Date, tz: string): number {
  const ymd = (d: Date): string =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(d);
  const a = Date.parse(`${ymd(inicio)}T00:00:00.000Z`);
  const b = Date.parse(`${ymd(agora)}T00:00:00.000Z`);
  const dias = Math.floor((b - a) / 86_400_000);
  return Math.max(0, dias);
}
