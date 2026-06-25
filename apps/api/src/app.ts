// @divulga/api — APP ROUTER raiz.
//
// Combina TODOS os routers (exemplares + stubs) num único appRouter e exporta o
// type `AppRouter` (consumido pelo front via @trpc/client — inferência ponta-a-
// ponta, sem codegen). Os caminhos casam com as áreas de 03-api-contratos.

import { router } from "./trpc.js";

import { campaignsRouter } from "./routers/campanhas.js";
import { chipsRouter } from "./routers/chips.js";
import { blastRouter } from "./routers/disparo.js";
import { groupsRouter } from "./routers/grupos.js";
import { libraryRouter } from "./routers/biblioteca.js";
import { metricsRouter } from "./routers/metricas.js";
import { notificationsRouter } from "./routers/notificacoes.js";
import { invitesRouter } from "./routers/convites.js";
import { configRouter } from "./routers/config.js";
import { homeRouter } from "./routers/inicio.js";

export const appRouter = router({
  // EXEMPLARES (completos).
  start: homeRouter,
  campaigns: campaignsRouter,
  chips: chipsRouter,
  // STUBS (preencher na próxima fase — ver cabeçalho de cada arquivo).
  blast: blastRouter,
  groups: groupsRouter,
  library: libraryRouter,
  metrics: metricsRouter,
  notifications: notificationsRouter,
  invites: invitesRouter,
  config: configRouter,
});

/** Tipo do router raiz — importado pelo cliente p/ inferência ponta-a-ponta. */
export type AppRouter = typeof appRouter;
