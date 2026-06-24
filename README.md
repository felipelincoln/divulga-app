# divulga-app

Monorepo (pnpm + TypeScript ESM) do divulgador. Domínio (campanha + chips) sobre
substratos de infra (fila + transporte). Sem auth/onboarding/billing nesta fase:
`conta_id` é a constante `CONTA_PADRAO`.

Fonte de verdade de comportamento: os 12 docs em `~/Repos/divulga/*.md`.
Plano de build: [`PLANO.md`](./PLANO.md) e [`planejamento/`](./planejamento).

## Stack

- **Postgres + Prisma** (RLS por `conta_id`) — `packages/db`
- **Redis + BullMQ** — `packages/queue`
- **Fastify + tRPC + SSE** — `apps/api`
- **Baileys** atrás da interface `Transport` (+ `FakeTransport`) — `packages/transport`
- **Shopee** atrás de `ShopeeClient` (+ fake) — `packages/shopee`
- dev = `TRANSPORT=fake`, `SHOPEE=fake`

## Layout

```
packages/
  contracts   tipos + schemas zod compartilhados (API/domínio)
  db          Prisma client + schema + migrations + seed
  crypto      envelope encryption das credenciais (KMS local)
  queue       BullMQ (filas, conexão Redis)
  transport   interface Transport + FakeTransport (Baileys depois)
  shopee      ShopeeClient + fake
  domain      regras de negócio (campanha, chips, cadência)
apps/
  api         Fastify + tRPC + SSE
  workers     processadores BullMQ
  redirector  Fastify — short-links / tracking de cliques
```

> `apps/web` (UI) chega na **Fase 7** e ainda não existe.

## Como subir (dev)

```bash
pnpm install
docker compose up -d        # postgres + redis
cp .env.example .env        # ajuste se precisar
pnpm db:migrate             # aplica migrations
pnpm db:seed                # popula conta padrão / fixtures
pnpm dev                    # api + workers + redirector
```

## Scripts úteis

- `pnpm build` — build de todos os pacotes (`pnpm -r build`)
- `pnpm typecheck` — `tsc -b` (project references)
- `pnpm test` — `vitest run`
- `pnpm db:generate` — `prisma generate`
