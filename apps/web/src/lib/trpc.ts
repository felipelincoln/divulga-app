// Cliente tRPC TIPADO ponta-a-ponta.
//
// Importa SÓ o type `AppRouter` de @divulga/api (import type-only — nenhum código
// do backend entra no bundle). Integra com TanStack Query v5 via o pacote oficial
// @trpc/tanstack-react-query: `createTRPCContext` expõe `<TRPCProvider>` (montado
// em main.tsx) e o hook `useTRPC`, que devolve proxies de queryOptions p/ usar
// com useQuery / useSuspenseQuery / useMutation.
//
// O backend (apps/api/src/trpc.ts) NÃO usa transformer → sem superjson aqui.
// httpBatchLink aponta p/ o caminho RELATIVO `/trpc`; o proxy do Vite
// (vite.config.ts) redireciona p/ http://localhost:3000/trpc, evitando CORS.

import type { AppRouter } from '@divulga/api'
import { createTRPCContext } from '@trpc/tanstack-react-query'
import { createTRPCClient, httpBatchLink } from '@trpc/client'

export const { TRPCProvider, useTRPC, useTRPCClient } =
  createTRPCContext<AppRouter>()

export const trpcClient = createTRPCClient<AppRouter>({
  links: [
    httpBatchLink({
      url: '/trpc',
    }),
  ],
})
