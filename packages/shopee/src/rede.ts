// Implementações REAIS de rede dos limites injetáveis do cliente Shopee.
//
// O `real-client.ts` é puro: ele recebe `Transporte`, `ResolvedorEncurtado`,
// `DnsResolver` e `Fetcher` por INJEÇÃO e exercita assinatura + classificação
// sem rede (é o que os testes verdes provam). ESTE módulo é a outra metade: as
// implementações concretas que produção pluga nesses limites, usando `fetch`
// nativo (Node 20+) e `node:dns`. É AQUI que mora o // VALIDAR-E2E — cada função
// faz uma chamada de rede REAL contra a Shopee, pronta pra disparar.
//
// Wiring de produção:
//   import { transporteFetch, resolvedorEncurtadoSeguro, dnsResolverNode,
//            fetcherImagemSeguro } from "@divulga/shopee/rede";
//   const client = criarRealShopeeClient({
//     central, chavesConta, estadoChavesConta,
//     transporte: transporteFetch(),
//     tokenBucket,
//     dns: dnsResolverNode,
//     fetchImagem: fetcherImagemSeguro,
//     resolverEncurtado: resolvedorEncurtadoSeguro(dnsResolverNode),
//   });
//
// Segurança (integracao-shopee §Anti-SSRF): o fetch de imagem e o "seguir
// encurtado" partem de entrada NÃO confiável → todo hop revalida host+IP. A
// orquestração anti-SSRF (allowlist, pin de IP, teto de hops/bytes) já vive em
// anti-ssrf.ts; aqui só ligamos o I/O real nos hooks `DnsResolver`/`Fetcher`.

import { lookup } from "node:dns/promises";

import {
  buscarThumbnailSegura,
  resolverIpSeguro,
  validarUrlPublica,
} from "./anti-ssrf.js";
import type { DnsResolver, Fetcher, RespostaFetch, ThumbnailSegura } from "./anti-ssrf.js";
import type { RespostaHttp, ResolvedorEncurtado, Transporte } from "./real-client.js";
import { ShopeeError } from "./types.js";
import type { ParCanonico } from "./types.js";
import { extrairParCanonico } from "./url.js";

// ────────────────────────────────────────────────────────────────────────────
// 1. Transporte GraphQL — o POST assinado contra o ENDPOINT_BR
// ────────────────────────────────────────────────────────────────────────────

export interface TransporteFetchOpts {
  /** Timeout da requisição (ms). Default 8s — folga p/ a janela de ~5min do ts. */
  readonly timeoutMs?: number;
  /** Injeta um fetch (testes/undici custom). Default: fetch global do Node. */
  readonly fetchImpl?: typeof fetch;
}

/**
 * `Transporte` REAL: faz o POST GraphQL enviando o `payload` JÁ assinado
 * BYTE-A-BYTE (sem re-serializar — re-serializar depois de assinar é a causa nº1
 * de "Invalid Signature"; ver assinatura.ts). Os `headers` chegam prontos
 * (Authorization SHA256 + Content-Type) do `assinarRequisicao`.
 *
 * // VALIDAR-E2E: confirmar contra credencial real que o endpoint BR aceita
 * exatamente este shape (body = a string assinada; headers = Credential/
 * Timestamp/Signature). O TODO de validação é só o formato fino; a chamada já é
 * real e dispara.
 */
export function transporteFetch(opts: TransporteFetchOpts = {}): Transporte {
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const doFetch = opts.fetchImpl ?? fetch;

  return async (endpoint, headers, payload): Promise<RespostaHttp> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await doFetch(endpoint, {
        method: "POST",
        headers,
        // ENVIA o payload EXATO que foi assinado (string, byte-a-byte).
        body: payload,
        signal: ctrl.signal,
        // redirect manual: a API GraphQL não deve redirecionar; um 3xx aqui é
        // anomalia, não algo a seguir cegamente.
        redirect: "manual",
      });

      // Parse defensivo: a Shopee às vezes devolve 5xx com corpo HTML (não-JSON).
      // O real-client classifica por `status` (>=500 → transitória) e por
      // `errors[].extensions.code`; um JSON malformado vira `{}` → trata como
      // resposta sem erro estruturado, e o status decide.
      let json: unknown = {};
      const texto = await resp.text();
      if (texto.length > 0) {
        try {
          json = JSON.parse(texto);
        } catch {
          // corpo não-JSON (ex.: página de erro 5xx) → deixa {} e o status manda.
          json = {};
        }
      }
      return { status: resp.status, json };
    } finally {
      clearTimeout(timer);
    }
    // Nota: um throw aqui (abort/ECONNRESET/DNS) sobe pro caller, que já o
    // classifica como `falha_transitoria` (central) ou erro de chave (conta).
  };
}

// ────────────────────────────────────────────────────────────────────────────
// 2. DnsResolver REAL — node:dns (todos os IPs, p/ o anti-round-robin-rebinding)
// ────────────────────────────────────────────────────────────────────────────

/**
 * `DnsResolver` REAL: resolve TODOS os endereços (A + AAAA) do host. O
 * `resolverIpSeguro` recusa o host inteiro se QUALQUER IP for privado — por isso
 * devolvemos todos, não só o primeiro (anti round-robin rebinding).
 *
 * // VALIDAR-E2E: em ambientes com egress restrito o `lookup(all)` pode demorar;
 * o timeout efetivo é o do hop (Fetcher). TODO: medir e, se preciso, trocar por
 * `dns.resolve4/6` com timeout próprio.
 */
export const dnsResolverNode: DnsResolver = async (host: string): Promise<string[]> => {
  const enderecos = await lookup(host, { all: true });
  return enderecos.map((e) => e.address);
};

// ────────────────────────────────────────────────────────────────────────────
// 3. Fetcher REAL de UM hop — sem seguir redirect (quem segue é o anti-ssrf)
// ────────────────────────────────────────────────────────────────────────────

export interface FetcherOpts {
  readonly fetchImpl?: typeof fetch;
}

/**
 * `Fetcher` REAL de UM hop: faz o GET com `redirect: "manual"` (o guard anti-SSRF
 * é quem segue cada Location, revalidando host+IP a cada hop), respeita o
 * timeout por-hop e LÊ o corpo já limitado a `maxBytes` (o limite duro vem do
 * guard; aqui aplicamos um teto de leitura defensivo via stream).
 *
 * O `ipPinado` chega resolvido+validado pelo guard. // VALIDAR-E2E: o `fetch`
 * nativo NÃO permite forçar o IP de conexão (sem Happy-Eyeballs override), então
 * há uma janela teórica de DNS-rebinding entre o lookup e o connect. TODO de
 * produção: usar um `undici.Agent` com `connect: { lookup }` pinando o
 * `ipPinado` — a interface aqui já está pronta pra isso (o IP chega por
 * parâmetro). Por ora a defesa é o re-lookup a cada hop + recusa se QUALQUER IP
 * do host for privado.
 */
export function fetcherImagem(opts: FetcherOpts = {}): Fetcher {
  const doFetch = opts.fetchImpl ?? fetch;

  return async (url, ipPinado, timeoutMs): Promise<RespostaFetch> => {
    void ipPinado; // ver TODO acima: pin real exige undici.Agent custom.
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await doFetch(url, {
        method: "GET",
        redirect: "manual", // o guard segue os 3xx, revalidando cada hop.
        signal: ctrl.signal,
      });

      // 3xx → só devolve o Location (o guard valida e segue). Não lê corpo.
      if (resp.status >= 300 && resp.status < 400) {
        return { status: resp.status, location: resp.headers.get("location") ?? undefined };
      }

      const contentType = resp.headers.get("content-type") ?? undefined;
      const body = resp.body ? await lerComTeto(resp.body) : Buffer.from(await resp.arrayBuffer());
      return { status: resp.status, contentType, body };
    } finally {
      clearTimeout(timer);
    }
  };
}

/** Fetcher de imagem pronto (fetch nativo). */
export const fetcherImagemSeguro: Fetcher = fetcherImagem();

/**
 * Lê um ReadableStream com teto DURO de bytes (anti decompression-bomb / corpo
 * gigante durante o follow). O limite fino (< 600KB) é reaplicado pelo guard; o
 * teto aqui é uma folga de segurança pra não bufferizar megabytes antes de o
 * guard recusar.
 */
const TETO_LEITURA_BYTES = 4 * 1024 * 1024; // 4MB — folga sobre os 600KB do guard.

async function lerComTeto(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > TETO_LEITURA_BYTES) {
          throw new ShopeeError("ssrf_bloqueado", `corpo excedeu teto de leitura ${TETO_LEITURA_BYTES}B`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

// ────────────────────────────────────────────────────────────────────────────
// 4. ResolvedorEncurtado REAL — segue s.shopee.com.br → (shopId, itemId)
// ────────────────────────────────────────────────────────────────────────────

/**
 * `ResolvedorEncurtado` REAL: segue o link encurtado (`s.shopee.com.br/<code>`)
 * MANUALMENTE pelo mesmo guard anti-SSRF, hop a hop, até aterrissar numa URL no
 * formato longo de onde se extrai `(shopId, itemId)`. O ganho real do anti-SSRF
 * aqui é EXIGIR que o destino final resolva pro par esperado (integracao-shopee
 * §Anti-SSRF "exigir que o destino final resolva pro (shopId, itemId)").
 *
 * Reusa o motor de redirects de `buscarThumbnailSegura`? Não: aquele espera uma
 * imagem no fim. Aqui seguimos os 3xx com o MESMO Fetcher (manual, revalidando
 * cada hop) mas o "fim" é uma URL de produto, não bytes. Mantemos o teto de hops
 * e a revalidação host+IP a cada Location.
 *
 * // VALIDAR-E2E: confirmar contra um shortlink real o nº de hops e o formato
 * exato da URL de destino (afiliado `/{user}/{shop}/{item}` vs `/product/...`).
 */
export function resolvedorEncurtadoSeguro(
  dns: DnsResolver = dnsResolverNode,
  fetcher: Fetcher = fetcherImagemSeguro,
  maxHops = 5,
): ResolvedorEncurtado {
  return async (linkCru: string): Promise<ParCanonico | null> => {
    let urlAtual = linkCru;

    for (let hop = 0; hop <= maxHops; hop++) {
      // valida host (allowlist) + protocolo, e PINA o IP revalidando a cada hop.
      const u = validarUrlPublica(urlAtual);
      const ip = await resolverIpSeguro(u.hostname, dns);

      // talvez a URL atual JÁ seja o formato longo (ex.: redirect intermediário
      // que aterrissou num /product/{shop}/{item}).
      const parDireto = extrairParCanonico(urlAtual);
      if (parDireto) return parDireto;

      const resp = await fetcher(urlAtual, ip, 5_000);

      if (resp.status >= 300 && resp.status < 400) {
        if (!resp.location) {
          throw new ShopeeError("ssrf_bloqueado", `3xx sem Location ao seguir encurtado: ${urlAtual}`);
        }
        urlAtual = new URL(resp.location, urlAtual).toString();
        continue;
      }

      // status final (2xx/4xx): a URL ATUAL é o destino — tenta extrair o par.
      return extrairParCanonico(urlAtual);
    }

    throw new ShopeeError("ssrf_bloqueado", `excedeu ${maxHops} hops ao seguir o encurtado`);
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Conveniência: thumbnail real pronta (mesma assinatura do hook central)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Busca a thumbnail com I/O REAL (DNS node + fetch nativo) por trás do guard
 * anti-SSRF. É o que `RealCentral.buscarThumbnail` chama em produção via os
 * hooks `dns`/`fetchImagem` — exposto aqui também como função direta.
 */
export async function buscarThumbnailReal(imagemUrl: string): Promise<ThumbnailSegura> {
  return buscarThumbnailSegura(imagemUrl, { dns: dnsResolverNode, fetch: fetcherImagemSeguro });
}
