// THUMBNAIL — composição da imagem do card (sharp) a partir da imagem segura.
//
// Porta a lógica do divulgador legado (server/src/wa/thumbnail.ts) para o
// monorepo, mas SEM criar fetch novo: a imagem-fonte é baixada pelo fetch
// anti-SSRF que JÁ existe em `rede.ts` (`buscarThumbnailReal` → bytes JPEG
// re-encodados por trás do guard host+IP+bytes+dimensão). A `imagemSeguraUrl`
// que chega aqui já é um host validado (cf.shopee.com.br); ainda assim passamos
// pelo guard — defesa em profundidade, NUNCA um GET cru.
//
// `comporThumbnail` devolve a THUMB final pequena (192px) pronta para o
// `jpegThumbnail` do card do WhatsApp. O compositing real precisa de rede
// (download) — os testes puros cobrem só o parse de modo/bg (parsearRefImagem).

import sharp from "sharp";

import { buscarThumbnailReal } from "./rede.js";

/** Modo de composição da imagem do card. */
export type ModoThumbnail = "original" | "paisagem";

const SUFIXO_PAISAGEM = "#paisagem-1200x630;bg=";

/** Ref de imagem já parseada (separada da URL crua). */
export interface RefImagemParseada {
  readonly url: string;
  readonly mode: ModoThumbnail;
  readonly bg: string;
}

/**
 * Parseia a `previa.imagem` (montagem grava: URL crua p/ "original", ou
 * `<url>#paisagem-1200x630;bg=#rrggbb` p/ paisagem). PURO — sem rede.
 *  - com o sufixo → mode "paisagem", bg = o que vem depois, url = o que vem antes;
 *  - sem o sufixo → mode "original", bg default "#ffffff", url = o todo.
 */
export function parsearRefImagem(ref: string): RefImagemParseada {
  const i = ref.indexOf(SUFIXO_PAISAGEM);
  if (i === -1) {
    return { url: ref, mode: "original", bg: "#ffffff" };
  }
  const url = ref.slice(0, i);
  const bg = ref.slice(i + SUFIXO_PAISAGEM.length) || "#ffffff";
  return { url, mode: "paisagem", bg };
}

/** #rrggbb → {r,g,b} (default branco se inválido), p/ o background do sharp. */
function hexParaRgb(hex: string): { r: number; g: number; b: number } {
  const m = /^#?([0-9a-fA-F]{6})$/.exec((hex || "").trim());
  if (!m) return { r: 255, g: 255, b: 255 };
  const n = parseInt(m[1]!, 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

/**
 * Compõe a thumbnail do card a partir da imagem segura:
 *  - baixa os bytes da imagem pelo fetch anti-SSRF que já existe (rede.ts);
 *  - "original": a imagem nativa normalizada a ≤1080px de largura;
 *  - "paisagem": o produto 1:1 (630×630, contain sobre `bg`) centrado num
 *    canvas 1200×630 da cor `bg` — razão paisagem dispara o hero do WhatsApp;
 *  - SEMPRE re-encoda numa thumb pequena (192px de largura, JPEG) p/ o card.
 *
 * Devolve o Buffer da thumb final, ou `null` se o fetch/sharp falhar (o caller
 * decide seguir sem imagem — nunca bloquear o envio).
 */
export async function comporThumbnail(
  imagemSeguraUrl: string,
  mode: ModoThumbnail,
  bg: string,
): Promise<Buffer | null> {
  try {
    // REUSE do fetch anti-SSRF (host+IP+bytes+dimensão) — devolve JPEG re-encodado.
    const segura = await buscarThumbnailReal(imagemSeguraUrl);
    const src = segura.jpeg;

    let image: Buffer;
    if (mode === "original") {
      image = await sharp(src).resize({ width: 1080, withoutEnlargement: true }).jpeg().toBuffer();
    } else {
      const color = hexParaRgb(bg);
      const square = await sharp(src).resize(630, 630, { fit: "contain", background: color }).toBuffer();
      image = await sharp({ create: { width: 1200, height: 630, channels: 3, background: color } })
        .composite([{ input: square, gravity: "center" }])
        .jpeg()
        .toBuffer();
    }

    // Thumb final pequena (192px) — é o que o `jpegThumbnail` do card carrega.
    return await sharp(image).resize({ width: 192 }).jpeg().toBuffer();
  } catch {
    // fetch/sharp falhou → null: o caller loga e segue SEM imagem (nunca bloqueia).
    return null;
  }
}
