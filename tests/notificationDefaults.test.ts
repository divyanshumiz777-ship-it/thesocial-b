import { expect, it } from "vitest";
import { LARGE_SERVER_MEMBERS, effectiveServerLevel } from "../src/packages/shared/notificationDefaults.ts";

it("big servers default to mentions-only, but a choice for the server always wins", () => {
  const big = LARGE_SERVER_MEMBERS + 1;
  expect(effectiveServerLevel(undefined, undefined, LARGE_SERVER_MEMBERS)).toBe("all");
  expect(effectiveServerLevel(undefined, undefined, big)).toBe("mentions");
  expect(effectiveServerLevel(undefined, "all", big)).toBe("mentions");
  expect(effectiveServerLevel(undefined, "none", big)).toBe("none");
  expect(effectiveServerLevel(undefined, "mentions", 3)).toBe("mentions");
  expect(effectiveServerLevel("all", "none", big)).toBe("all");
  expect(effectiveServerLevel("none", "all", 3)).toBe("none");
  expect(effectiveServerLevel(undefined, "all", undefined)).toBe("all");
});
