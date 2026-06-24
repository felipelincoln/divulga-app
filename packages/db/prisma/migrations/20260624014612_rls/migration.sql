-- Row-Level Security: isolamento multi-tenant por conta_id.
-- O app conecta como owner do banco, então precisamos de FORCE ROW LEVEL SECURITY
-- (sem FORCE, o owner ignora a policy). A conta_id da sessao e definida por
-- `SET LOCAL app.conta_id = '<uuid>'` dentro de uma transacao (helper withConta).
-- Os ids sao String (text) com uuid v7 gerado na app; comparacao e text = text.
-- current_setting(..., true) retorna NULL se nao setada => nenhuma linha (fail-closed).

-- Tabelas de dominio: toda tabela que tem a coluna conta_id.
DO $$
DECLARE
  t text;
BEGIN
  FOR t IN
    SELECT c.table_name
    FROM information_schema.columns c
    WHERE c.table_schema = 'public'
      AND c.column_name = 'conta_id'
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY;', t);
    EXECUTE format(
      'CREATE POLICY conta_isolation ON public.%I '
      || 'USING (conta_id = current_setting(''app.conta_id'', true)) '
      || 'WITH CHECK (conta_id = current_setting(''app.conta_id'', true));',
      t
    );
  END LOOP;
END $$;

-- Tabela raiz `conta`: nao tem conta_id; isola pela propria PK id.
ALTER TABLE public.conta ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conta FORCE ROW LEVEL SECURITY;
CREATE POLICY conta_isolation ON public.conta
  USING (id = current_setting('app.conta_id', true))
  WITH CHECK (id = current_setting('app.conta_id', true));
