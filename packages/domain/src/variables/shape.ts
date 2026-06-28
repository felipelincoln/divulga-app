// VARIABLES — PURE shape helpers (no DB/I/O). Maps the variable_v2 Prisma row → the wire
// item and → the contracts VariableConfig (for the pure draw rules). No coercion today
// (values is text[]); the mapper is the stable wire boundary, mirroring inventory/coupons.

import type { VariableConfig } from "@divulga/contracts";

/** The variable_v2 row fields the mappers consume (structural — Prisma model row). */
export interface VariableRow {
  id: string;
  name: string;
  values: string[];
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** The wire item (API → web later). */
export interface VariableItem {
  id: string;
  name: string;
  values: string[];
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export function rowToVariable(row: VariableRow): VariableItem {
  return {
    id: row.id,
    name: row.name,
    values: row.values,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Maps a row → the pure VariableConfig the contracts draw operates on. */
export function rowToConfig(row: VariableRow): VariableConfig {
  return { name: row.name, values: row.values };
}
