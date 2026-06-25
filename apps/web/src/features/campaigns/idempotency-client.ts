// EPHEMERAL tRPC client with the Idempotency-Key fixed in the header.
//
// The campaign CONTROL actions (force / revert) are externalEffectProcedure: the
// server REQUIRES the `Idempotency-Key` header. The global trpcClient
// (src/lib/trpc.ts) does not inject that header — so, like the quick blast, we
// create a per-action client with the key fixed. The real idempotency (effect
// dedup) is guaranteed in the server domain: re-firing the SAME key is safe (no-op).
import type { AppRouter } from '@divulga/api'
import { createTRPCClient, httpBatchLink } from '@trpc/client'

export function createClientWithKey(idempotencyKey: string) {
  return createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: '/trpc',
        headers: () => ({ 'Idempotency-Key': idempotencyKey }),
      }),
    ],
  })
}
