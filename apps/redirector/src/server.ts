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
  registrarCliqueConvite,
  type CliqueProdutoDeps,
  type CliqueConviteDeps,
} from "@divulga/domain/redirect";

import { cliqueAdapter, conviteAdapter, wrapperAdapter } from "./adapters.js";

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
  conviteDeps?: Partial<CliqueConviteDeps>;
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

  const conviteDeps: CliqueConviteDeps = {
    convites: conviteAdapter(),
    paginaEspera,
    ...opts.conviteDeps,
  };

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
  const conviteHandler = async (
    req: { params: { convite_link: string; origem?: string } },
    reply: import("fastify").FastifyReply,
  ) => {
    const { convite_link, origem } = req.params;
    const r = await registrarCliqueConvite(conviteDeps, {
      conviteLinkId: convite_link,
      origem: origem ?? null,
    });

    if (r.tipo === "nao_encontrado") {
      return reply.code(404).send({ erro: "nao_encontrado" });
    }
    return reply.header("cache-control", "no-store").redirect(r.location, 302);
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
