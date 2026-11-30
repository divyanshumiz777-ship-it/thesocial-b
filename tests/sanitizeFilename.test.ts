import { describe, it, expect } from "vitest";
import { sanitizeFilename } from "../src/lib/fileUpload.ts";

// The name shown on a sent file. React Native percent-encodes multipart file
// names, and the old allow-list mangled anything but [a-zA-Z0-9._-].
describe("sanitizeFilename", () => {
  it("decodes React Native's percent-encoded names", () => {
    expect(sanitizeFilename("Quarterly%20Report.pdf")).toBe("Quarterly Report.pdf");
  });

  it("keeps readable names, including non-English scripts", () => {
    expect(sanitizeFilename("Résumé (final) – v2.docx")).toBe("Résumé (final) – v2.docx");
    expect(sanitizeFilename("रिपोर्ट.pdf")).toBe("रिपोर्ट.pdf");
  });

  it("drops path parts, even when they arrive encoded", () => {
    expect(sanitizeFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFilename("..%2F..%2Fsecret.txt")).toBe("secret.txt");
    expect(sanitizeFilename("C:\\Users\\me\\notes.txt")).toBe("notes.txt");
  });

  it("replaces control and unsafe characters, and caps the length", () => {
    expect(sanitizeFilename('a<b>c:"d|e?f*\u0007.txt')).toBe("a_b_c__d_e_f__.txt");
    expect(sanitizeFilename("x".repeat(300)).length).toBe(150);
  });

  it("keeps a bad escape as-is and never returns empty", () => {
    expect(sanitizeFilename("100%.pdf")).toBe("100%.pdf");
    expect(sanitizeFilename("   ")).toBe("file");
  });
});
