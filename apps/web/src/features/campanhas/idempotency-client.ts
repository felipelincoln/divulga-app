// Cliente tRPC EFÊMERO com Idempotency-Key fixado no header.
//
// As ações de CONTROLE da campanha (forcar / reverter) são efeitoExternoProcedure:
// o servidor EXIGE o header `Idempotency-Key`. O trpcClient global (src/lib/trpc.ts)
// não injeta esse header — então, igual ao disparo rápido, criamos um cliente por
// ação com a chave fixada. A idempotência real (dedup do efeito) é garantida no
// domínio do servidor: re-disparar a MESMA chave é seguro (no-op).
import type { AppRouter } from '@divulga/api'
import { createTRPCClient, httpBatchLink } from '@trpc/client'

export function criarClienteComChave(idempotencyKey: string) {
  return createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: '/trpc',
        headers: () => ({ 'Idempotency-Key': idempotencyKey }),
      }),
    ],
  })
}
