// @divulga/api — root APP ROUTER.
//
// Combines ALL routers (exemplars + stubs) into a single appRouter and exports
// the `AppRouter` type (consumed by the front via @trpc/client — end-to-end
// inference, no codegen). The paths match the areas of 03-api-contratos.

import { router } from "./trpc.js";

import { campaignsRouter } from "./routers/campaigns.js";
import { chipsRouter } from "./routers/chips.js";
import { blastRouter } from "./routers/blast.js";
import { groupsRouter } from "./routers/groups.js";
import { libraryRouter } from "./routers/library.js";
import { metricsRouter } from "./routers/metrics.js";
import { notificationsRouter } from "./routers/notifications.js";
import { invitesRouter } from "./routers/invites.js";
import { couponsRouter } from "./routers/coupons.js";
import { variablesRouter } from "./routers/variables.js";
import { configRouter } from "./routers/config.js";
import { homeRouter } from "./routers/home.js";
import { productsRouter } from "./routers/products.js";

export const appRouter = router({
  // EXEMPLARS (complete).
  start: homeRouter,
  campaigns: campaignsRouter,
  chips: chipsRouter,
  // STUBS (to fill in the next phase — see each file's header).
  blast: blastRouter,
  groups: groupsRouter,
  library: libraryRouter,
  metrics: metricsRouter,
  notifications: notificationsRouter,
  invites: invitesRouter,
  coupons: couponsRouter,
  variables: variablesRouter,
  config: configRouter,
  products: productsRouter,
});

/** The root router's type — imported by the client for end-to-end inference. */
export type AppRouter = typeof appRouter;
