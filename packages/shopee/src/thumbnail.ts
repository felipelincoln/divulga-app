// THUMBNAIL — composition of the card image (sharp) from the secure image.
//
// Ports the logic from the legacy divulgador (server/src/wa/thumbnail.ts) to the
// monorepo, but WITHOUT creating a new fetch: the source image is downloaded by
// the anti-SSRF fetch that ALREADY exists in `network.ts` (`fetchRealThumbnail` →
// re-encoded JPEG bytes behind the host+IP+bytes+dimension guard). The
// `secureImageUrl` arriving here is already a validated host (cf.shopee.com.br);
// even so we go through the guard — defense in depth, NEVER a raw GET.
//
// `composeThumbnail` returns the final small THUMB (192px) ready for the WhatsApp
// card's `jpegThumbnail`. The real compositing needs network (download) — the
// pure tests cover only the mode/bg parse (parseImageRef).

import sharp from "sharp";

import { fetchRealThumbnail } from "./network.js";

/** Composition mode of the card image. */
export type ThumbnailMode = "original" | "landscape";

const LANDSCAPE_SUFFIX = "#paisagem-1200x630;bg=";

/** Image ref already parsed (separated from the raw URL). */
export interface ParsedImageRef {
  readonly url: string;
  readonly mode: ThumbnailMode;
  readonly bg: string;
}

/**
 * Parses the `previa.imagem` (assembly writes: raw URL for "original", or
 * `<url>#paisagem-1200x630;bg=#rrggbb` for landscape). PURE — no network.
 *  - with the suffix → mode "landscape", bg = what comes after, url = what comes before;
 *  - without the suffix → mode "original", bg defaults to "#ffffff", url = the whole.
 */
export function parseImageRef(ref: string): ParsedImageRef {
  const i = ref.indexOf(LANDSCAPE_SUFFIX);
  if (i === -1) {
    return { url: ref, mode: "original", bg: "#ffffff" };
  }
  const url = ref.slice(0, i);
  const bg = ref.slice(i + LANDSCAPE_SUFFIX.length) || "#ffffff";
  return { url, mode: "landscape", bg };
}

/** #rrggbb → {r,g,b} (defaults to white if invalid), for sharp's background. */
function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const m = /^#?([0-9a-fA-F]{6})$/.exec((hex || "").trim());
  if (!m) return { r: 255, g: 255, b: 255 };
  const n = parseInt(m[1]!, 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

/** Result of the HERO composition: FULL image + 192px thumb + dimensions. */
export interface ComposedHero {
  /** FULL image (landscape 1200×630 or original ≤1080) — JPEG. The one that uploads. */
  readonly image: Buffer;
  /** Small thumb (192px wide) — JPEG, for the card's `jpegThumbnail`. */
  readonly thumb: Buffer;
  /** Width of the full image (sharp.metadata) — goes into `imageMessage.width`. */
  readonly width: number;
  /** Height of the full image (sharp.metadata) — goes into `imageMessage.height`. */
  readonly height: number;
}

/**
 * Composes the card's HERO from the secure image — replicates `composeHero` from
 * the legacy divulgador (server/src/wa/thumbnail.ts). Returns the FULL image (the
 * one the transport UPLOADS to trigger WhatsApp's LARGE hero), the 192px thumb
 * (light preview) and the dimensions (sharp.metadata) — or `null` if fetch/sharp
 * fails (the caller proceeds WITHOUT a hero, never blocks the send).
 *
 *  - downloads the bytes via the anti-SSRF fetch that already exists (network.ts);
 *  - "original": the native image normalized to ≤1080px wide;
 *  - "landscape": the 1:1 product (630×630, contain over `bg`) centered on a
 *    1200×630 canvas of color `bg` — the landscape ratio triggers WhatsApp's hero.
 */
export async function composeHero(
  secureImageUrl: string,
  mode: ThumbnailMode,
  bg: string,
): Promise<ComposedHero | null> {
  try {
    // REUSE the anti-SSRF fetch (host+IP+bytes+dimension) — returns re-encoded JPEG.
    const secure = await fetchRealThumbnail(secureImageUrl);
    const src = secure.jpeg;

    let image: Buffer;
    if (mode === "original") {
      image = await sharp(src).resize({ width: 1080, withoutEnlargement: true }).jpeg().toBuffer();
    } else {
      const color = hexToRgb(bg);
      const square = await sharp(src).resize(630, 630, { fit: "contain", background: color }).toBuffer();
      image = await sharp({ create: { width: 1200, height: 630, channels: 3, background: color } })
        .composite([{ input: square, gravity: "center" }])
        .jpeg()
        .toBuffer();
    }

    const thumb = await sharp(image).resize({ width: 192 }).jpeg().toBuffer();
    const meta = await sharp(image).metadata();
    return { image, thumb, width: meta.width ?? 1200, height: meta.height ?? 630 };
  } catch {
    // fetch/sharp failed → null: the caller logs and proceeds WITHOUT a hero (never blocks).
    return null;
  }
}

/**
 * Composes ONLY the small thumbnail (192px) of the card from the secure image.
 * Reuses `composeHero` (same composition) and returns only the `thumb` — kept for
 * compat with the legacy `jpegThumbnail` path (SMALL preview). The main path today
 * is the large HERO (`composeHero` + upload in the transport).
 */
export async function composeThumbnail(
  secureImageUrl: string,
  mode: ThumbnailMode,
  bg: string,
): Promise<Buffer | null> {
  const hero = await composeHero(secureImageUrl, mode, bg);
  return hero ? hero.thumb : null;
}
