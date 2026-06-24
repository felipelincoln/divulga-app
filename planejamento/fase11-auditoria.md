# Achados

[
 {
  "dimensao": "ANTI-BAN sob o RUNTIME real (wiring apps/workers/src/index.ts × packages/domain/chips × Fila compartilhada)",
  "achados": [
   {
    "titulo": "epochPorRaia NUNCA é populado: heartbeat de lease de raia é morto — raia expira com socket vivo (split-brain) sob o piso de cadência",
    "severidade": "critico",
    "arquivo": "apps/workers/src/index.ts",
    "descricao": "Em iniciarChip o Map `epochPorRaia` (linha 195) só é LIDO (raiasDetidas, linha 309-310) e DELETADO (aoPerderRaia, linha 312) — `.set(...)` nunca é chamado. A aquisição/renovação do lease_raia acontece DENTRO de fila.reservarProximo (acquireRaiaIfPossible→acquireRaia, que bumpa epoch no DB), mas o epoch retornado é DESCARTADO (acquireRaiaIfPossible devolve só boolean). Logo o worker nunca aprende o epoch das raias que detém.\n\nConsequências encadeadas:\n1) HeartbeatRaia.tick() itera sobre raiasDetidas()=[] → NUNCA chama renovarLeaseRaia. O heartbeat existe mas é inerte.\n2) O piso de cadência (anti-ban central) deixa o chip SEM puxar por minutos. Cenário concreto e default: janela 24h, limiteEfetivoDia=200 → pisoMs = ceil(86400/200)*1000 = 432s entre envios. LEASE_RAIA_TTL_MS=120s. Sem renovação, o lease_raia expira aos 120s — ~312s ANTES do próximo pull, com o SOCKET do chip ainda aberto e operável.\n3) O Reaper (iniciarReaper, tick a cada 5s) chama reapStaleLeases → vê o lease expirado e libera a raia; o atribuidor pode dar a raia a OUTRO chip. Quando o chip original volta a puxar (aos 432s), acquireRaia readquire (chip_id=owner OU expirado) e os DOIS chips passam a poder servir a mesma raia em janelas diferentes → exatamente o split-brain que o heartbeat deveria prevenir. Dois números postando no mesmo grupo = sinal de ban.\n\nA fila (lease_raia + FOR UPDATE SKIP LOCKED) ainda impede double-send do MESMO pedido no mesmo instante (coberto nos testes adversariais), mas NÃO impede que dois números alternem na raia por causa do heartbeat morto — e é justo essa alternância/duplicação por grupo que o design quer evitar.",
    "e_bug_real": true,
    "fix_sugerido": "Fazer reservarProximo (ou acquireRaiaIfPossible) DEVOLVER o epoch das raias detidas e o worker popular epochPorRaia.set(grupo, epoch) a cada reserva, e no aoReservar/retorno atualizar o epoch. Como acquireRaia bumpa epoch a cada self-renew, o heartbeat precisa do epoch MAIS RECENTE: opção mais simples — mudar renovarLeaseRaia para renovar por owner+grupo sem exigir epoch exato (renovar SE chip_id=owner E expira_em>now, ignorando epoch), e o worker setar epochPorRaia a partir do retorno de reservarProximo (estender ReservaReq/Reserva p/ carregar raias+epochs detidas). Alternativa: o ChipRunner ser dono do conjunto de leases (já que ele é quem chama reservarProximo) e expor raiasDetidas() ao HeartbeatRaia, em vez de o worker manter um Map paralelo que ninguém alimenta. Adicionar teste de integração: chip com piso > TTL não pode perder a raia entre dois pulls."
   },
   {
    "titulo": "Chip 'descido' pelo supervisor (disable/archive/logout) continua despachando: h.parar() não aborta o ChipRunner nem faz destroy() do transporte",
    "severidade": "critico",
    "arquivo": "apps/workers/src/index.ts",
    "descricao": "RunnerHandle.parar() (linhas 342-345) só chama heartbeat.parar() + sessao.parar() (que apenas desliga os hooks do transporte). Ele NÃO aborta o loop runner.run(sinal) nem chama transport.destroy(). E runner.run recebe o `sinal` RAIZ da orquestração (iniciarChip recebe opts.sinal = supervisor opts.sinal = AbortSignal raiz), não um sinal por-chip.\n\nCenário: o supervisor (iniciarSupervisorChips) faz poll do DB; quando um chip sai de {ativo OR qr_pendente} (usuário desabilitou/arquivou, ou logout terminal mudou estado), o ramo DESCE (linhas 472-475) chama h.parar() e ativos.delete(id). Mas o ChipRunner.run() segue rodando seu while(!sinal.aborted) — o sinal raiz NÃO foi abortado — continuando a chamar fila.reservarProximo e transport.send() para um chip que deveria estar fora do pool. Como sessao.parar() só remove listeners (não fecha o socket), o socket fake/baileys segue aberto e sessaoAberta() (sessao.operavel) continua 'aberto', então o gate de sessão do runner deixa passar. Resultado: um número desabilitado/banido continua enviando até o shutdown global do processo.\n\nAlém disso, se o supervisor RE-subir o mesmo chip depois (volta a ativo) sem o anterior ter parado, ficam DOIS ChipRunners para o mesmo chip no mesmo processo (o ativos.delete removeu a referência, mas o runner velho continua vivo) — dois loops puxando como o mesmo owner.",
    "e_bug_real": true,
    "fix_sugerido": "Dar a cada chip um AbortController próprio derivado do raiz: em iniciarChip criar `const acChip = new AbortController()` encadeado ao opts.sinal (opts.sinal.addEventListener('abort', ()=>acChip.abort())), passar acChip.signal ao runner.run e ao sleep. Em RunnerHandle.parar(): acChip.abort() + await transport.destroy() (ou sessao.perdeuLease()) além de heartbeat.parar()/sessao.parar(). Assim descer o chip realmente cessa consumo e fecha o socket."
   },
   {
    "titulo": "sessao.perdeuLease() (destroy anti-split-brain documentado) nunca é wired no runtime; leaseGuard do transporte é efetivamente inútil",
    "severidade": "alto",
    "arquivo": "apps/workers/src/index.ts",
    "descricao": "O design (sessao.ts cabeçalho + perdeuLease) diz: 'Lease ↔ socket (single-owner): perdeu o lease → destroy() imediato (anti split-brain)'. Mas perdeuLease() não é chamado em lugar nenhum do runtime (só existe a definição e testes). O único hook de perda de raia, aoPerderRaia (linha 311-314), apenas remove da lista in-memory `raias`/`epochPorRaia` — não fecha o socket.\n\nAlém disso o leaseGuard wired (linha 198): `epochPorRaia.size > 0 || raias.length === 0`. Como epochPorRaia está SEMPRE vazio (ver achado 1), isso reduz a `raias.length === 0`. Ou seja: o socket só é considerado 'tem lease' quando o chip NÃO tem nenhuma raia atribuída; assim que o discovery preenche raias (raias.length>0), leaseGuard passa a retornar FALSE permanentemente. No FakeTransport o leaseGuard só é consultado em connect() (que ocorre antes do discovery, com raias=[], então abre) — por isso o e2e fake/fake passa. Mas a semântica está invertida/quebrada: em baileys (Fase 9) qualquer reconnect APÓS o chip ter raias seria recusado por leaseGuard=false, e o guard nunca derruba o socket por perda real de lease.",
    "e_bug_real": true,
    "fix_sugerido": "Corrigir leaseGuard para refletir posse REAL de lease (após popular epochPorRaia do achado 1): retornar `epochPorRaia.size > 0` quando o chip TEM raias atribuídas, e tratar raias.length===0 (sem atribuição) como caso separado de 'aguardando atribuição' e não como 'tem lease'. Wirar aoPerderRaia (e/ou um caminho de 'perdi TODAS as raias') a sessao.perdeuLease() para honrar o anti-split-brain documentado. Cobrir com teste: perder o lease de raia enquanto o socket está aberto deve disparar destroy()."
   }
  ]
 },
 {
  "dimensao": "DADOS / IDEMPOTENCIA / cripto — consistencia cross-package das chaves de identidade (id_pedido, messageId, ciclo), caminho das chaves Shopee, subid_mapa/wrapper de clique e respeito a tombstone",
  "achados": [
   {
    "titulo": "subid_mapa NUNCA e gravado no caminho de envio -> reconciliacao de comissao manda TUDO pro balde 'nao atribuido'",
    "severidade": "alto",
    "arquivo": "packages/domain/src/producers/pipeline.ts (linkDoGrupo, ~L123-162) + packages/domain/src/metricas/reconciliacao.ts (L164 lerSubidMapa)",
    "descricao": "O pipeline gera o link de afiliado com subId2 = subIdSeguro(grupoId) (pipeline.ts L145), mas NUNCA chama registrarSubidMapa(contaId, subId2, grupoId). registrarSubidMapa (packages/shopee/src/repos.ts L224) so e referenciada em testes — grep em apps/ e packages/ (fora de testes) nao acha nenhum call-site. A reconciliacao (reconciliacao.ts L164) resolve o grupo SO via lerSubidMapa(contaId, parsed.grupo); como o mapa esta sempre vazio, lerSubidMapa retorna null para todo conversionId e a comissao cai em nao_atribuidas (L165-168). Cenario concreto: campanha envia, usuario clica/compra, relatorio Shopee volta com utmContent contendo o subId2 do grupo; reconciliarComissao roda; toda receita de campanhas proprias e classificada como 'fora da plataforma', zerando a atribuicao por (campanha,grupo) que e o produto inteiro da metrica. E uma lacuna de integracao real entre producers/pipeline (escreve o subId no link) e shopee/subid_mapa + metricas/reconciliacao (esperam o mapa preenchido).",
    "e_bug_real": true,
    "fix_sugerido": "No pipeline, dentro (ou logo apos) do MISS de getOrCreateLinkAfiliado em linkDoGrupo, chamar registrarSubidMapa(e.contaId, subIdSeguro(grupoId), grupoId, deps.db) usando EXATAMENTE o mesmo subIdSeguro(grupoId) que vai no link — para que a chave gravada bata com o que o relatorio Shopee devolvera. Idealmente extrair subIdSeguro p/ um util compartilhado entre o produtor do link e o registro do mapa, evitando divergencia de derivacao."
   },
   {
    "titulo": "Chave de lookup do subid_mapa pode nao bater: subIdSeguro(grupoId) remove hifens, mas parseUtmContent faz split('-')",
    "severidade": "medio",
    "arquivo": "packages/domain/src/producers/pipeline.ts (subIdSeguro L42-44) + packages/domain/src/metricas/reconciliacao.ts (parseUtmContent L89-96)",
    "descricao": "Mesmo que o bug acima seja corrigido gravando registrarSubidMapa, a CHAVE precisa ser identica nos dois lados. O pipeline manda grupo = subIdSeguro(grupoId), que faz replace(/[^A-Za-z0-9]/g,'').slice(0,50) — ou seja, hifens/UUID-dashes sao REMOVIDOS. A reconciliacao recupera parsed.grupo = utmContent.split('-')[1] e usa isso como chave do lerSubidMapa. Se o subId for gravado com o grupoId cru (com hifens) em vez do subIdSeguro, ou se o utmContent real concatenar de forma diferente, a chave nao casa. Tudo isso ainda esta marcado VALIDAR-E2E (reconciliacao.ts L45/L87) — o formato/ordem real do utmContent nao foi confirmado contra o relatorio Shopee. Risco concreto: atribuicao silenciosamente quebrada por divergencia de normalizacao da chave entre o produtor do link e o leitor do relatorio.",
    "e_bug_real": true,
    "fix_sugerido": "Definir UMA funcao canonica de derivacao do subId2 a partir do grupoId (a mesma subIdSeguro) e usa-la nos TRES pontos: (a) gerar o link, (b) registrarSubidMapa (chave), (c) ao construir a chave de lookup, garantir que parsed.grupo passe pela MESMA normalizacao antes do lerSubidMapa. Adicionar um teste de ida-e-volta link->utmContent->lookup com um grupoId UUID real (com hifens) para travar o invariante."
   },
   {
    "titulo": "Wrapper de clique (/r/:batch/:grupo/:token) nunca e criado nem embutido no post -> cliques de produto nao atribuem (404)",
    "severidade": "medio",
    "arquivo": "packages/domain/src/producers/pipeline.ts (montarPost recebe `link` cru, L249-258) + packages/domain/src/redirect/wrapper-repo.ts (getOrCreateWrapper) + packages/domain/src/montagem/montar.ts (link_produto/link_cupom L113-114)",
    "descricao": "O pipeline monta o post com o link Shopee CRU (afiliado/generico) via link_produto/link_cupom em montar.ts. getOrCreateWrapper (redirect/wrapper-repo.ts) — que cria a linha redirect_wrapper e devolve a URL /r/:batch/:grupo/:token que DEVERIA ir na mensagem — nao e chamada em lugar nenhum fora de testes (grep em apps/ e packages/ nao-teste = vazio). Consequencia: nenhuma linha redirect_wrapper existe, entao registrarCliqueProduto (redirect/clique.ts L47-51) sempre resolve wrapper=null e retorna nao_encontrado (404), e nenhum clique_evento e gravado. O endpoint /r do redirector existe mas nao ha wrapper para apontar. Lacuna de integracao entre producers/montagem e redirect/metricas.",
    "e_bug_real": true,
    "fix_sugerido": "Antes de montar o post, chamar getOrCreateWrapper({contaId, batchId=campanhaId, grupoId, destino=link_real}) e passar a URL /r/... retornada como o `link` para montarPost (em vez do link Shopee cru). Assim o post posta o wrapper, o clique resolve o wrapper -> destino, e o clique_evento e gravado com (batch,grupo). Confirmar que isso roda DENTRO da TX do grupo ou e idempotente por (batch,grupo) (o repo ja faz ON CONFLICT)."
   },
   {
    "titulo": "forcar() deriva o ciclo de cooldown com default 12h, podendo divergir do ciclo do producer quando a campanha tem cooldown customizado",
    "severidade": "baixo",
    "arquivo": "packages/domain/src/controles/forcar.ts (L81 COOLDOWN_PADRAO_MS, L95-104)",
    "descricao": "O producer (pipeline.ts L213) calcula ciclo = cicloCooldown(agora, campanha.cooldownDuracaoMs), onde cooldownDuracaoMs vem do snapshot (override da campanha ?? conta ?? 12h, acionar.ts L40). Ja o forcar() usa e.cooldownDuracaoMs ?? COOLDOWN_PADRAO_MS(12h). Como ciclo entra TANTO no id_pedido QUANTO na PK da reserva_cooldown, se o chamador de forcar nao passar o cooldownDuracaoMs REAL da campanha (ex.: campanha com override de 6h), o ciclo calculado em forcar difere do ciclo do producer: (a) a checagem 'original em voo' (forcar.ts L132-143, busca reserva com forcadoSeq='') olha o BUCKET ERRADO e nao encontra o original -> nao bloqueia envios quase-simultaneos; (b) a reserva-forcada/id_pedido caem num ciclo distinto do normal. Hoje o call-site real e um stub WIRE-RUNTIME (campanhas.ts L367-393, forcar nao esta ligado), entao e latente — mas a assinatura com default 12h convida o bug quando for fiado.",
    "e_bug_real": false,
    "fix_sugerido": "Tornar cooldownDuracaoMs OBRIGATORIO em ForcarEntrada (remover o default 12h) e exigir que o acionador carregue o mesmo cooldownDuracaoMs do CampanhaSnapshot (carregarCampanhaSnapshot) usado pelo producer, garantindo ciclo identico nos dois caminhos."
   },
   {
    "titulo": "Janela de desaparecimento da reconciliacao usa janelaEm=rel.ate; puxadas com janelas sobrepostas porem nao-identicas podem nao casar para detectar estorno",
    "severidade": "baixo",
    "arquivo": "packages/domain/src/metricas/reconciliacao.ts (L196-216 grava janelaEm=rel.ate; L227-249 cancela por janelaEm in [desde,ate])",
    "descricao": "Toda conversion gravada/atualizada recebe janelaEm = rel.ate (o FIM da janela puxada). A deteccao de estorno (L230-241) busca comissoes com janelaEm entre [rel.desde, rel.ate] que sumiram da puxada e as marca cancelada. Se duas puxadas tem janelas sobrepostas mas com `ate` diferentes (ex.: puxada1 ate=10h, puxada2 desde=08h ate=12h), uma conversion gravada na puxada1 com janelaEm=10h SO sera candidata a cancelamento na puxada2 se 10h in [08h,12h] — aqui casa, mas se a puxada2 fechar antes (ate=09h) a linha de 10h fica fora do filtro e um estorno real nunca e detectado. A idempotencia por conversionId esta correta; o risco e so na varredura de desaparecimento depender da relacao exata entre janelaEm gravado e o intervalo da puxada seguinte. Suspeita — depende da cadencia real de puxadas, ainda VALIDAR-E2E.",
    "e_bug_real": false,
    "fix_sugerido": "Considerar gravar tambem a data real da conversion (ou um janela_inicio) e basear a varredura de desaparecimento na sobreposicao de intervalos da conversion com a janela puxada, em vez de comparar so o janelaEm=ate gravado; ou exigir que puxadas usem janelas canonicas alinhadas. Adicionar teste com duas puxadas de janelas desalinhadas."
   }
  ]
 },
 {
  "dimensao": "API<->FRONT consistência (shapes, Idempotency-Key, erros, invalidação de queries)",
  "achados": [
   {
    "titulo": "Cupom com shopIdRestricao (BigInt) quebra cupons.list / cupons.get / campanhas.get na serializacao tRPC",
    "severidade": "alto",
    "arquivo": "apps/api/src/routers/biblioteca.ts (cuponsRouter.list/get) + apps/api/src/trpc.ts (sem transformer) + apps/web/src/features/cupons/index.tsx",
    "descricao": "O backend tRPC NAO usa transformer (apps/api/src/trpc.ts: initTRPC...create() sem transformer; comentado tambem em apps/web/src/lib/trpc.ts). O adapter fastify-tRPC serializa a resposta com JSON.stringify nativo. cuponsRouter.list e .get retornam a row CRUA do Prisma (tx.cupom.findMany / findUnique sem select/mapeamento), e Cupom.shopIdRestricao e BigInt? (schema.prisma:778). JSON.stringify de um BigInt lanca 'TypeError: Do not know how to serialize a BigInt' (confirmado em node). Cenario concreto: o front JA tem um campo de form para SETAR shopIdRestricao (cupons/index.tsx, label 'Loja (shop_id)') e o envia via toBigIntOpt -> BigInt no banco. Assim que o usuario cria UM cupom com shop_id preenchido, a proxima chamada biblioteca.cupons.list retorna 500 (a LISTA INTEIRA falha, nao so a linha) — a tela de Cupons fica permanentemente quebrada, e campanhas.get (que faz include:{cupom:true}) tambem 500a se a campanha usar esse cupom. Nenhum teste cobre isso: todos os testes de cupom no dominio usam shopIdRestricao:null e rodam in-process (sem o boundary HTTP).",
    "e_bug_real": true,
    "fix_sugerido": "Serializar shopIdRestricao como string na borda. Mais simples: mapear as rows em cuponsRouter.list/get (e o cupom em campanhas.get) convertendo shopIdRestricao para String(...)|null antes de retornar (espelhar o resto dos campos). Alternativa global: registrar BigInt.prototype.toJSON = function(){return this.toString()} no bootstrap do server (apps/api/src/server.ts), o que cobre tambem ProdutoCanonico.shopId/itemId caso passem a ser retornados crus. O front ja aceita shopIdRestricao como string|number (CupomRow), entao a opcao string e drop-in."
   },
   {
    "titulo": "disparo.list ja traz totalGrupos mas o front ignora e faz N+1 disparo.get por linha do historico",
    "severidade": "baixo",
    "arquivo": "apps/web/src/features/disparo/index.tsx (ProgressoCell) + apps/api/src/routers/disparo.ts (list)",
    "descricao": "disparo.list retorna { disparoId, mensagem, estado, totalGrupos, criadoEm } por item, mas o componente do historico ignora item.totalGrupos e, para CADA linha, monta um ProgressoCell que dispara um trpc.disparo.get separado so para mostrar n/m. Isso e um N+1 de requisicoes (uma query por linha do historico) quando o 'm' (=totalGrupos) ja vem na lista. Nao quebra nada — apenas desperdicio. O 'n' (terminais) realmente so existe no get, entao se quiser o progresso completo o get e necessario; mas o 'm' poderia vir da lista sem custo.",
    "e_bug_real": false,
    "fix_sugerido": "Ou expor progresso { n, m } agregado direto no disparo.list (preferivel — uma query so), ou ao menos passar item.totalGrupos como 'm' e so buscar get sob demanda. Nao e bloqueante."
   }
  ]
 },
 {
  "dimensao": "RUNTIME / SSE / ciclo de vida",
  "achados": [
   {
    "titulo": "Supervisor não para o ChipRunner nem destrói o transporte ao desabilitar/arquivar um chip (runner zumbi + chip desabilitado continua enviando)",
    "severidade": "critico",
    "arquivo": "/Users/felipe/Repos/divulga-app/apps/workers/src/index.ts",
    "descricao": "iniciarChip recebe o AbortSignal RAIZ (sinal: opts.sinal vindo do supervisor, linha 465) e roda `void runner.run(sinal)` com `while(!sinal.aborted)` sobre esse mesmo sinal raiz. O RunnerHandle.parar (linhas 342-345) só faz `heartbeat.parar()` + `sessao.parar()`; e `sessao.parar()` apenas desfaz os hooks do transporte (unsubs), NÃO muda o estado interno (continua 'aberto', operavel()=true) e NÃO chama transport.destroy(). Cenário concreto: chip está `estado=ativo`, sessão aberta, enviando. Usuário desabilita (estado=desabilitado) ou arquiva (estado=arquivado). No próximo tick o poll do supervisor (where estado=ativo OR estadoSessao=qr_pendente, linhas 446-452) deixa de retornar o chip → entra no ramo DESCE (linha 472-477) → chama h.parar() e remove de `ativos`. MAS: (1) o loop runner.run continua vivo porque o sinal raiz não foi abortado — segue em while(!aborted) puxando reservarProximo e chamando transport.send; (2) sessaoAberta() segue true (estado não foi mexido) e raias() ainda populado, então os gates do runner NÃO o seguram → um chip DESABILITADO/ARQUIVADO continua despachando mensagens; (3) o socket do transporte (Baileys em prod) nunca é destruído → vazamento de socket/sessão e split-brain potencial se o chip for reativado e um novo runner subir sobre o mesmo auth. O RunnerHandle até captura `transport` (linha 166) mas `parar` o ignora. Nenhum teste cobre esse caminho (orquestracao.e2e.test.ts só testa boot→envio→SSE, nunca ativo→desabilitado).",
    "e_bug_real": true,
    "fix_sugerido": "Em iniciarChip criar um AbortController por-chip encadeado ao sinal raiz: `const acChip = new AbortController(); opts.sinal.addEventListener('abort', () => acChip.abort(), {once:true});` e passar `runner.run(acChip.signal)`. RunnerHandle.parar deve `acChip.abort()` (para o loop) E `await transport.destroy()` (fecha o socket). Opcionalmente chamar sessao.perdeuLease()/setEstado('desconectado') para que operavel() vire false imediatamente. Tornar parar() async e await no supervisor (linhas 474 e 487)."
   },
   {
    "titulo": "Transportes nunca são destruídos no shutdown gracioso (sockets Baileys ficam pendurados, dependem do process.exit)",
    "severidade": "medio",
    "arquivo": "/Users/felipe/Repos/divulga-app/apps/workers/src/index.ts",
    "descricao": "No desligamento (dev.ts desligar: ac.abort() depois orq.parar(); ou main() do workers), o root abort de fato encerra os while-loops do runner/reaper/relay (sleeps canceláveis). Porém transport.destroy() não é chamado em lugar nenhum do caminho de parada — sup.parar()/h.parar() só fazem heartbeat.parar()+sessao.parar() (unsub de hooks). Para o FakeTransport é inofensivo, mas em prod (Baileys) o websocket de cada chip fica aberto/pendurado até o process.exit(0) matar o processo, sem logout/close limpo. Em réplicas que reiniciam com frequência isso pode acumular sessões meio-fechadas no lado do WhatsApp.",
    "e_bug_real": true,
    "fix_sugerido": "Mesmo fix do achado anterior resolve: RunnerHandle.parar deve `await transport.destroy()`. Garantir que orq.parar() aguarde o destroy de todos os runners (await sup.parar() já roda primeiro, antes do app.close)."
   },
   {
    "titulo": "Um chip que falha em iniciarChip é re-tentado a cada tick e bloqueia o resto do tick do supervisor",
    "severidade": "baixo",
    "arquivo": "/Users/felipe/Repos/divulga-app/apps/workers/src/index.ts",
    "descricao": "No loop do supervisor, `ativos.set(c.id, await iniciarChip(...))` (linhas 458-469) está dentro do try sequencial. Se iniciarChip lançar para um chip (ex.: chip_auth com blob corrompido → decryptChipAuth lança; ou garantirSaldoDia/findUnique falham), o catch engole e o tick dorme — mas: (1) o chip nunca entra em `ativos`, então é re-tentado em TODO tick (re-boot infinito, e como sessao.iniciar() chama transport.connect() perto do fim, um connect parcial pode vazar antes do throw); (2) o throw aborta o restante do laço SOBE e PULA inteiramente a fase DESCE (linhas 472-477) naquele tick — outros chips desabilitados não são derrubados enquanto um chip quebrado existir. Não é catastrófico (eventualmente consistente no tick seguinte se o erro for transitório), mas um chip permanentemente quebrado degrada a orquestração toda.",
    "e_bug_real": true,
    "fix_sugerido": "Envolver cada iniciarChip num try/catch individual (continue no erro, logando), e mover a fase DESCE para fora do try da fase SOBE (ou para um finally) para que teardown de chips saídos nunca dependa do sucesso do boot de outro chip."
   },
   {
    "titulo": "Front-end ainda não consome nenhum /stream/* (canais chips/disparos sem assinante real)",
    "severidade": "baixo",
    "arquivo": "/Users/felipe/Repos/divulga-app/apps/web/src/features/numeros/index.tsx",
    "descricao": "grep por EventSource/onmessage no apps/web não encontra nenhuma assinatura SSE; há apenas comentários WIRE em features/numeros/index.tsx (linhas ~350/367) dizendo que o QR chega por /stream/chips/:id/session. Isso é coerente com os marcadores // WIRE-RUNTIME do sse.ts (a borda está honesta: o publicador em dev.ts já publica de verdade nos tópicos certos, e os nomes de evento batem entre dev.ts e sse.ts). Registro como lacuna de integração ponta-a-ponta (back publica, mas nenhum cliente assina ainda), não como bug de mismatch.",
    "e_bug_real": false,
    "fix_sugerido": "Ao fiar o front: usar new EventSource('/stream/chips/'+id+'/session') e addEventListener('qr'|'open'|'logged_out'|'estacionado'), e /stream/chips com eventos 'sessao'|'saldo'. Os nomes já correspondem ao que dev.ts/criarPublicadorSse publica."
   },
   {
    "titulo": "// WIRE-PROD (split api/workers + SseBus sobre Redis) é só comentário — não existe SseBusRedis",
    "severidade": "baixo",
    "arquivo": "/Users/felipe/Repos/divulga-app/apps/api/src/dev.ts",
    "descricao": "dev.ts e sse.ts descrevem que em prod api e workers viram processos separados e o SseBus vira um adaptador Redis pub/sub escolhido por process.env.REDIS_URL. Hoje não há classe SseBusRedis nem leitura de REDIS_URL em lugar nenhum do código de borda; em prod, apps/api/src/index.ts sobe Fastify com o sseBus in-memory default (registrarSse usa o sseBus do módulo) e apps/workers/src/index.ts usa PUBLICADOR_NOOP — ou seja, nenhum evento de runtime (qr/saldo/disparo) chegaria a uma conexão SSE servida pela réplica de api. Isso está HONESTO (o worker usa explicitamente o no-op e os comentários marcam // WIRE-PROD; nada finge funcionar), mas é uma lacuna real de produção: SSE de runtime só funciona no all-in-one de dev.",
    "e_bug_real": false,
    "fix_sugerido": "Antes de prod: implementar SseBusRedis (publicar→PUBLISH, assinar→SUBSCRIBE por tópico) implementando a mesma interface, e um PublicadorSse-Redis no worker; selecionar por process.env.REDIS_URL tanto em apps/api/src/index.ts (registrarSse) quanto no entry do worker."
   },
   {
    "titulo": "SSE: escrita em reply.raw sem tratamento de backpressure/erro de socket",
    "severidade": "baixo",
    "arquivo": "/Users/felipe/Repos/divulga-app/apps/api/src/sse.ts",
    "descricao": "abrirCanalSse.enviar faz reply.raw.write(...) direto sem checar o retorno (backpressure) nem tratar 'error' no req.raw/reply.raw além do 'close'. Se um cliente travar a leitura, os writes bufferizam sem limite no processo de api; e um erro de socket fora de um write síncrono (ex.: ECONNRESET) não está coberto pelo try do SseBus.publicar (que só protege o broadcast, não o heartbeat/encerrar). O heartbeat usa unref, então não segura o event loop, mas a conexão pode não ser limpa em alguns cenários de erro que não emitem 'close'.",
    "e_bug_real": false,
    "fix_sugerido": "Registrar reply.raw.on('error', encerrar) além de req.raw.on('close', encerrar); opcionalmente respeitar o retorno de write()===false para pausar o heartbeat/derrubar conexões lentas."
   }
  ]
 },
 {
  "dimensao": "COMPLETUDE vs DOCS — comparação do implementado em /Users/felipe/Repos/divulga-app com os 12 docs de comportamento em /Users/felipe/Repos/divulga. Foco em behaviors centrais não implementadas ou divergentes na integração entre módulos (não nitpicks, não o já-documentado em NOTES-hardening.md).",
  "achados": [
   {
    "titulo": "Ciclo de vida da reserva de cooldown (tentativa→definitiva / liberação) nunca acontece — feedback terminal da fila não fecha o cooldown da campanha",
    "severidade": "alto",
    "arquivo": "/Users/felipe/Repos/divulga-app/apps/workers/src/index.ts (iniciarFeedbackDisparo, ~L405-426) + /Users/felipe/Repos/divulga-app/packages/domain/src/producers/pipeline.ts (INSERT reserva_cooldown, L235) + /Users/felipe/Repos/divulga-app/packages/domain/src/controles/reverter.ts",
    "descricao": "campanha.md §Cooldown e controles.md §Forçar são explícitos: a reserva nasce `tentativa`, vira `definitiva` no feedback `entregue` (ou `despacho_incerto` pós-envio), e é LIBERADA se o pedido for cancelado ou falhar definitivamente (não_entregue). No código a reserva_cooldown só é INSERTada (pipeline.ts e controles/forcar.ts) com estado='tentativa' e NUNCA é atualizada nem deletada por feedback terminal — não há nenhum UPDATE/DELETE de reserva_cooldown fora do harness de teste (_adversarial-harness.ts deleteMany). O único listener fila.onTerminal registrado nos workers é iniciarFeedbackDisparo, que faz `if (f.origem.tipo !== 'disparo_rapido') return` — ou seja, o terminal de CAMPANHA é descartado, nada fecha o cooldown. Cenário concreto: produto P enviado ao grupo G falha definitivamente (nack NotParticipant, ou Reverter/cancel pelo usuário). A reserva (conta×P×G×ciclo) fica de pé para sempre dentro do ciclo. Quando o mesmo link/produto reaparece no mesmo ciclo de cooldown, o INSERT ON CONFLICT DO NOTHING em pipeline.ts pula o grupo (reservou===0) e o produto NÃO é reenviado — embora o doc diga que a reserva deveria ter sido liberada e o produto poder ir de novo. A coluna ReservaCooldownEstado(tentativa/definitiva) existe no schema (L180-182, 921) mas é morta. Único motivo de não ser ainda pior: forcar.ts checa o ESTADO DO PEDIDO (ESTADOS_NAO_TERMINAIS), não o estado da reserva, então o Forçar ainda funciona como escape manual.",
    "e_bug_real": true,
    "fix_sugerido": "Registrar nos workers um segundo fila.onTerminal (singleton por processo, igual ao de disparo) que, para f.origem.tipo==='campanha', resolva a reserva por id_pedido e: (a) entregue/despacho_incerto → UPDATE reserva_cooldown SET estado='definitiva'; (b) nao_entregue (cancelado/falha) → DELETE da reserva (libera o ciclo). Resolver a reserva via JOIN despacho/pedido pelo id_pedido, ou guardar id_pedido↔chave-reserva. Garantir idempotência (feedback at-least-once)."
   },
   {
    "titulo": "Status da divulgação da campanha (✅/⚠️/❌) é fechado no DEPÓSITO, não agregando o feedback terminal de entrega — fecha cedo e marca grupo descoberto como concluído",
    "severidade": "alto",
    "arquivo": "/Users/felipe/Repos/divulga-app/packages/domain/src/producers/link-status.ts (transicaoFanout L69-85, fecharLinkStatusFanout L93-125)",
    "descricao": "campanha.md §'Status da divulgação' é explícito: 'A campanha apura ✅/⚠️/❌ AGREGANDO O FEEDBACK TERMINAL DA FILA (entregue/não_entregue) de todos os pedidos do fan-out... o status fica EM ANDAMENTO até todos atingirem terminal, e só então fecha ✅/⚠️ — sem fechar cedo (com pedidos ainda pendentes). Pedido em grupo descoberto mantém o link EM ANDAMENTO indefinidamente.' A implementação computa o status a partir de r.gruposDisparados (quantos grupos foram DEPOSITADOS na fila, isto é, não caíram em cooldown) vs r.gruposEsperados — ou seja, no MOMENTO do fan-out, antes de qualquer entrega. transicaoFanout retorna 'concluido'/'check' quando gruposDisparados===gruposEsperados, e fecharLinkStatusFanout fixa isso MONOTONICAMENTE. Cenário: campanha com 3 grupos-alvo, todos sem cooldown; o fan-out deposita 3 pedidos; o link já é marcado ✅ 'concluído' imediatamente, mesmo que 1 grupo esteja descoberto (aguardando_cobertura, sem chip) e nunca entregue, ou que um envio falhe (nack). O doc exige ⚠️ parcial / em-andamento nesses casos. A coluna campanha_link_status.grupos_terminais (schema L566) é populada com gruposDisparados (o número de DEPÓSITOS), conflitando com o nome/intenção (grupos que atingiram TERMINAL). Nenhum onTerminal atualiza esse status depois. Resultado: o usuário vê ✅ para divulgações que não foram entregues.",
    "e_bug_real": true,
    "fix_sugerido": "Tratar o resultado do fan-out como 'em andamento' (⌛ permanece, exceto link_invalido/sem-cobertura=❌ e todos-em-cooldown=⚠️). Registrar o conjunto esperado de pedidos por link (já há grupos_esperados) e, via o listener onTerminal de campanha, incrementar grupos_terminais por entregue/não_entregue; só quando grupos_terminais===grupos_esperados fechar ✅ (todos entregue) / ⚠️ (algum não_entregue). Pedido em aguardando_cobertura mantém o link aberto indefinidamente (não conta no quórum até virar terminal)."
   },
   {
    "titulo": "Métrica 'recibo de leitura (piso)' lê uma tabela que ninguém preenche — nenhum consumidor de transport.onReceipts persiste recibo_leitura",
    "severidade": "medio",
    "arquivo": "/Users/felipe/Repos/divulga-app/packages/domain/src/metricas/consultas.ts (reciboLeitura.findMany L139, L436) + /Users/felipe/Repos/divulga-app/apps/workers/src/index.ts",
    "descricao": "metricas.md e integracao-zap.md especificam que o transporte expõe onReceipts[{messageId, userJid(LID), deliveredAt, readAt}] e a camada de métricas consome, atribui por messageId→envio e materializa 'leitores distintos por LID' como PISO. As consultas de métricas (consultas.ts L139 e L436) leem tx.reciboLeitura para contar LIDs distintos e o ranking de engajados. Porém NENHUM código de domínio/workers/api assina transport.onReceipts para gravar linhas em recibo_leitura — grep por reciboLeitura/onReceipts/simularReceipts fora de testes encontra só: a definição do hook no contrato/transport, a leitura em métricas, e o stub. O FakeTransport tem simularReceipts (driver de teste) e o BaileysTransport tem onReceipts(_cb){throw NAO_IMPL} (// WIRE-PROD do Baileys, esperado). O que falta não é o Baileys: é a camada-de-cima que liga onReceipts→INSERT recibo_leitura (que metricas.md atribui à própria métrica). Sem ela, leitores_distintos e o ranking de engajados são SEMPRE zero em runtime real, e o casamento órfão/atribuído por messageId nunca ocorre. Os testes de métrica passam porque inserem linhas reciboLeitura direto no DB.",
    "e_bug_real": true,
    "fix_sugerido": "Adicionar um loop/assinante nos workers (por chip ou por conta) que registra transport.onReceipts(cb) e faz upsert append-only em recibo_leitura {messageId, lid(userJid), readAt, contaId} — idempotente por (messageId, lid). Atribuição por messageId→despacho já é o esperado pelas consultas. Mesmo com o Baileys real ainda // WIRE, a fiação do consumidor deveria existir (o FakeTransport já emite via simularReceipts)."
   },
   {
    "titulo": "Notificação de grupo_descoberto (aguardando_cobertura) não é emitida — usuário não é avisado de grupo sem cobertura",
    "severidade": "medio",
    "arquivo": "/Users/felipe/Repos/divulga-app/packages/domain/src/producers/pipeline.ts (L201-211, comentário 'Deferido') + borda da fila (@divulga/queue)",
    "descricao": "fila-de-envios.md, orquestracao-chips.md, campanha.md e disparo-rapido.md repetem a garantia central 'nada se perde calado': grupo descoberto (sem chip que participe/curado) → pedido fica aguardando_cobertura indefinidamente E O USUÁRIO É AVISADO. O catálogo de notificações tem o tipo grupo_descoberto, mas o próprio pipeline.ts documenta no comentário (L201-211) que a emissão é 'Deferido' — não fiada — porque exige um pedido já em aguardando_cobertura, transição que vive no substrato da fila. Verificando a fila (queue/fila.ts): o estado aguardando_cobertura NÃO é nem produzido pela fila — o gating só usa aguardando_janela/elegivel/em_lease; um pedido elegível cujo grupo não tem consumidor simplesmente nunca é puxado (fica elegivel para sempre), e nenhum caminho marca aguardando_cobertura nem emite grupo_descoberto. Cenário: campanha com grupo-alvo G que nenhum chip cobre; o pedido é depositado, vira elegivel, e fica parado em silêncio — o usuário nunca é avisado, contrariando a garantia explícita dos 4 docs. (O caso 'campanha sem nenhum grupo-alvo' vira ❌ sem-cobertura no link-status, mas o caso 'grupo-alvo existe mas descoberto' não avisa.)",
    "e_bug_real": true,
    "fix_sugerido": "Detectar cobertura no momento do depósito/atribuição: quando um pedido elegível pertence a um grupo sem chip elegível (cruzando membership×atribuição), marcar sub_estado='aguardando_cobertura' (ou emitir na borda do atribuidor/supervisor) e chamar notif.emitir({tipo:'grupo_descoberto', entidadeRef: grupoId}). O atribuidor já conhece a cobertura por grupo — é o ponto natural para emitir o aviso e (re)classificar o sub_estado."
   },
   {
    "titulo": "Métricas lêem pedido.estado='entregue' direto da tabela da fila em vez da base de entregas do producer",
    "severidade": "baixo",
    "arquivo": "/Users/felipe/Repos/divulga-app/packages/domain/src/metricas/consultas.ts (L134-135, L187-192, L264-274, L359)",
    "descricao": "metricas.md §'Conversa com → Producer' diz que a base 'entregas' do funil vem do PRODUCER (que recebe o terminal e conhece batch_id×grupo), porque 'a fila é substrato opaco... não há leitura pública de entregas para observadores'. A implementação faz tx.pedido.count/groupBy filtrando estado:'entregue' direto na tabela `pedido` (substrato da fila). O dado FINAL é correto (estado='entregue' é o terminal), e tudo roda no mesmo Postgres, então não há bug de valor — é uma violação de camada/contrato (métricas tocando a tabela interna da fila, exatamente o que o doc proíbe: 'Nunca toca tabela interna de fila'). Marco como suspeita/observação, não bug funcional.",
    "e_bug_real": false,
    "fix_sugerido": "Se quiser aderência estrita ao contrato: derivar 'entregas' de uma projeção do producer alimentada pelo onTerminal de campanha (a mesma fiação do achado de status/cooldown), em vez de SELECT direto em pedido. Baixa prioridade — o número está correto hoje."
   }
  ]
 }
]

# Fix

## Relatório de triagem e correção

### CONFIRMADOS e CORRIGIDOS (do mais crítico ao menor)

**1. Heartbeat de lease de raia morto / `epochPorRaia` nunca populado (crítico)** — Confirmado: `acquireRaiaIfPossible` devolvia só boolean, o epoch era descartado, o Map nunca era `.set()`, e o `HeartbeatRaia.tick()` iterava sobre lista vazia → a raia expirava com o socket vivo (split-brain sob o piso de cadência). 
Fix: 
- `packages/queue/src/types.ts`: `Reserva` ganhou campo `raias_detidas: ReadonlyArray<{grupo, epoch}>`.
- `packages/queue/src/fila.ts`: `acquireRaiaIfPossible` agora devolve o `epoch` (não boolean); `reservarProximo` coleta as raias detidas + epoch e as injeta em `rowToReserva`.
- `packages/domain/src/chips/runner.ts`: novo hook `onRaiasDetidas(reserva.raias_detidas)` disparado pós-reserva.
- `apps/workers/src/index.ts`: o worker popula `epochPorRaia` a cada reserva via `onRaiasDetidas` (clear+repopulate = reconcilia ao conjunto detido agora). O heartbeat passa a renovar com o epoch exato.

**2. Chip "descido" continua despachando + runner zumbi + socket pendurado (crítico — 2 achados, mesma raiz)** — Confirmado: `parar()` só fazia `heartbeat.parar()+sessao.parar()` (unsubs), nunca abortava o loop (que rodava sobre o sinal RAIZ) nem destruía o transporte. 
Fix em `apps/workers/src/index.ts`: cada chip ganha um `AbortController` próprio encadeado ao sinal raiz; `runner.run(sinalChip)`; `parar()` virou async e faz `acChip.abort()` + `heartbeat.parar()` + `sessao.parar()` + `sessao.perdeuLease()` (→ `transport.destroy()` + estado `desconectado`, tornando `operavel()` false). `RunnerHandle.parar` agora é `Promise<void>`; supervisor e shutdown aguardam (`Promise.all`).

**3. `leaseGuard` invertido/inerte (alto)** — Confirmado: era `epochPorRaia.size > 0 || raias.length === 0`; com o Map sempre vazio reduzia a `raias.length === 0`, virando false assim que o chip ganhava raias. Com o achado 1 corrigido (Map populado), a expressão passou a refletir posse real; reescrevi como `raias.length === 0 || epochPorRaia.size > 0` com comentário explicando os dois casos (aguardando atribuição vs. detém lease). O e2e fake/fake continua passando (connect ocorre com raias=[], então abre).

**4. Chip que falha no boot bloqueia o tick e re-tenta infinito (baixo, runtime)** — Confirmado. Fix: cada `iniciarChip` em try/catch individual; fase DESCE movida para FORA do try da fase SOBE (só roda se o poll teve sucesso) → teardown de chips que saíram não depende do boot de outro.

**5. `subid_mapa` nunca gravado → reconciliação manda tudo p/ "não atribuído" (alto)** — Confirmado: `registrarSubidMapa` tinha zero call-sites não-teste; `reconciliarComissao` lê um mapa sempre vazio. Fix em `packages/domain/src/producers/pipeline.ts`: `linkDoGrupo` agora chama `registrarSubidMapa(contaId, subIdSeguro(grupoId), grupoId)` ANTES de gerar o link, usando a MESMA derivação `subIdSeguro` que vai no subId2 — a chave gravada bate com a que o relatório Shopee devolve (achado 2 dessa dimensão, divergência de normalização hífen/UUID, fica resolvido por construção: ambos os lados usam `subIdSeguro`).

### FALSOS-POSITIVOS / não-bug (confirmados ao ler o código)
- `forcar()` default 12h (baixo): `e_bug_real:false` já — call-site é stub WIRE-RUNTIME, latente. Não mexi.
- Janela de desaparecimento da reconciliação (baixo): `e_bug_real:false`, depende de cadência real, VALIDAR-E2E. Não mexi.
- `disparo.list` N+1 no front (baixo): `e_bug_real:false`, desperdício, não quebra. Não mexi.
- SSE backpressure / SseBusRedis / front sem EventSource / WIRE-PROD (baixos): honestos e marcados como lacuna de prod, não mismatch. Não mexi.
- Métricas lendo `pedido.estado='entregue'` (baixo): `e_bug_real:false`, valor correto, violação de camada. Não mexi.

### CORRIGIDO TAMBÉM (bug latente exposto pelos novos testes)
Ordem FK errada em dois `limpar()` de teste (`packages/domain/src/producers/producers.integration.test.ts` e `_adversarial-harness.ts`): deletavam `campanha`/`grupo` antes de `link_afiliado_cache` (FK `link_afiliado_cache_{campanha,grupo}_id_fkey`). Só não falhava porque nenhum teste populava a cache cross-conta. Movido `linkAfiliadoCache.deleteMany()` p/ ANTES.

### DEFERIDOS (não implementados — motivo)
- **Wrapper de clique `/r/...` não embutido no post (médio)** — Confirmado real (`getOrCreateWrapper` sem callers; cliques 404). É mudança comportamental maior (toca montagem + alcance do redirector). Deferido e registrado como background task.
- **Status da divulgação fecha no depósito (alto)**, **ciclo de vida da reserva_cooldown não fecha no terminal (alto)**, **recibo_leitura sem consumidor de `onReceipts` (médio)**, **notificação `grupo_descoberto` não emitida (médio)** — Todos confirmados reais, mas exigem registrar um segundo `onTerminal` de campanha / projeção do producer / assinante de receipts / transição `aguardando_cobertura` no substrato da fila. São features de integração novas (decisão de dono + risco de refator no caminho terminal), fora do escopo de "fix mínimo seguro". Não implementados.
- **Destruir o socket ao perder TODAS as raias no heartbeat** — `perdeuLease()` foi wired só ao `parar()` (teardown deliberado, claramente correto). Destruir em cada `aoPerderRaia` arrisca derrubar socket saudável num miss transitório de renovação → decisão de comportamento. Deferido.

### Testes adicionados (regressão)
- `packages/queue/src/fila.test.ts`: `reservarProximo` expõe `raias_detidas` com epoch usável por `renovarLeaseRaia`.
- `apps/api/src/smoke.test.ts`: HTTP real via `app.inject` em `biblioteca.cupons.list` com `shopIdRestricao` BigInt → serializa como string (antes: 500). 
- `packages/domain/.../producers.integration.test.ts`: `converterAfiliado` registra `subid_mapa(subIdSeguro(grupo)→grupo)` antes da geração do link (stub que falha pós-registro, sem tocar a cache cross-conta).

**Também corrigido:** BigInt não-serializável na borda tRPC (`apps/api/src/server.ts`: `BigInt.prototype.toJSON = toString`, idempotente) — confirmado que `JSON.stringify(1n)` lança e o front já aceita string.

### Estado final
- `pnpm exec tsc -b` → **0** (limpo).
- Pacotes afetados (rodados sequencialmente, como manda a config `fileParallelism:false` do repo): **queue 23/23, domain 241/241, shopee 65/65, api 4/4, workers 1/1 — todos verdes.**
- Nota: rodar pacotes em PARALELO (`pnpm --filter A --filter B test`) faz queue/domain/shopee colidirem no mesmo Postgres/CONTA_PADRAO — isso é pré-existente (contenção cross-package de DB compartilhado), não regressão; cada pacote passa isolado.