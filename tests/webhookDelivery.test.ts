import { describe, expect, it } from "vitest";
import { isBlockedAddress, postToWebhook, webhookUrlError } from "../src/lib/webhookDelivery.ts";

describe("webhook SSRF guards", () => {
  it("blocks private, loopback, link-local and metadata addresses", () => {
    for (const ip of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.5",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "::",
      "fd00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
    ]) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
  });

  it("allows public addresses", () => {
    for (const ip of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
      expect(isBlockedAddress(ip), ip).toBe(false);
    }
  });

  it("validates webhook URLs", () => {
    expect(webhookUrlError("https://discord.com/api/webhooks/1/abc")).toBeNull();
    expect(webhookUrlError("http://discord.com/api/webhooks/1/abc")).toMatch(/https/);
    expect(webhookUrlError("https://127.0.0.1/hook")).not.toBeNull();
    expect(webhookUrlError("https://[::1]/hook")).not.toBeNull();
    expect(webhookUrlError("https://169.254.169.254/latest/meta-data")).not.toBeNull();
    expect(webhookUrlError("https://localhost/hook")).not.toBeNull();
    expect(webhookUrlError("https://user:pw@example.com/hook")).not.toBeNull();
    expect(webhookUrlError("https://example.com:8443/hook")).not.toBeNull();
    expect(webhookUrlError("not a url")).not.toBeNull();
    expect(webhookUrlError(42)).not.toBeNull();
  });

  it("refuses to deliver to a blocked destination without making a request", async () => {
    await expect(postToWebhook("https://127.0.0.1/hook", { a: 1 })).resolves.toMatchObject({
      status: "error",
    });
    await expect(postToWebhook("http://example.com/hook", { a: 1 })).resolves.toMatchObject({
      status: "error",
    });
  });
});
