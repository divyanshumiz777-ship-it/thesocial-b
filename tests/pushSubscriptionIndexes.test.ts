import { expect, it } from "vitest";
import { PushSubscription } from "../src/models/PushSubscription.ts";

// Missing browser endpoints on native devices otherwise collide at (user, null).
it("scopes each unique subscription index to devices with that identifier", () => {
  const unique = PushSubscription.schema.indexes().filter(([, options]) => options.unique);
  expect(unique).toHaveLength(2);
  for (const identifier of ["endpoint", "fcmToken"]) {
    expect(unique).toContainEqual([
      { user: 1, [identifier]: 1 },
      expect.objectContaining({ partialFilterExpression: { [identifier]: { $exists: true } } }),
    ]);
  }
});
