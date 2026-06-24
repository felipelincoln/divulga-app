// REDIRECTOR — montagem do Fastify (separada de index.ts p/ ser importável em
// testes de integração sem subir a porta).
//
// As rotas são finas: parseiam o caminho, hasheiam ua/ip (pseudônimo, LGPD —
// nunca guardar o IP cru), chamam o handler puro do domínio e traduzem o
// Resultado em resposta HTTP (302/404). Toda a decisão mora no domínio.

import { createHash } from "node:crypto";

import Fastify, { type FastifyInstance } from "fastify";
import {
  registrarCliqueProduto,
  type CliqueProdutoDeps,
} from "@divulga/domain/redirect";
import type { Roteador } from "@divulga/domain";

import {
  cliqueAdapter,
  criarRoteador,
  resolverContaDoLink,
  wrapperAdapter,
} from "./adapters.js";

function exigirEnv(nome: string): string {
  const v = process.env[nome];
  if (!v) throw new Error(`env ${nome} obrigatória para o redirector`);
  return v;
}

/** Hash pseudônimo estável (com sal de servidor) — nunca o valor cru. */
function hashPseudonimo(sal: string, valor: string | undefined): string | null {
  if (!valor) return null;
  return createHash("sha256").update(`${sal} ${valor}`, "utf8").digest("hex").slice(0, 32);
}

export interface ServerOpts {
  segredoToken?: string;
  salHash?: string;
  paginaEspera?: string;
  produtoDeps?: Partial<CliqueProdutoDeps>;
  /** Roteador-de-convite (cache-only). Override p/ testes; default = real. */
  roteador?: Roteador;
}

export async function createServer(opts: ServerOpts = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: true, disableRequestLogging: false });

  const segredoToken = opts.segredoToken ?? exigirEnv("REDIRECT_TOKEN_SECRET");
  const salHash = opts.salHash ?? process.env.REDIRECT_HASH_SALT ?? segredoToken;
  const paginaEspera =
    opts.paginaEspera ??
    process.env.REDIRECT_PAGINA_ESPERA ??
    "https://divulga.app/espera";

  const produtoDeps: CliqueProdutoDeps = {
    wrappers: wrapperAdapter(),
    cliques: cliqueAdapter(),
    segredoToken,
    ...opts.produtoDeps,
  };

  const roteador = opts.roteador ?? criarRoteador();

  // Liveness — alto RPS, sem I/O.
  app.get("/health", async () => ({ ok: true }));

  // ─── /r/:batch_id/:grupo_id/:token — clique de PRODUTO ───
  app.get<{ Params: { batch_id: string; grupo_id: string; token: string } }>(
    "/r/:batch_id/:grupo_id/:token",
    async (req, reply) => {
      const { batch_id, grupo_id, token } = req.params;
      const r = await registrarCliqueProduto(produtoDeps, {
        batchId: batch_id,
        grupoId: grupo_id,
        token,
        uaHash: hashPseudonimo(salHash, req.headers["user-agent"]),
        ipHash: hashPseudonimo(salHash, req.ip),
      });

      if (r.tipo === "nao_encontrado") {
        return reply.code(404).send({ erro: "nao_encontrado" });
      }
      // 302 = found/redirect temporário (link de tracking não deve ser cacheado).
      return reply.header("cache-control", "no-store").redirect(r.location, 302);
    },
  );

  // ─── /c/:convite_link/:origem? — clique de CAPTAÇÃO ───
  //
  // Roteia pelo ROTEADOR REAL (reserva otimista + re-rota + registro do clique),
  // cache-only (sem chip admin no processo público — o cache é populado pelo
  // scheduler C14a no worker). A conta é resolvida com prisma cru ANTES (o
  // clicante não traz conta); o Roteador abre o withConta(contaId) por dentro.
  const conviteHandler = async (
    req: { params: { convite_link: string; origem?: string } },
    reply: import("fastify").FastifyReply,
  ) => {
    const { convite_link, origem } = req.params;

    const link = await resolverContaDoLink(convite_link);
    if (!link) {
      return reply.code(404).send({ erro: "nao_encontrado" });
    }

    const r = await roteador.rotear(link.contaId, convite_link, origem ?? null);

    switch (r.tipo) {
      case "roteado":
        return reply.header("cache-control", "no-store").redirect(r.url, 302);
      case "sem_grupo":
        return reply.header("cache-control", "no-store").redirect(paginaEspera, 302);
      case "link_invalido":
        return reply.code(404).send({ erro: "nao_encontrado" });
    }
  };

  app.get<{ Params: { convite_link: string; origem: string } }>(
    "/c/:convite_link/:origem",
    conviteHandler,
  );
  // origem é opcional no contrato (rótulo capturado da URL pode faltar).
  app.get<{ Params: { convite_link: string } }>(
    "/c/:convite_link",
    (req, reply) => conviteHandler({ params: req.params }, reply),
  );

  return app;
}
