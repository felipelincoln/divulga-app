// POST renderizado — a carga opaca que viaja dentro do pedido.
//
// A montagem do post (packages/domain, render hermética) produz este envelope
// 1× por pedido; replay reusa. A fila e os chips o tratam como carga opaca:
// "uma mensagem pronta para um grupo". (montagem-do-post.md; arquitetura.md
// §PAYLOADS-CHAVE "Post renderizado"; 01-data-model.md §7 coluna post)

import { z } from "zod";

// Prévia (link preview) do card — título/descrição/imagem opcionais conforme
// a config de preview da campanha. (montagem-do-post.md §Template/§Card)
export const postPreviewSchema = z.object({
  title: z.string().optional(),
  description: z.string().optional(),
  // imagem renderizada (paisagem 1200×630) ou a original; URL/ref opaca.
  image: z.string().optional(),
});
export type PostPreview = z.infer<typeof postPreviewSchema>;

// Mídia anexada (disparo rápido com mídia, ou card=mídia). Ref opaca + tipo.
export const postMediaSchema = z.object({
  type: z.enum(["imagem", "video", "documento"]),
  ref: z.string(), // URL/storage-ref/handle opaco — sem I/O aqui
  mimetype: z.string().optional(),
  caption: z.string().optional(),
});
export type PostMedia = z.infer<typeof postMediaSchema>;

// O envelope renderizado: card (com prévia) ou mídia. (03-api §PAYLOADS:
// "{ tipo: card|midia, texto, midia?, previa? }")
export const postSchema = z.object({
  type: z.enum(["card", "midia"]),
  text: z.string(),
  media: postMediaSchema.optional(),
  preview: postPreviewSchema.optional(),
});
export type Post = z.infer<typeof postSchema>;
