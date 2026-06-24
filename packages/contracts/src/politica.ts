// rate_key e POLÍTICA DE DISPARO — o que a fila usa para ordenar e liberar.
//
// Fonte: arquitetura.md §Contratos-chave, fila-de-envios.md §"Gating de
// horário e cadência", 01-data-model.md §3/§7.

import { z } from "zod";

// ───────────────────────────────────────────────────────────────────────────
// rate_key — chave de ritmo que a fila usa para espaçar liberações, GLOBAL por
// chave (entre raias e consumidores concorrentes). QUEM A DEFINE É O PRODUCER:
//   - campanha:       rate_key = o grupo (espaça disparos por grupo pelo intervalo)
//   - disparo rápido: chave própria DISJUNTA, intervalo 0 (nasce disponível)
// É string opaca pra fila; só serve de chave de serialização de liberações.
// ───────────────────────────────────────────────────────────────────────────
export const rateKeySchema = z.string().min(1).brand<"RateKey">();
export type RateKey = z.infer<typeof rateKeySchema>;

// ───────────────────────────────────────────────────────────────────────────
// Janela ativa — horas/dia em que o pedido pode ser liberado (HH:MM, fuso da
// conta). Fora da janela, a fila SEGURA (nunca descarta).
// ───────────────────────────────────────────────────────────────────────────
const horaMinuto = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "esperado HH:MM (24h)");

export const janelaSchema = z.object({
  inicio: horaMinuto,
  fim: horaMinuto,
});
export type Janela = z.infer<typeof janelaSchema>;

// ───────────────────────────────────────────────────────────────────────────
// Política de disparo (janela + dias + intervalo) — OPCIONAL no pedido.
// Ausente = passagem-livre: janela sempre aberta, sem espera de intervalo na
// fila; a cadência fina vira o PISO DE SEGURANÇA do chip (nunca zero). Cooldown
// só na campanha. (arquitetura.md §Contratos-chave "política de disparo?")
//   dias_semana: 0=domingo .. 6=sábado
//   intervalo_seg: espaçamento entre liberações da mesma rate_key (campanha)
// ───────────────────────────────────────────────────────────────────────────
export const politicaDisparoSchema = z.object({
  janela: janelaSchema,
  dias_semana: z.array(z.number().int().min(0).max(6)),
  intervalo_seg: z.number().int().nonnegative(),
});
export type PoliticaDisparo = z.infer<typeof politicaDisparoSchema>;
