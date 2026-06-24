// @divulga/api — APP ROUTER raiz.
//
// Combina TODOS os routers (exemplares + stubs) num único appRouter e exporta o
// type `AppRouter` (consumido pelo front via @trpc/client — inferência ponta-a-
// ponta, sem codegen). Os caminhos casam com as áreas de 03-api-contratos.

import { router } from "./trpc.js";

import { campanhasRouter } from "./routers/campanhas.js";
import { chipsRouter } from "./routers/chips.js";
import { disparoRouter } from "./routers/disparo.js";
import { gruposRouter } from "./routers/grupos.js";
import { bibliotecaRouter } from "./routers/biblioteca.js";
import { metricasRouter } from "./routers/metricas.js";
import { notificacoesRouter } from "./routers/notificacoes.js";
import { convitesRouter } from "./routers/convites.js";
import { configRouter } from "./routers/config.js";
import { inicioRouter } from "./routers/inicio.js";

export const appRouter = router({
  // EXEMPLARES (completos).
  inicio: inicioRouter,
  campanhas: campanhasRouter,
  chips: chipsRouter,
  // STUBS (preencher na próxima fase — ver cabeçalho de cada arquivo).
  disparo: disparoRouter,
  grupos: gruposRouter,
  biblioteca: bibliotecaRouter,
  metricas: metricasRouter,
  notificacoes: notificacoesRouter,
  convites: convitesRouter,
  config: configRouter,
});

/** Tipo do router raiz — importado pelo cliente p/ inferência ponta-a-ponta. */
export type AppRouter = typeof appRouter;
