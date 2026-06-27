// Canonical GROUP rules — the SINGLE source of truth. Consumers MUST call these
// instead of re-deriving state/membership/enabled checks.
//
// A Group carries TWO orthogonal cycles (see packages/db/GROUPS.md):
//   - membership (GroupMembership, discovery-driven, read-only):
//       discovered → active → left   (full / ineligible reserved)
//   - state      (LifecycleState, user-driven):
//       active ↔ disabled             (archived reserved)
// The dispatch-target rule is the CONJUNCTION of both + the `enabled` flag.

// Eligible to be a dispatch TARGET = active state + active membership + enabled.
export const GROUP_ELIGIBLE = { state: "active", membership: "active", enabled: true } as const;

export function isGroupEligible(g: { state: string; membership: string; enabled: boolean }): boolean {
  return g.state === "active" && g.membership === "active" && g.enabled;
}

// A group is INERT/frozen (no WhatsApp pull/push, no membership writes) unless active.
export function isInert(state: string): boolean { return state !== "active"; }
export function isGroupActive(state: string): boolean { return state === "active"; }

// Raw-SQL fragment for the queue claim-gate + the assigner chipLanes query.
// alias = the "group" table alias. NOT user input → safe to embed via Prisma.raw.
export function sqlGroupEligible(alias = "g"): string {
  return `${alias}.state = 'active' AND ${alias}.membership = 'active' AND ${alias}.enabled = true`;
}
