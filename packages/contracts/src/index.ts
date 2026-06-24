// @divulga/contracts — a FONTE ÚNICA de contratos.
//
// Tudo depende deste package: producers (campanha, disparo rápido), fila,
// chips e transporte importam daqui. TS puro + Zod, ZERO I/O.
//
// Mapa dos módulos:
//  - ids        : chaves de identidade branded (id_pedido, conta_id, grupo_id, ...)
//  - enums      : status compartilhados (estado terminal, status por grupo, ...)
//  - post       : o post renderizado (carga opaca do pedido)
//  - origem     : união discriminada {campanha | disparo_rapido}
//  - politica   : rate_key + política de disparo (janela/intervalo)
//  - pedido     : o ENVELOPE DO PEDIDO (contrato dono da arquitetura) + outbox
//  - feedback   : feedback terminal chip↔fila, fila→producer, despacho, cancel
//  - transport  : a interface Transport (hooks crus) + payloads dos hooks

export const PACKAGE_NAME = "@divulga/contracts";

export * from "./ids.js";
export * from "./enums.js";
export * from "./post.js";
export * from "./origem.js";
export * from "./politica.js";
export * from "./pedido.js";
export * from "./feedback.js";
export * from "./transport.js";
