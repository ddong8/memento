import { expect, it } from "vitest";

import { contentHash, sanitizeDocumentContent, sanitizeJson, sanitizeText } from "../src/sanitizer.js";

it("redacts OpenAI and Anthropic API keys", () => {
  const res = sanitizeText("My key is sk-12345678901234567890abcdef and sk-ant-api03-abcdefghijklmn-1234567");
  expect(res.redactionCount).toBeGreaterThan(0);
  expect(res.content).toContain("[API_KEY_REDACTED]");
  expect(res.content).toContain("[ANTHROPIC_KEY_REDACTED]");
  expect(res.content).not.toContain("sk-12345678901234567890abcdef");
});

it("redacts GitHub and Slack tokens", () => {
  const res = sanitizeText("Token ghp_123456789012345678901234567890123456 and bot xoxb-12345678-abcdef");
  expect(res.content).toContain("[GITHUB_TOKEN_REDACTED]");
  expect(res.content).toContain("[SLACK_TOKEN_REDACTED]");
});

it("redacts generic password and secret patterns", () => {
  const res = sanitizeText('DB_PASSWORD="SuperSecretPassword123" and api_key: "secretkey888"');
  expect(res.content).toContain("DB_PASSWORD=[REDACTED]");
  expect(res.content).toContain("api_key=[REDACTED]");
  expect(res.content).not.toContain("SuperSecretPassword123");
});

it("redacts all remaining secret patterns accurately with single-pass counts", () => {
  const sample = [
    "proj: sk-proj-abcdefghijklmnopqrstuvwx",
    "gho: gho_123456789012345678901234567890123456",
    "pat: github_pat_1234567890123456789012_extra",
    "tgbot: bot123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456789",
    "tg: 123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456789",
    "aws: AKIAIOSFODNN7EXAMPLE",
    "key: -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
    "hdr: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
    "url: https://alice:SuperPass99@git.example.com/org/repo.git",
  ].join("\n");
  const res = sanitizeText(sample);
  expect(res.redactionCount).toBe(9);
  expect(res.content).toContain("[OPENAI_KEY_REDACTED]");
  expect(res.content).toContain("[GITHUB_OAUTH_REDACTED]");
  expect(res.content).toContain("[GITHUB_PAT_REDACTED]");
  expect(res.content).toContain("[TELEGRAM_BOT_TOKEN_REDACTED]");
  expect(res.content).toContain("[TELEGRAM_TOKEN_REDACTED]");
  expect(res.content).toContain("[AWS_ACCESS_KEY_REDACTED]");
  expect(res.content).toContain("[PRIVATE_KEY_REDACTED]");
  expect(res.content).toContain("Bearer [TOKEN_REDACTED]");
  expect(res.content).toContain("https://[CREDS_REDACTED]@git.example.com/org/repo.git");
  expect(res.content).not.toContain("SuperPass99");
});

it("omits large (>50KB) base64 image strings completely with zero residual tail, including dotted MIME subtypes", () => {
  const b64Large = "ABCD1234+/".repeat(12_000) + "=="; // ~120 KB
  expect(b64Large.length).toBeGreaterThan(100_000);

  const resPng = sanitizeText(`Before data:image/png;base64,${b64Large} After`);
  expect(resPng.redactionCount).toBe(1);
  expect(resPng.content).toBe("Before [IMAGE_DATA_OMITTED] After");
  expect(resPng.content).not.toContain("ABCD1234");

  const resIcon = sanitizeText(`Icon: data:image/vnd.microsoft.icon;base64,${b64Large}!`);
  expect(resIcon.redactionCount).toBe(1);
  expect(resIcon.content).toBe("Icon: [IMAGE_DATA_OMITTED]!");

  const resSvg = sanitizeText(`Svg: data:image/svg+xml;base64,${"A".repeat(80_000)} done`);
  expect(resSvg.redactionCount).toBe(1);
  expect(resSvg.content).toBe("Svg: [IMAGE_DATA_OMITTED] done");
});

it("short-circuits short strings and normal URLs without altering them", () => {
  expect(sanitizeText("hi")).toEqual({ content: "hi", redactionCount: 0 });
  const normalUrl = "Visit https://github.com/org/repo/issues/42 for details";
  expect(sanitizeText(normalUrl)).toEqual({ content: normalUrl, redactionCount: 0 });
});

it("sanitizes JSON recursively with structural sharing for unchanged nodes", () => {
  const unchangedSub = { id: 1, tags: ["alpha", "beta"], note: "clean text" };
  const input = {
    name: "test-project",
    api_key: "sensitive-value",
    nested: { password: "my-db-pass", normal: "safe-text" },
    unchanged: unchangedSub,
  };
  const clean = sanitizeJson(input) as typeof input;
  expect(clean).not.toBe(input);
  expect(clean.name).toBe("test-project");
  expect(clean.api_key).toBe("[REDACTED]");
  expect(clean.nested).toEqual({ password: "[REDACTED]", normal: "safe-text" });
  // Structural sharing: untouched subtree keeps its exact reference
  expect(clean.unchanged).toBe(unchangedSub);
  expect(clean.unchanged.tags).toBe(unchangedSub.tags);
  // Original input is never mutated
  expect(input.api_key).toBe("sensitive-value");

  // Completely clean object returns the exact same reference
  expect(sanitizeJson(unchangedSub)).toBe(unchangedSub);
});

it("sanitizes JSONL/JSON documents efficiently while catching escaped images, sensitive keys, and secrets", () => {
  const cleanLine = JSON.stringify({ type: "assistant", text: "Normal reply with https://example.com" });
  const bigB64 = "Z".repeat(70_000);
  const imageLine = JSON.stringify({ type: "user", image: `data:image/png;base64,${bigB64}` });
  const escapedSlashImageLine = `{"type":"user","image":"data:image\\/png;base64,${bigB64}"}`;
  const secretKeyLine = JSON.stringify({ type: "tool", access_token: "top-secret-val" });
  const unicodeKeyLine = '{"\\u0074oken":"unicode-escaped-secret"}';
  const jsonl = [cleanLine, imageLine, escapedSlashImageLine, secretKeyLine, unicodeKeyLine].join("\n");

  const out = sanitizeDocumentContent(jsonl, "jsonl");
  const outLines = out.split("\n");
  expect(outLines[0]).toBe(cleanLine);
  expect(JSON.parse(outLines[1]!)).toEqual({ type: "user", image: "[IMAGE_DATA_OMITTED]" });
  expect(JSON.parse(outLines[2]!)).toEqual({ type: "user", image: "[IMAGE_DATA_OMITTED]" });
  expect(JSON.parse(outLines[3]!)).toEqual({ type: "tool", access_token: "[REDACTED]" });
  expect(JSON.parse(outLines[4]!)).toEqual({ token: "[REDACTED]" });

  // Purely clean JSONL returns original string directly
  const allClean = `${cleanLine}\n${JSON.stringify({ ok: true, count: 42 })}`;
  expect(sanitizeDocumentContent(allClean, "jsonl")).toBe(allClean);
});

it("content hash stays stable for already-synced content", () => {
  // The server stores these hashes; a different formula would re-upload everything.
  expect(contentHash("hello")).toBe("5e918d2");
  expect(contentHash("")).toBe("0");
});
