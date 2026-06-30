// REDIRECTOR — Fastify assembly (split from index.ts so it's importable in
// integration tests without binding the port).
//
// The routes are thin: they parse the path, hash ua/ip (pseudonym, LGPD — never
// store the raw IP), call the pure domain handler and translate the Result into an
// HTTP response (302/404). All the decision lives in the domain.

import { createHash } from "node:crypto";

import Fastify, { type FastifyInstance } from "fastify";
import { prisma } from "@divulga/db";
import {
  registerProductClick,
  type ProductClickDeps,
} from "@divulga/domain/redirect";
import { InviteLinkStore, renderInviteLanding } from "@divulga/domain";
import type { Router } from "@divulga/domain";

import {
  cliqueAdapter,
  criarRoteador,
  resolveAccountFromLink,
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
  tokenSecret?: string;
  hashSalt?: string;
  waitPage?: string;
  produtoDeps?: Partial<ProductClickDeps>;
  /** Invite router (cache-only). Override for tests; default = real. */
  router?: Router;
}

export async function createServer(opts: ServerOpts = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: true, disableRequestLogging: false });

  const tokenSecret = opts.tokenSecret ?? requireEnv("REDIRECT_TOKEN_SECRET");
  const hashSalt = opts.hashSalt ?? process.env.REDIRECT_HASH_SALT ?? tokenSecret;
  const waitPage =
    opts.waitPage ??
    process.env.REDIRECT_WAIT_PAGE ??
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
        uaHash: hashPseudonym(hashSalt, req.headers["user-agent"]),
        ipHash: hashPseudonym(hashSalt, req.ip),
      });

      if (r.type === "not_found") {
        return reply.code(404).send({ error: "not_found" });
      }
      // 302 = found/temporary redirect (a tracking link must not be cached).
      return reply.header("cache-control", "no-store").redirect(r.location, 302);
    },
  );

  // ─── /c/:invite_link/:source? — CAPTURE click ───
  //
  // Routes through the REAL Router (optimistic reservation + re-route + click
  // recording), cache-only (no admin chip in the public process — the cache is
  // populated by the C14a scheduler in the worker). The account is resolved with
  // raw prisma BEFORE (the clicker carries no account); the Router opens
  // withAccount(accountId) internally.
  // Cache-only store for the landing-page group peek (no admin chip in the edge).
  const inviteStore = new InviteLinkStore({ db: prisma });

  const inviteHandler = async (
    req: {
      params: { invite_link: string; source?: string };
      query?: { go?: string; s?: string; preview?: string };
    },
    reply: import("fastify").FastifyReply,
  ) => {
    const { invite_link, source } = req.params;
    const go = req.query?.go === "1";
    const preview = req.query?.preview === "1";
    // source comes on the path for a direct hit, or as ?s when carried over by the
    // landing's "continue" button.
    const effSource = source ?? req.query?.s ?? null;

    const link = await resolveAccountFromLink(invite_link);
    if (!link) {
      return reply.code(404).send({ error: "not_found" });
    }

    // LANDING MODE: serve the interstitial — UNLESS this is the "continue" hit (?go=1),
    // which falls through to the real routing below.
    if (link.landingMode && !go) {
      const info = await inviteStore
        .peekLandingGroup(link.accountId, invite_link)
        .catch(() => null);
      const continueUrl = preview
        ? "#"
        : `/c/${encodeURIComponent(invite_link)}?go=1` +
          (effSource ? `&s=${encodeURIComponent(effSource)}` : "");
      const html = renderInviteLanding({
        groupName: info?.groupName ?? null,
        members: info?.members ?? null,
        continueUrl,
        preview,
      });
      return reply.header("cache-control", "no-store").type("text/html").send(html);
    }

    const r = await router.route(link.accountId, invite_link, effSource);

    switch (r.type) {
      case "routed":
        return reply.header("cache-control", "no-store").redirect(r.url, 302);
      case "no_group":
        return reply.header("cache-control", "no-store").redirect(waitPage, 302);
      case "link_invalid":
        return reply.code(404).send({ error: "not_found" });
    }
  };

  type InviteQs = { go?: string; s?: string; preview?: string };
  app.get<{ Params: { invite_link: string; source: string }; Querystring: InviteQs }>(
    "/c/:invite_link/:source",
    (req, reply) => inviteHandler({ params: req.params, query: req.query }, reply),
  );
  // source is optional in the contract (the label captured from the URL may be absent).
  app.get<{ Params: { invite_link: string }; Querystring: InviteQs }>(
    "/c/:invite_link",
    (req, reply) => inviteHandler({ params: req.params, query: req.query }, reply),
  );

  return app;
}
