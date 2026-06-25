// FACTORY — builds the REAL Transport (BaileysTransport). REAL-ONLY.
//
// There's no more env selection or fake branch: the product ALWAYS uses real
// Baileys. The factory exists only to assemble the impl from the deps (auth,
// config, lease, echo-guard) — no layer above knows the concrete class
// (one-directional dependency). The `leaseGuard` is the SAME lease as the queue
// (lane_lease / single-owner per number): the runner ties the socket's lifetime
// to the lease; lost → immediate destroy().

import type {
  TransportConfig,
  AuthStore,
  ChipId,
} from "@divulga/contracts";

import { BaileysTransport } from "./baileys.js";
import type { EchoGuard } from "./echo-guard.js";

export interface CreateTransportDeps {
  /** Auth persistence — crypto+PG live OUTSIDE the transport. */
  authStore: AuthStore;
  /** jitter_min/max — received from outside, never invented. */
  config: TransportConfig;
  /** "am I still the owner of the number?" — same lease as the queue. */
  leaseGuard: () => Promise<boolean>;
  /** The number that dispatches. */
  chip_id: ChipId;
  /** Durable echo-guard — `register` is called on send. */
  echoGuard: EchoGuard;
}

/** Transport with the `kind` label exposed (always "baileys"). */
export type LabeledTransport = BaileysTransport;

/** Builds the REAL Transport (Baileys). There is no fake path. */
export function createTransport(
  deps: CreateTransportDeps,
): LabeledTransport {
  return new BaileysTransport({
    authStore: deps.authStore,
    config: deps.config,
    leaseGuard: deps.leaseGuard,
    chip_id: deps.chip_id,
    echoGuard: deps.echoGuard,
  });
}
