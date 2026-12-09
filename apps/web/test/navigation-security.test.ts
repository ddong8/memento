import { describe, expect, it } from "vitest";
import { isTrustedMessageOrigin, resolveSafeInternalUrl } from "../src/lib/navigation-security";

describe("navigation-security", () => {
  const ORIGIN = "https://mem.ihasy.com";

  describe("isTrustedMessageOrigin", () => {
    it("allows same-origin messages in both web and native bridge contexts", () => {
      expect(isTrustedMessageOrigin(ORIGIN, ORIGIN, false)).toBe(true);
      expect(isTrustedMessageOrigin(ORIGIN, ORIGIN, true)).toBe(true);
    });

    it("rejects unknown external origins even inside native bridges", () => {
      expect(isTrustedMessageOrigin("https://evil.example", ORIGIN, false)).toBe(false);
      expect(isTrustedMessageOrigin("https://evil.example", ORIGIN, true)).toBe(false);
      expect(isTrustedMessageOrigin("http://mem.ihasy.com", ORIGIN, true)).toBe(false);
    });

    it("rejects empty/opaque/file origins in plain web browsers but allows them in native bridges", () => {
      for (const nativeOrigin of ["", "null", "file://", "app://memento", "capacitor://localhost"]) {
        expect(isTrustedMessageOrigin(nativeOrigin, ORIGIN, false)).toBe(false);
        expect(isTrustedMessageOrigin(nativeOrigin, ORIGIN, true)).toBe(true);
      }
    });
  });

  describe("resolveSafeInternalUrl", () => {
    it("accepts in-app relative paths and same-origin http/https URLs", () => {
      expect(resolveSafeInternalUrl("/ask?id=conv_1&scroll=bottom#latest", ORIGIN)).toBe(
        "/ask?id=conv_1&scroll=bottom#latest",
      );
      expect(resolveSafeInternalUrl("https://mem.ihasy.com/projects/p1?tab=files", ORIGIN)).toBe(
        "/projects/p1?tab=files",
      );
      expect(resolveSafeInternalUrl("  /studio  ", ORIGIN)).toBe("/studio");
    });

    it("blocks dangerous protocols, protocol-relative URLs, control chars, and cross-origin redirects", () => {
      const dangerous = [
        "javascript:alert(1)",
        "  JaVaScRiPt:alert(document.cookie)",
        "data:text/html,<script>alert(1)</script>",
        "vbscript:msgbox(1)",
        "//evil.example/ask?id=1",
        "/\\evil.example/ask",
        "https://evil.example/ask?id=1",
        "http://mem.ihasy.com/ask?id=1",
        "/ask\n?id=1",
        "file:///etc/passwd",
        "",
        null,
        undefined,
      ];
      for (const candidate of dangerous) {
        expect(resolveSafeInternalUrl(candidate, ORIGIN)).toBeNull();
      }
    });
  });
});
