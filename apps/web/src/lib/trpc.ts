// End-to-end TYPED tRPC client.
//
// Imports ONLY the `AppRouter` type from @divulga/api (type-only import — no
// backend code enters the bundle). Integrates with TanStack Query v5 via the
// official @trpc/tanstack-react-query package: `createTRPCContext` exposes
// `<TRPCProvider>` (mounted in main.tsx) and the `useTRPC` hook, which returns
// queryOptions proxies to use with useQuery / useSuspenseQuery / useMutation.
//
// The backend (apps/api/src/trpc.ts) does NOT use a transformer → no superjson here.
// httpBatchLink points to the RELATIVE path `/trpc`; the Vite proxy
// (vite.config.ts) redirects it to http://localhost:3000/trpc, avoiding CORS.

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
