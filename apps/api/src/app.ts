// @divulga/api — APP ROUTER raiz.
//
// Combina TODOS os routers (exemplares + stubs) num único appRouter e exporta o
// type `AppRouter` (consumido pelo front via @trpc/client — inferência ponta-a-
// ponta, sem codegen). Os caminhos casam com as áreas de 03-api-contratos.

import { router } from "./trpc.js";

import { campaignsRouter } from "./routers/campaigns.js";
import { chipsRouter } from "./routers/chips.js";
import { blastRouter } from "./routers/blast.js";
import { groupsRouter } from "./routers/groups.js";
import { libraryRouter } from "./routers/library.js";
import { metricsRouter } from "./routers/metrics.js";
import { notificationsRouter } from "./routers/notifications.js";
import { invitesRouter } from "./routers/invites.js";
import { configRouter } from "./routers/config.js";
import { homeRouter } from "./routers/home.js";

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
