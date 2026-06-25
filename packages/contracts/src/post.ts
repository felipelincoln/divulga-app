// Rendered POST — the opaque payload that travels inside the job.
//
// Post assembly (packages/domain, hermetic render) produces this envelope once
// per job; replay reuses it. The queue and the chips treat it as opaque payload:
// "a message ready for a group". (montagem-do-post.md; arquitetura.md
// §PAYLOADS-CHAVE "Post renderizado"; 01-data-model.md §7 post column)

import { z } from "zod";

// Card preview (link preview) — title/description/image optional per the
// campaign's preview config. (montagem-do-post.md §Template/§Card)
export const postPreviewSchema = z.object({
  title: z.string().optional(),
  description: z.string().optional(),
  // rendered image (landscape 1200×630) or the original; opaque URL/ref.
  image: z.string().optional(),
});
export type PostPreview = z.infer<typeof postPreviewSchema>;

// Attached media (quick blast with media, or card=media). Opaque ref + type.
export const postMediaSchema = z.object({
  type: z.enum(["imagem", "video", "document"]),
  ref: z.string(), // opaque URL/storage-ref/handle — no I/O here
  mimetype: z.string().optional(),
  caption: z.string().optional(),
});
export type PostMedia = z.infer<typeof postMediaSchema>;

// The rendered envelope: card (with preview) or media. (03-api §PAYLOADS:
// "{ tipo: card|midia, texto, midia?, previa? }")
export const postSchema = z.object({
  type: z.enum(["card", "media"]),
  text: z.string(),
  media: postMediaSchema.optional(),
  preview: postPreviewSchema.optional(),
});
export type Post = z.infer<typeof postSchema>;
