# Notas de hardening (deferido p/ Fase 8 — auditoria/hardening)

Itens encontrados durante a verificação que NÃO bloqueiam o build agora
(single-workspace, dev) mas precisam ser fechados antes de produção/multi-tenant.

## RLS / multi-tenant
- **App deve conectar como role NOSUPERUSER + NOBYPASSRLS.** Hoje o app conecta
  como `divulga` (superuser, bypassa RLS) — então as policies NÃO isolam de fato
  em runtime. A *lógica* do RLS está correta e provada (com role restrita:
  sem contexto→0, conta certa→1, conta errada→0). Fix: criar role `divulga_app`
  (NOSUPERUSER NOBYPASSRLS, GRANT nas tabelas + ALTER DEFAULT PRIVILEGES), e o
  runtime usar uma `DATABASE_URL` com esse role; migrations/seed seguem com o owner.
  Barato de adicionar depois (o schema com conta_id + policies + FORCE já está pronto).
- **Tabelas-filho sem `conta_id` ficam fora do RLS** (defesa em profundidade):
  `campanha_grupo`, `disparo_grupo`, `convite_link_grupo`, `atribuicao_grupo`,
  `variavel_valor`, `chip_auth`, `grupo_invite_cache`. Hoje são acessadas via o pai
  (que tem RLS). Endurecer com policy baseada no pai (EXISTS) ou denormalizar conta_id.

## Schema / infra
- **Config do Prisma deprecada**: `package.json#prisma` → migrar p/ `prisma.config.ts`
  antes do Prisma 7 (warning hoje).
- **IDs são `text` (uuid v7 via `@default(uuid(7))`)**, não coluna `uuid` nativa.
  Funciona; considerar `@db.Uuid` p/ índice/armazenamento mais eficientes (opcional).

## Notificações
- A tabela `notificacao` é mínima (`tipo, severidade, titulo, corpo, payload, dedup_key, lida, criado_em`
  + `@@unique(conta_id, dedup_key)`). O módulo guarda os campos lógicos `entidade_ref`,
  `contador`, `resolvido_em`, `atualizado_em` no `payload` JSONB (via `jsonb_set`). Funciona,
  mas o front filtra/ordena por eles via JSONB. Endurecer: promover a colunas de 1ª classe
  (migration) p/ index/sort nativos quando o volume crescer.

## Decisões do dono (já no PLANO.md, valem p/ Fase 9/produção)
- Proxy residencial BR por sessão (gatilho de ban nº1).
- LGPD do `recibo_leitura` (LID): finalidade/retenção/anonimização.

## Chips / despacho (defesa em profundidade)
- `despacharNaTx` debita o saldo (UPDATE +1) ANTES do `INSERT despacho ON CONFLICT DO NOTHING`.
  No fluxo real é chamado 1×/reserva (pedido vira `em_lease` sob FOR UPDATE antes do callback),
  então o débito não dobra — provado pelos testes adversariais (ciclo estorno→re-reserva = líquido 1).
  Endurecer: condicionar o débito a o despacho ter sido REALMENTE inserido (CTE
  `WITH ins AS (INSERT ... RETURNING) UPDATE saldo ... WHERE EXISTS (SELECT FROM ins)`),
  pra ser idempotente mesmo se o seam fosse reentrado. Há um teste `BUG-PROBE` documentando isso.
