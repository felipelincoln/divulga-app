// REGRESSION — jobRow's blast_policy null representation.
//
// A policy-less job (quick blast, or a campaign with no window) must be written
// with SQL NULL (`Prisma.DbNull`), NOT the JSON `null` value (`Prisma.JsonNull`).
// reserveBlast's free-pass predicate is `blast_policy IS NULL`; a JSON-null is
// NOT SQL NULL, so writing JsonNull silently made the blast job unclaimable
// (stuck `pending` forever). This locks the correct representation.

import { describe, expect, it } from "vitest";
import { Prisma } from "@divulga/db";
import type { Job } from "@divulga/contracts";

import { jobRow } from "./pipeline.js";

const base: Omit<Job, "blast_policy"> = {
  job_id: "j1" as Job["job_id"],
  account_id: "00000000-0000-0000-0000-000000000001" as Job["account_id"],
  group_id: "g1" as Job["group_id"],
  source: { type: "quick_blast", blast_id: "b1" } as Job["source"],
  batch_id: "b1" as Job["batch_id"],
  rate_key: "rapido:b1" as Job["rate_key"],
  post: { type: "card", text: "oi" } as Job["post"],
};

describe("jobRow — blast_policy null representation", () => {
  it("NO policy → Prisma.DbNull (SQL NULL), never JsonNull", () => {
    const row = jobRow(base as Job, new Date());
    expect(row.blastPolicy).toBe(Prisma.DbNull);
    expect(row.blastPolicy).not.toBe(Prisma.JsonNull);
  });

  it("WITH policy → the policy object is written verbatim", () => {
    const policy = { window: { start: "08:00", end: "23:00" }, week_days: [], interval_sec: 60 };
    const row = jobRow({ ...base, blast_policy: policy } as Job, new Date());
    expect(row.blastPolicy).toEqual(policy);
  });
});
