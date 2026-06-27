# GROUPS — the canonical group model

A `Group` (`schema.prisma` → `model Group`) is the global, reconciled view of a
WhatsApp group for one account. It carries **two orthogonal lifecycles** that must
never be conflated, plus a single eligibility rule derived from them.

## The two orthogonal cycles

### `membership` — discovery-driven, READ-ONLY (the system owns it)

`GroupMembership` enum: `discovered → active → left` (with `full` / `ineligible`
**reserved** for future capacity/eligibility signals).

It reflects what the WhatsApp transport observes via discovery / real-time hooks —
never the user:

- `discovered` — a chip saw the group but it isn't yet promoted to a send target.
- `active` — at least one chip participates and can send (the reconcile/leave hooks
  promote on (re)join, demote to `left` when the **last** participating chip leaves).
- `left` — no chip covers the group anymore.
- `full`, `ineligible` — reserved (no producer/path sets them yet).

The user has **no** control over `membership`.

### `state` — user-driven (the operator owns it)

`LifecycleState` enum: `active ↔ disabled` (with `archived` **reserved**).

- `active` — normal, live group.
- `disabled` — **INERT**: no WhatsApp pull/push, no membership writes, no sends. The
  operator toggles it via the enable/disable lifecycle. Never hard-delete.
- `archived` — reserved.

The discovery cycle never sets `state`; the user toggle never sets `membership`.

## The canonical eligibility rule (single source of truth)

A group is an **eligible dispatch target** iff the conjunction holds:

```
state === "active"  &&  membership === "active"  &&  enabled === true
```

This rule — and ONLY this rule — decides whether a pending job for the group may be
claimed and sent. It lives in `packages/contracts/src/groups.ts` as:

- `GROUP_ELIGIBLE` — the `{ state, membership, enabled }` literal (spread into a
  Prisma `where`).
- `isGroupEligible(g)` — the in-memory predicate (used by the campaign snapshot
  filter).
- `sqlGroupEligible(alias)` — the raw-SQL fragment, embedded via `Prisma.raw` in the
  queue claim-gate (`reserveNext` / `reserveBlast`) and the assigner `chipLanes`
  query.

Two adjacent predicates are intentionally **different** and do NOT use this rule:

- **Freeze guards** (`isInert` / `isGroupActive`) check only `state` — they gate
  WhatsApp I/O and membership writes, independent of `enabled`/`membership`.
- **Invite-click routing** (`router.ts reserveBestGroup`) is looser: it ACCEPTS
  `membership='discovered'` (`state='active' AND membership NOT IN
  ('full','ineligible','left')`), because a redirected click may land on a
  not-yet-promoted group. It is a separate semantic, documented inline.

## The disable / enable side-effect contract

The single use case is the domain service `makeGroupLifecycle`
(`packages/domain/src/groups/service.ts`):

- **disable(accountId, groupId)** — in one tx: `cancelGroupJobs(..., "group
  disabled")` (terminate the group's pending+unlocked jobs → `not_delivered` +
  durable `cancelled` tombstone; locked/in-flight jobs finish) **then** set
  `state='disabled'`, stamp `disabledAt`.
- **enable(accountId, groupId)** — in one tx: the SAME sweep (a producer fan-out may
  have raced the disable window) **then** set `state='active'`, clear `disabledAt`.
  After commit it fires `resyncGroupOnEnable` **best-effort, fire-and-forget**
  (refresh name/count/members from a live member chip; no live chip → frozen DB
  values stay). Never blocks the state write.

`cancelGroupJobs` also runs in the worker `leaveGroup` hook (reason `"group left"`):
when the last chip leaves a group, its pending jobs are cancelled in the same tx, so
nothing stale fires if it later rejoins.

## Where the module lives (the interface)

| Concern | Location |
| --- | --- |
| PURE rules (eligibility, inert/active, SQL fragment) | `packages/contracts/src/groups.ts` |
| IMPURE ops (cancelGroupJobs) | `packages/domain/src/groups/jobs.ts` |
| Lifecycle service (`makeGroupLifecycle`) | `packages/domain/src/groups/service.ts` |
| Schema | `packages/db/prisma/schema.prisma` → `model Group` |

Consumers MUST call these instead of re-deriving `state`/`membership`/`enabled`
checks. The dependency direction is `contracts ← queue ← domain ← apps`: pure rules
in contracts (everyone imports), impure ops in domain.
