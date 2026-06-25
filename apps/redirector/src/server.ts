// REDIRECTOR — Fastify assembly (split from index.ts so it's importable in
// integration tests without binding the port).
//
// The routes are thin: they parse the path, hash ua/ip (pseudonym, LGPD — never
// store the raw IP), call the pure domain handler and translate the Result into an
// HTTP response (302/404). All the decision lives in the domain.

import { createHash } from "node:crypto";

import Fastify, { type FastifyInstance } from "fastify";
import {
  registerProductClick,
  type ProductClickDeps,
} from "@divulga/domain/redirect";
import type { Router } from "@divulga/domain";

import {
  cliqueAdapter,
  criarRoteador,
  resolverContaDoLink,
  wrapperAdapter,
} from "./adapters.js";

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`env ${name} obrigatória para o redirector`);
  return v;
}

/** Stable pseudonymous hash (with a server-side salt) — never the raw value. */
function hashPseudonym(sal: string, value: string | undefined): string | null {
  if (!value) return null;
  return createHash("sha256").update(`${sal} ${value}`, "utf8").digest("hex").slice(0, 32);
}

export interface ServerOpts {
  segredoToken?: string;
  salHash?: string;
  waitPage?: string;
  produtoDeps?: Partial<ProductClickDeps>;
  /** Invite router (cache-only). Override for tests; default = real. */
  router?: Router;
}

export async function createServer(opts: ServerOpts = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: true, disableRequestLogging: false });

  const segredoToken = opts.segredoToken ?? requireEnv("REDIRECT_TOKEN_SECRET");
  const salHash = opts.salHash ?? process.env.REDIRECT_HASH_SALT ?? segredoToken;
  const waitPage =
    opts.waitPage ??
    process.env.REDIRECT_PAGINA_ESPERA ??
    "https://divulga.app/espera";

  const produtoDeps: ProductClickDeps = {
    wrappers: wrapperAdapter(),
    clicks: cliqueAdapter(),
    ...opts.produtoDeps,
  };

  const router = opts.router ?? criarRoteador();

  // Liveness — high RPS, no I/O.
  app.get("/health", async () => ({ ok: true }));

  // ─── /r/:slug — PRODUCT click ───
  // The short slug (= wrapper id) is the unguessable key; no wrapper → 404.
  app.get<{ Params: { slug: string } }>(
    "/r/:slug",
    async (req, reply) => {
      const { slug } = req.params;
      const r = await registerProductClick(produtoDeps, {
        slug,
        uaHash: hashPseudonym(salHash, req.headers["user-agent"]),
        ipHash: hashPseudonym(salHash, req.ip),
      });

      if (r.type === "not_found") {
        return reply.code(404).send({ error: "not_found" });
      }
      // 302 = found/temporary redirect (a tracking link must not be cached).
      return reply.header("cache-control", "no-store").redirect(r.location, 302);
    },
  );

  // ─── /c/:convite_link/:origem? — CAPTURE click ───
  //
  // Routes through the REAL Router (optimistic reservation + re-route + click
  // recording), cache-only (no admin chip in the public process — the cache is
  // populated by the C14a scheduler in the worker). The account is resolved with
  // raw prisma BEFORE (the clicker carries no account); the Router opens
  // withConta(accountId) internally.
  const inviteHandler = async (
    req: { params: { convite_link: string; source?: string } },
    reply: import("fastify").FastifyReply,
  ) => {
    const { convite_link, source } = req.params;

    const link = await resolverContaDoLink(convite_link);
    if (!link) {
      return reply.code(404).send({ error: "not_found" });
    }

    const r = await router.route(link.accountId, convite_link, source ?? null);

    switch (r.type) {
      case "routed":
        return reply.header("cache-control", "no-store").redirect(r.url, 302);
      case "no_group":
        return reply.header("cache-control", "no-store").redirect(waitPage, 302);
      case "link_invalid":
        return reply.code(404).send({ error: "not_found" });
    }
  };

  app.get<{ Params: { convite_link: string; source: string } }>(
    "/c/:convite_link/:origem",
    inviteHandler,
  );
  // origem is optional in the contract (the label captured from the URL may be absent).
  app.get<{ Params: { convite_link: string } }>(
    "/c/:convite_link",
    (req, reply) => inviteHandler({ params: req.params }, reply),
  );

  return app;
}
