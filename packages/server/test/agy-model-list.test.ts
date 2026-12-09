import { describe, expect, it } from "vitest";

import { isStaleAgyExtra } from "../src/routes/ask";
import { modelFamily } from "../src/services/model-family";
import { modelFamily as planModelFamily } from "../src/services/plan-service";

const live = ["gemini-4-argon-medium", "gemini-3.8-flash-high", "claude-sonnet-5-5-medium", "gpt-oss-120b-medium"];

describe("Antigravity extra models against the live quota list", () => {
  it("keeps other thinking levels of a live model", () => {
    expect(isStaleAgyExtra("gemini-4-argon-high", live)).toBe(false);
    expect(isStaleAgyExtra("claude-sonnet-5-5-low", live)).toBe(false);
  });

  it("drops an older generation that the client no longer lists", () => {
    expect(isStaleAgyExtra("claude-sonnet-4-6", live)).toBe(true);
    expect(isStaleAgyExtra("gemini-3.1-pro", live)).toBe(true);
    expect(isStaleAgyExtra("gemini-3.7-flash-high", live)).toBe(true);
  });

  it("drops the bare family name when the client only lists leveled ids", () => {
    expect(isStaleAgyExtra("gemini-3.8-flash", live)).toBe(true);
    expect(isStaleAgyExtra("gpt-oss-120b", live)).toBe(true);
  });

  it("keeps a bare id that the client itself lists", () => {
    expect(isStaleAgyExtra("gpt-oss-120b", ["gpt-oss-120b"])).toBe(false);
  });

  it("follows a new model generation without code changes", () => {
    const next = ["gemini-5-flash-medium"];
    expect(isStaleAgyExtra("gemini-5-flash-high", next)).toBe(false);
    expect(isStaleAgyExtra("gemini-4-argon-high", next)).toBe(true);
  });
});

describe("modelFamily", () => {
  it("is the same function plan-service exports", () => {
    expect(planModelFamily).toBe(modelFamily);
    expect(modelFamily("antigravity", "Gemini-4-Argon-Medium")).toBe("gemini-4-argon");
    expect(modelFamily("claude", "claude-opus-5-5")).toBe("opus");
    expect(modelFamily("codex", "gpt-5.6-sol")).toBe("gpt-5.6-sol");
  });
});
