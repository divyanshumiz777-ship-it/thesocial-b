import { it, expect } from "vitest";
import { canQuote } from "../src/lib/replyScope.ts";

for (const field of ["groupId", "conversationId"] as const) {
  it(`only broadcasts visible quotes in their own ${field}`, () => {
    const original = { [field]: "current" };
    const allowed = (value: Parameters<typeof canQuote>[0]) => canQuote(value, field, "current", "me");
    expect(allowed(original)).toBe(true);
    expect(allowed(null)).toBe(false);
    expect(allowed({ [field]: "elsewhere" })).toBe(false);
    expect(allowed({ ...original, deletedForEveryone: true })).toBe(false);
    expect(allowed({ ...original, deletedFor: ["me"] })).toBe(false);
  });
}
