// POST renderizado — a carga opaca que viaja dentro do pedido.
//
// A montagem do post (packages/domain, render hermética) produz este envelope
// 1× por pedido; replay reusa. A fila e os chips o tratam como carga opaca:
// "uma mensagem pronta para um grupo". (montagem-do-post.md; arquitetura.md
// §PAYLOADS-CHAVE "Post renderizado"; 01-data-model.md §7 coluna post)

import { z } from "zod";

// Prévia (link preview) do card — título/descrição/imagem opcionais conforme
// a config de preview da campanha. (montagem-do-post.md §Template/§Card)
export const postPreviaSchema = z.object({
  titulo: z.string().optional(),
  descricao: z.string().optional(),
  // imagem renderizada (paisagem 1200×630) ou a original; URL/ref opaca.
  imagem: z.string().optional(),
});
export type PostPrevia = z.infer<typeof postPreviaSchema>;

// Mídia anexada (disparo rápido com mídia, ou card=mídia). Ref opaca + tipo.
export const postMidiaSchema = z.object({
  tipo: z.enum(["imagem", "video", "documento"]),
  ref: z.string(), // URL/storage-ref/handle opaco — sem I/O aqui
  mimetype: z.string().optional(),
  caption: z.string().optional(),
});
export type PostMidia = z.infer<typeof postMidiaSchema>;

// O envelope renderizado: card (com prévia) ou mídia. (03-api §PAYLOADS:
// "{ tipo: card|midia, texto, midia?, previa? }")
export const postSchema = z.object({
  tipo: z.enum(["card", "midia"]),
  texto: z.string(),
  midia: postMidiaSchema.optional(),
  previa: postPreviaSchema.optional(),
});
export type Post = z.infer<typeof postSchema>;
