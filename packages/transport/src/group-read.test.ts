// A17 — group reads of the invite router. The core is PURE
// (derivarSouAdmin / classificarErroConvite): testable without a Baileys socket.

import { describe, expect, it } from "vitest";

import {
  deriveAmAdmin,
  classifyInviteError,
  type AdminParticipant,
} from "./baileys.js";

// sameUser fake: compares the "user" before the @ (ignores the device suffix).
const sameUser = (a: string, b: string): boolean =>
  a.split(/[:@]/)[0] === b.split(/[:@]/)[0];

const participants: AdminParticipant[] = [
  { id: "5511999@s.whatsapp.net", admin: "superadmin" },
  { id: "5511888@s.whatsapp.net", admin: "admin" },
  { id: "5511777@s.whatsapp.net", admin: null },
];

describe("deriveAmAdmin", () => {
  it("superadmin → true", () => {
    expect(deriveAmAdmin(participants, "5511999:3@s.whatsapp.net", sameUser)).toBe(
      true,
    );
  });
  it("admin → true", () => {
    expect(deriveAmAdmin(participants, "5511888@s.whatsapp.net", sameUser)).toBe(
      true,
    );
  });
  it("regular member (admin null) → false", () => {
    expect(deriveAmAdmin(participants, "5511777@s.whatsapp.net", sameUser)).toBe(
      false,
    );
  });
  it("number is not in the group → false", () => {
    expect(deriveAmAdmin(participants, "5511000@s.whatsapp.net", sameUser)).toBe(
      false,
    );
  });
  it("myId absent → false (nothing to match)", () => {
    expect(deriveAmAdmin(participants, undefined, sameUser)).toBe(false);
  });
});

describe("classifyInviteError", () => {
  it("not-authorized → NotAdmin (chip doesn't qualify)", () => {
    expect(classifyInviteError("not-authorized")).toBe("NotAdmin");
  });
  it("forbidden/403 → NotAdmin", () => {
    expect(classifyInviteError("Request failed: 403 forbidden")).toBe("NotAdmin");
  });
  it("generic error → ReadFailed", () => {
    expect(classifyInviteError("connection closed")).toBe("ReadFailed");
  });
});
