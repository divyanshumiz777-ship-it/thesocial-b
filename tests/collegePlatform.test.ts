import { describe, it, expect } from "vitest";
import { ageOn, isAdult, parseDob } from "../src/lib/age.ts";
import { decryptString, emailHash, encryptString, pairHash, sameHex } from "../src/lib/platformCrypto.ts";
import { evaluateEligibility, nextStateOnAllow, MEDIA_MIN_MESSAGES } from "../src/lib/crush/matchMedia.ts";
import { eventPhase, validateEventWindow } from "../src/lib/crush/crushEvents.ts";
import { normalizeInterests } from "../src/controllers/collegeController.ts";
import { sideOf } from "../src/lib/openChat/openChatSocket.ts";
import { recentTtlSeconds } from "../src/lib/openChat/openKeys.ts";
import { addDays, crushMode, dailyRound, localDayKey, parseDailyWindow } from "../src/lib/crush/crushSchedule.ts";

describe("age", () => {
  const now = new Date("2026-12-11T12:00:00Z");
  it("counts whole years and the birthday itself", () => {
    expect(ageOn(new Date("2008-12-11T00:00:00Z"), now)).toBe(18);
    expect(ageOn(new Date("2008-12-12T00:00:00Z"), now)).toBe(17);
    expect(isAdult(new Date("2008-12-11T00:00:00Z"), now)).toBe(true);
    expect(isAdult(new Date("2008-12-12T00:00:00Z"), now)).toBe(false);
    expect(isAdult(undefined, now)).toBe(false);
  });
  it("parses only real YYYY-MM-DD dates in the past", () => {
    expect(parseDob("2000-02-29", now)?.toISOString()).toBe("2000-02-29T00:00:00.000Z");
    expect(parseDob("2001-02-29", now)).toBeNull();
    expect(parseDob("2030-01-01", now)).toBeNull();
    expect(parseDob("1800-01-01", now)).toBeNull();
    expect(parseDob("01/02/2000", now)).toBeNull();
    expect(parseDob(20000101 as unknown, now)).toBeNull();
  });
});

describe("platform crypto", () => {
  it("hashes emails case-insensitively and deterministically", () => {
    expect(emailHash("2021071042@MMMUT.ac.in ")).toBe(emailHash("2021071042@mmmut.ac.in"));
    expect(emailHash("a@x.in")).not.toBe(emailHash("b@x.in"));
  });
  it("pairHash is directional, so a reverse lookup finds the mutual pick", () => {
    const ab = pairHash("a@x.in", "b@x.in");
    const ba = pairHash("b@x.in", "a@x.in");
    expect(ab).not.toBe(ba);
    expect(pairHash("A@X.in", "b@x.IN")).toBe(ab);
  });
  it("round-trips AES-GCM and rejects tampering", () => {
    const enc = encryptString("2021071042@mmmut.ac.in");
    expect(enc).not.toContain("mmmut");
    expect(decryptString(enc)).toBe("2021071042@mmmut.ac.in");
    expect(encryptString("x")).not.toBe(encryptString("x")); // random IV
    const parts = enc.split(".");
    parts[3] = parts[3].slice(0, -2) + (parts[3].endsWith("A") ? "BB" : "AA");
    expect(() => decryptString(parts.join("."))).toThrow();
  });
  it("compares digests in constant time", () => {
    const h = emailHash("a@x.in");
    expect(sameHex(h, h)).toBe(true);
    expect(sameHex(h, emailHash("b@x.in"))).toBe(false);
    expect(sameHex(h, "")).toBe(false);
  });
});

describe("matched-chat media rules", () => {
  const now = new Date("2026-12-11T12:00:00Z");
  const ids = ["a", "b"];
  const day = 24 * 60 * 60 * 1000;
  it("needs 20 qualifying messages each, 24 h, and no open report", () => {
    const ok = { a: MEDIA_MIN_MESSAGES, b: MEDIA_MIN_MESSAGES };
    const old = new Date(now.getTime() - day - 1);
    expect(evaluateEligibility({ participantIds: ids, messageCounts: ok, matchedAt: old, openReport: false, now }).eligible).toBe(true);
    expect(evaluateEligibility({ participantIds: ids, messageCounts: { a: 20, b: 19 }, matchedAt: old, openReport: false, now }).eligible).toBe(false);
    expect(evaluateEligibility({ participantIds: ids, messageCounts: ok, matchedAt: old, openReport: true, now }).eligible).toBe(false);
    const fresh = evaluateEligibility({ participantIds: ids, messageCounts: ok, matchedAt: new Date(now.getTime() - 1000), openReport: false, now });
    expect(fresh.eligible).toBe(false);
    expect(fresh.msUntilAgeOk).toBeGreaterThan(day - 2000);
  });
  it("moves eligible → requested → both_agreed, and never unlocks while ineligible", () => {
    expect(nextStateOnAllow("locked", [], "a", false)).toBeNull();
    const r1 = nextStateOnAllow("eligible", [], "a", true)!;
    expect(r1).toEqual({ state: "requested", allowedBy: ["a"] });
    expect(nextStateOnAllow("requested", ["a"], "a", true)).toEqual({ state: "requested", allowedBy: ["a"] });
    expect(nextStateOnAllow("requested", ["a"], "b", true)).toEqual({ state: "both_agreed", allowedBy: ["a", "b"] });
    // After a revoke, consent starts over.
    expect(nextStateOnAllow("revoked", ["a", "b"], "a", true)).toEqual({ state: "requested", allowedBy: ["a"] });
  });
});

describe("crush event phases", () => {
  const ev = {
    opensAt: new Date("2027-02-07T00:00:00Z"),
    locksAt: new Date("2027-02-14T00:00:00Z"),
    revealAt: new Date("2027-02-14T12:00:00Z"),
    status: "scheduled" as const,
  };
  it("is upcoming, open, then locked until revealed", () => {
    expect(eventPhase(ev, new Date("2027-02-06T23:59:59Z"))).toBe("upcoming");
    expect(eventPhase(ev, new Date("2027-02-07T00:00:00Z"))).toBe("open");
    expect(eventPhase(ev, new Date("2027-02-14T00:00:00Z"))).toBe("locked");
    expect(eventPhase({ ...ev, status: "revealed" }, new Date("2027-02-14T13:00:00Z"))).toBe("revealed");
  });
  it("validates the window order", () => {
    expect(validateEventWindow(ev.opensAt, ev.locksAt, ev.revealAt)).toBeNull();
    expect(validateEventWindow(ev.locksAt, ev.opensAt, ev.revealAt)).not.toBeNull();
    expect(validateEventWindow(ev.opensAt, ev.locksAt, ev.opensAt)).not.toBeNull();
  });
});

describe("interests and session sides", () => {
  it("normalizes interest tags", () => {
    expect(normalizeInterests(["Music", "#coding", "board games", "music"])).toEqual(["music", "coding", "board-games"]);
    expect(normalizeInterests(["ok", "<script>"])).toBeNull();
    expect(normalizeInterests(new Array(9).fill(0).map((_, i) => `t${i}`))).toBeNull();
    expect(normalizeInterests("music")).toBeNull();
  });
  it("accepts session events only from the exact socket in the session", () => {
    const s = { userA: "u1", userB: "u2", socketA: "s1", socketB: "s2" };
    expect(sideOf(s, "u1", "s1")).toBe("A");
    expect(sideOf(s, "u2", "s2")).toBe("B");
    expect(sideOf(s, "u1", "s2")).toBeNull(); // right user, another tab
    expect(sideOf(s, "u3", "s1")).toBeNull();
  });
});

describe("daily crush schedule", () => {
  const IST = "Asia/Kolkata";
  it("defaults to 19:00-20:00 and daily mode", () => {
    expect(parseDailyWindow(undefined)).toEqual({ startMin: 19 * 60, endMin: 20 * 60 });
    const prev = process.env.CRUSH_MODE;
    delete process.env.CRUSH_MODE;
    expect(crushMode()).toBe("daily");
    process.env.CRUSH_MODE = "event";
    expect(crushMode()).toBe("event");
    if (prev === undefined) delete process.env.CRUSH_MODE;
    else process.env.CRUSH_MODE = prev;
  });
  it("accepts the all-day window and rejects bad ones", () => {
    expect(parseDailyWindow("00:00-24:00")).toEqual({ startMin: 0, endMin: 1440 });
    for (const bad of ["20:00-19:00", "19:00", "7pm-8pm", "19:00-24:30", "19:60-20:00", "24:00-24:00"]) {
      expect(parseDailyWindow(bad)).toEqual({ startMin: 1140, endMin: 1200 });
    }
  });
  it("puts the 7-8 pm window at the right UTC instants in IST", () => {
    const r = dailyRound("2026-12-11", IST, parseDailyWindow("19:00-20:00"));
    expect(r.opensAt.toISOString()).toBe("2026-12-11T13:30:00.000Z");
    expect(r.locksAt.toISOString()).toBe("2026-12-11T14:30:00.000Z");
    expect(r.revealAt.toISOString()).toBe(r.locksAt.toISOString());
  });
  it("all-day window runs local midnight to midnight", () => {
    const r = dailyRound("2026-12-11", IST, parseDailyWindow("00:00-24:00"));
    expect(r.opensAt.toISOString()).toBe("2026-12-10T18:30:00.000Z");
    expect(r.locksAt.toISOString()).toBe("2026-12-11T18:30:00.000Z");
  });
  it("uses the local calendar day, not UTC's", () => {
    expect(localDayKey(new Date("2026-12-11T18:29:59Z"), IST)).toBe("2026-12-11");
    expect(localDayKey(new Date("2026-12-11T18:30:00Z"), IST)).toBe("2026-12-12");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
  });
  it("handles DST zones", () => {
    // New York, spring-forward day: 19:00 EDT = 23:00Z.
    const r = dailyRound("2027-03-14", "America/New_York", parseDailyWindow("19:00-20:00"));
    expect(r.opensAt.toISOString()).toBe("2027-03-14T23:00:00.000Z");
  });
});

describe("open chat recent-partner cooldown", () => {
  it("defaults to 1 hour, accepts 0 (off) and integers, ignores junk", () => {
    const prev = process.env.OPEN_RECENT_TTL_S;
    const at = (v: string | undefined) => {
      if (v === undefined) delete process.env.OPEN_RECENT_TTL_S;
      else process.env.OPEN_RECENT_TTL_S = v;
      return recentTtlSeconds();
    };
    expect(at(undefined)).toBe(3600);
    expect(at("0")).toBe(0);
    expect(at("120")).toBe(120);
    expect(at("-5")).toBe(3600);
    expect(at("abc")).toBe(3600);
    expect(at("1.5")).toBe(3600);
    if (prev === undefined) delete process.env.OPEN_RECENT_TTL_S;
    else process.env.OPEN_RECENT_TTL_S = prev;
  });
});
