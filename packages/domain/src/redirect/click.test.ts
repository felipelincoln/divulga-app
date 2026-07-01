// REDIRECT — click-logic tests. PURE: they call the handlers with in-memory
// fakes, without standing up Fastify or touching Postgres.
//
// Coverage:
//  - product: click (by slug) records 1 event + 302 to the real destination
//  - product: slug with no wrapper → 404 (and does NOT record an event)
//  - product: APPEND-ONLY — 2 clicks = 2 events (never dedups)
//  - invite: records the capture + 302 to the chosen group's invite
//  - invite: no eligible group → no_eligible_group event + 302 wait page
//  - invite: nonexistent link → 404

import { describe, expect, it } from "vitest";

import {
  registerProductClick,
  registerInviteClick,
  inviteUrl,
  type ProductClickDeps,
  type InviteClickDeps,
} from "./click.js";
import type {
  ClickPort,
  InvitePort,
  ProductClickEvent,
  InviteClickEvent,
  WrapperPort,
  ResolvedWrapper,
  ResolvedInvite,
  ResolvedInviteLink,
} from "./types.js";

const ACCOUNT = "conta-1";
const BATCH = "batch-abc";
const GROUP = "grupo-xyz";
const SLUG = "aB3kZ9pQx"; // short slug of the /r/:slug route
const T0 = new Date("2026-06-24T12:00:00.000Z");

// ─── in-memory fakes ───

/** slug → resolved wrapper map (public resolution is by slug = id). */
function fakeWrappers(bySlug: Record<string, ResolvedWrapper>): WrapperPort {
  return {
    async resolve(slug) {
      return bySlug[slug] ?? null;
    },
  };
}

function fakeClicks(): ClickPort & { events: ProductClickEvent[] } {
  const events: ProductClickEvent[] = [];
  return {
    events,
    async saveProduct(ev) {
      // APPEND-ONLY: always push, never updates/dedups.
      events.push(ev);
    },
  };
}

function fakeInvites(opts: {
  link?: ResolvedInviteLink | null;
  invite?: ResolvedInvite | null;
}): InvitePort & { events: InviteClickEvent[] } {
  const events: InviteClickEvent[] = [];
  return {
    events,
    async resolveLink() {
      return opts.link === undefined ? null : opts.link;
    },
    async chooseInvite() {
      return opts.invite ?? null;
    },
    async saveCapture(ev) {
      events.push(ev);
    },
  };
}

const wrapperRow: ResolvedWrapper = {
  accountId: ACCOUNT,
  batchId: BATCH,
  groupId: GROUP,
  canonicalProductId: "prod-1",
  destination: "https://shopee.com.br/product/123/456",
};

function productDeps(over?: Partial<ProductClickDeps>): {
  deps: ProductClickDeps;
  clicks: ReturnType<typeof fakeClicks>;
} {
  const clicks = fakeClicks();
  const deps: ProductClickDeps = {
    wrappers: fakeWrappers({ [SLUG]: wrapperRow }),
    clicks,
    now: () => T0,
    ...over,
  };
  return { deps, clicks };
}

// ───────────────────────────── PRODUTO ─────────────────────────────

describe("registerProductClick", () => {
  it("valid click (by slug) records 1 event and 302 to the real destination", async () => {
    const { deps, clicks } = productDeps();

    const r = await registerProductClick(deps, {
      slug: SLUG,
      uaHash: "ua#1",
      ipHash: "ip#1",
    });

    expect(r).toEqual({ type: "redirect", location: wrapperRow.destination });
    expect(clicks.events).toHaveLength(1);
    // attribution uses the (batch,group) pair of the wrapper resolved by the slug ITSELF.
    expect(clicks.events[0]).toMatchObject({
      accountId: ACCOUNT,
      batchId: BATCH,
      groupId: GROUP,
      ts: T0,
      uaHash: "ua#1",
      ipHash: "ip#1",
    });
  });

  it("nonexistent/forged slug → 404 and does NOT record an event", async () => {
    const { deps, clicks } = productDeps();

    const r = await registerProductClick(deps, { slug: "naoExiste9" });

    expect(r).toEqual({ type: "not_found" });
    expect(clicks.events).toHaveLength(0);
  });

  it("APPEND-ONLY: 2 clicks on the same slug = 2 events", async () => {
    const { deps, clicks } = productDeps();
    const params = { slug: SLUG };

    await registerProductClick(deps, params);
    await registerProductClick(deps, params);

    expect(clicks.events).toHaveLength(2);
    // same pair on both rows (no dedup)
    expect(clicks.events.map((e) => `${e.batchId}/${e.groupId}`)).toEqual([
      `${BATCH}/${GROUP}`,
      `${BATCH}/${GROUP}`,
    ]);
  });

  it("missing ua/ip become null (not undefined)", async () => {
    const { deps, clicks } = productDeps();
    await registerProductClick(deps, { slug: SLUG });
    expect(clicks.events[0]).toMatchObject({ uaHash: null, ipHash: null });
  });
});

// ───────────────────────────── CONVITE ─────────────────────────────

const linkRow: ResolvedInviteLink = {
  accountId: ACCOUNT,
  inviteLinkId: "link-promo",
  sourceLabel: "insta",
};

describe("registerInviteClick", () => {
  it("records the capture and 302 to the chosen group's invite", async () => {
    const invites = fakeInvites({
      link: linkRow,
      invite: { groupId: "g-9", inviteCode: "ABCdef123" },
    });
    const deps: InviteClickDeps = {
      invites,
      waitPage: "https://divulga.app/espera",
      now: () => T0,
    };

    const r = await registerInviteClick(deps, {
      inviteLinkId: "link-promo",
      source: "tiktok",
    });

    expect(r).toEqual({
      type: "redirect",
      location: inviteUrl("ABCdef123"),
    });
    expect(invites.events).toHaveLength(1);
    expect(invites.events[0]).toMatchObject({
      accountId: ACCOUNT,
      inviteLinkId: "link-promo",
      sourceLabel: "tiktok", // path source overrides the link's label
      ts: T0,
      routedToGroupId: "g-9",
      noEligibleGroup: false,
    });
  });

  it("uses the link's default label when the path source is missing", async () => {
    const invites = fakeInvites({
      link: linkRow,
      invite: { groupId: "g-9", inviteCode: "X" },
    });
    const deps: InviteClickDeps = {
      invites,
      waitPage: "https://divulga.app/espera",
      now: () => T0,
    };

    await registerInviteClick(deps, { inviteLinkId: "link-promo" });
    expect(invites.events[0]).toMatchObject({ sourceLabel: "insta" });
  });

  it("no eligible group → no_eligible_group event + 302 wait page", async () => {
    const invites = fakeInvites({ link: linkRow, invite: null });
    const deps: InviteClickDeps = {
      invites,
      waitPage: "https://divulga.app/espera",
      now: () => T0,
    };

    const r = await registerInviteClick(deps, {
      inviteLinkId: "link-promo",
      source: "fb",
    });

    expect(r).toEqual({ type: "espera", location: "https://divulga.app/espera" });
    expect(invites.events).toHaveLength(1);
    expect(invites.events[0]).toMatchObject({
      routedToGroupId: null,
      noEligibleGroup: true,
      sourceLabel: "fb",
    });
  });

  it("nonexistent link → 404 and does NOT record a capture", async () => {
    const invites = fakeInvites({ link: null });
    const deps: InviteClickDeps = {
      invites,
      waitPage: "https://divulga.app/espera",
      now: () => T0,
    };

    const r = await registerInviteClick(deps, { inviteLinkId: "sumiu" });

    expect(r).toEqual({ type: "not_found" });
    expect(invites.events).toHaveLength(0);
  });

  it("APPEND-ONLY: 2 invite clicks = 2 events", async () => {
    const invites = fakeInvites({
      link: linkRow,
      invite: { groupId: "g-9", inviteCode: "X" },
    });
    const deps: InviteClickDeps = {
      invites,
      waitPage: "https://divulga.app/espera",
      now: () => T0,
    };
    await registerInviteClick(deps, { inviteLinkId: "link-promo" });
    await registerInviteClick(deps, { inviteLinkId: "link-promo" });
    expect(invites.events).toHaveLength(2);
  });
});
