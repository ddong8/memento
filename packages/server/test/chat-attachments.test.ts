import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { zipSync, strToU8 } from "fflate";
import { Hono } from "hono";
import { afterAll, describe, expect, it } from "vitest";

import type { UserRow } from "../src/auth/current-user";
import { createAccessToken } from "../src/auth/jwt";
import type { Settings } from "../src/config";
import type { AppEnv, Deps } from "../src/context";
import { errorResponse } from "../src/http";
import { mediaRoutes } from "../src/routes/media";
import {
  buildDiskFileName,
  classifyAttachment,
  extractAttachmentContextForAi,
  extractOfficeText,
  loadChatAttachment,
  normalizeTurnAttachments,
  prepareAgentAttachments,
  sanitizeDisplayName,
  signTurnAttachments,
  storeUploadedAttachment,
} from "../src/services/chat-attachments";
import { clearDeviceReportsForTests, recordOwner, setDeviceCapabilities } from "../src/services/device-reports";
import { extractConversationMediaKeys } from "../src/services/storage";

const SECRET = "test-secret-key-at-least-32-characters-long-for-hmac";

function makeTestMediaApp(storageDir: string, usersById: Record<string, UserRow>) {
  const settings = {
    storageDir,
    secretKey: SECRET,
    algorithm: "HS256",
    s3Endpoint: "",
    s3Bucket: "memento",
    s3AccessKey: "",
    s3SecretKey: "",
    studioLocalVideoDir: storageDir,
    singleUserMode: false,
  } as unknown as Settings;

  // Minimal fake DB supporting `select().from(users).where(...).limit(1)` for currentUser(c).
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [Object.values(usersById)[0]!],
        }),
      }),
    }),
  };

  // Allow per-request user lookup by decoding the Bearer JWT subject when multiple users exist.
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    const auth = c.req.header("authorization") || "";
    let picked = Object.values(usersById)[0]!;
    if (auth.startsWith("Bearer ")) {
      try {
        const payload = JSON.parse(Buffer.from(auth.slice(7).split(".")[1]!, "base64url").toString("utf8")) as { sub?: string };
        if (payload.sub && usersById[payload.sub]) picked = usersById[payload.sub]!;
      } catch {
        /* ignore */
      }
    }
    const perReqDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [picked],
          }),
        }),
      }),
    };
    c.set("deps", { settings, db: perReqDb } as unknown as Deps);
    await next();
  });
  app.route("/api/media", mediaRoutes);
  app.onError((err, c) => errorResponse(c, err));
  return { app, settings, db };
}

describe("chat attachments classification, storage & security", () => {
  const storageDir = mkdtempSync(join(tmpdir(), "memento-att-test-"));
  afterAll(() => {
    clearDeviceReportsForTests();
    rmSync(storageDir, { recursive: true, force: true });
  });

  const u1 = { id: "11111111-1111-4111-8111-111111111111", email: "a@example.com", role: "member", status: "active", isActive: true } as unknown as UserRow;
  const u2 = { id: "22222222-2222-4222-8222-222222222222", email: "b@example.com", role: "member", status: "active", isActive: true } as unknown as UserRow;
  const { app, settings } = makeTestMediaApp(storageDir, { [u1.id]: u1, [u2.id]: u2 });

  it("classifies audio, video, pdf, office, text/code and archives using extension + magic bytes", () => {
    const mp3 = Buffer.concat([Buffer.from("ID3\x03\x00\x00\x00"), Buffer.alloc(16)]);
    expect(classifyAttachment("会议录音.mp3", "application/octet-stream", mp3)).toMatchObject({ kind: "audio", mime: "audio/mpeg", ext: "mp3" });

    const wav = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVEfmt "), Buffer.alloc(16)]);
    expect(classifyAttachment("voice.wav", "", wav)).toMatchObject({ kind: "audio", mime: "audio/wav", ext: "wav" });

    const pdf = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
    expect(classifyAttachment("合同.pdf", "", pdf)).toMatchObject({ kind: "document", mime: "application/pdf", ext: "pdf" });

    const zipMagic = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
    expect(classifyAttachment("方案.docx", "", zipMagic)).toMatchObject({
      kind: "document",
      mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ext: "docx",
    });
    expect(classifyAttachment("archive.zip", "", zipMagic)).toMatchObject({ kind: "archive", mime: "application/zip", ext: "zip" });

    const code = Buffer.from("export function hello() { return 42; }\n");
    expect(classifyAttachment("index.ts", "", code)).toMatchObject({ kind: "text", ext: "ts" });

    const webmAudio = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);
    expect(classifyAttachment("clip.webm", "audio/webm", webmAudio)).toMatchObject({ kind: "audio", mime: "audio/webm", ext: "webm" });
  });

  it("sanitizes filenames and builds collision-safe ASCII disk names preserving extension", () => {
    expect(sanitizeDisplayName("../../secret/会议记录\n.pdf")).toBe("会议记录 .pdf");
    expect(buildDiskFileName("产品需求 2026.docx", "abc123", 0)).toMatch(/^att_abc123_1_2026\.docx$/);
    expect(buildDiskFileName("会议录音.m4a", "tag1", 2)).toBe("att_tag1_3.m4a");
  });

  it("supports multipart upload, HTTP 206 Range audio streaming, download headers & XSS sandboxing", async () => {
    const token1 = await createAccessToken(u1.id, "member", SECRET, 60);
    const token2 = await createAccessToken(u2.id, "member", SECRET, 60);

    // 1. Upload an audio file
    const audioBytes = Buffer.concat([Buffer.from("ID3\x03\x00\x00\x00"), Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz")]);
    const form = new FormData();
    form.append("file", new File([audioBytes], "语音备忘录.mp3", { type: "audio/mpeg" }));
    const upRes = await app.request("/api/media/upload", {
      method: "POST",
      headers: { authorization: `Bearer ${token1}` },
      body: form,
    });
    expect(upRes.status).toBe(201);
    const upJson = (await upRes.json()) as { attachment: { id: string; name: string; mime: string; size: number; kind: string; url: string } };
    expect(upJson.attachment.name).toBe("语音备忘录.mp3");
    expect(upJson.attachment.kind).toBe("audio");
    expect(upJson.attachment.mime).toBe("audio/mpeg");
    expect(upJson.attachment.size).toBe(audioBytes.length);
    expect(upJson.attachment.url).toMatch(new RegExp(`^/api/media/file/files/u/${u1.id}/.*\\?exp=\\d+&sig=`));

    // 2. HTTP 206 Range request using the signed URL (no auth header needed, as <audio> uses)
    const rangeRes = await app.request(upJson.attachment.url, { headers: { range: "bytes=0-9" } });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe(`bytes 0-9/${audioBytes.length}`);
    expect(rangeRes.headers.get("accept-ranges")).toBe("bytes");
    expect(Buffer.from(await rangeRes.arrayBuffer())).toEqual(audioBytes.subarray(0, 10));

    // 3. Download with RFC 5987 Chinese filename
    const dlRes = await app.request(`${upJson.attachment.url}&download=1&name=${encodeURIComponent("语音备忘录.mp3")}`);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-disposition")).toContain("attachment;");
    expect(dlRes.headers.get("content-disposition")).toContain(encodeURIComponent("语音备忘录.mp3"));

    // 4. Unsigned access by another user is denied (403)
    const bareUrl = upJson.attachment.url.split("?", 1)[0]!;
    const crossRes = await app.request(bareUrl, { headers: { authorization: `Bearer ${token2}` } });
    expect(crossRes.status).toBe(403);

    // 5. HTML file upload is sandboxed and never served as executable text/html
    const htmlForm = new FormData();
    htmlForm.append("file", new File([Buffer.from("<html><script>alert(1)</script></html>")], "page.html", { type: "text/html" }));
    const htmlUp = await app.request("/api/media/upload", {
      method: "POST",
      headers: { authorization: `Bearer ${token1}` },
      body: htmlForm,
    });
    expect(htmlUp.status).toBe(201);
    const htmlJson = (await htmlUp.json()) as { attachment: { url: string } };
    const htmlGet = await app.request(htmlJson.attachment.url);
    expect(htmlGet.status).toBe(200);
    expect(htmlGet.headers.get("content-security-policy")).toBe("sandbox");
    expect(htmlGet.headers.get("content-type")).toBe("text/plain; charset=utf-8");

    // 6. Empty file is rejected with 400
    const emptyForm = new FormData();
    emptyForm.append("file", new File([new Uint8Array(0)], "empty.txt", { type: "text/plain" }));
    const emptyRes = await app.request("/api/media/upload", {
      method: "POST",
      headers: { authorization: `Bearer ${token1}` },
      body: emptyForm,
    });
    expect(emptyRes.status).toBe(400);
  });

  it("enforces user ownership in normalizeTurnAttachments and strips/re-signs URLs", async () => {
    const own = await storeUploadedAttachment(settings, u1.id, { name: "notes.md", mime: "text/markdown", data: Buffer.from("# Title") });
    const other = await storeUploadedAttachment(settings, u2.id, { name: "secret.txt", mime: "text/plain", data: Buffer.from("top secret") });

    const normalized = normalizeTurnAttachments([own, other, { url: "https://evil.example/a.txt", name: "evil.txt" }], u1.id);
    expect(normalized).toHaveLength(1);
    expect(normalized[0]!.url).not.toContain("?");
    expect(normalized[0]!.name).toBe("notes.md");

    const signed = signTurnAttachments(normalized, SECRET);
    expect(signed[0]!.url).toMatch(/\?exp=\d+&sig=[0-9a-f]+$/);
  });

  it("prepares agent attachments with .ref workbench fallback and extracts OOXML + text for AI mode", async () => {
    const convId = "40858dab-df70-409b-a1ee-ec51a8b50e7d";
    const docxBuf = Buffer.from(
      zipSync({
        "word/document.xml": strToU8("<w:document><w:body><w:p><w:r><w:t>季度总结报告</w:t></w:r></w:p><w:p><w:r><w:t>收入增长 35%</w:t></w:r></w:p></w:body></w:document>"),
      }),
    );
    expect(extractOfficeText("docx", docxBuf)).toContain("季度总结报告");
    expect(extractOfficeText("docx", docxBuf)).toContain("收入增长 35%");

    const pptxBuf = Buffer.from(
      zipSync({
        "ppt/slides/slide1.xml": strToU8("<p:sld><a:p><a:t>项目路线图</a:t></a:p></p:sld>"),
      }),
    );
    expect(extractOfficeText("pptx", pptxBuf)).toContain("项目路线图");

    const storedDocx = await storeUploadedAttachment(settings, u1.id, { name: "季度总结.docx", data: docxBuf });
    const storedAudio = await storeUploadedAttachment(settings, u1.id, {
      name: "需求录音.mp3",
      data: Buffer.concat([Buffer.from("ID3\x03\x00\x00\x00"), Buffer.from("audio-body")]),
    });
    const cleanAtts = normalizeTurnAttachments([storedDocx, storedAudio], u1.id);

    // AI mode extracts docx text inline and gives clear metadata note for binary audio
    const aiCtx = await extractAttachmentContextForAi(settings, u1.id, cleanAtts);
    expect(aiCtx).toContain("季度总结报告");
    expect(aiCtx).toContain("需求录音.mp3");
    expect(aiCtx).toContain("音频");

    // Device with chat_attachments capability gets signed URLs + prompt paths + .ref workbench lookup
    recordOwner(["dev-new"], u1.id);
    setDeviceCapabilities(["dev-new"], { environment: { features: ["chat_attachments"] } });
    const prepared = await prepareAgentAttachments(settings, u1, convId, ["dev-new", "hash-new"], cleanAtts);
    expect(prepared.dispatch).toHaveLength(2);
    expect(prepared.paths[0]).toMatch(new RegExp(`^/tmp/memento_attachments/${convId}/att_.*\\.docx$`));
    expect(prepared.paths[1]).toMatch(new RegExp(`^/tmp/memento_attachments/${convId}/att_.*\\.mp3$`));
    expect(prepared.note).toContain("【用户上传了附件 #1（文档）】");
    expect(prepared.note).toContain("【用户上传了附件 #2（音频）】");
    expect(prepared.note).not.toContain("客户端版本较旧");

    // Workbench fallback resolves /tmp/memento_attachments/<conv>/<diskName> via .ref pointer
    const loaded = await loadChatAttachment(settings, u1.id, prepared.paths[1]!);
    expect(loaded).not.toBeNull();
    expect(loaded!.name).toBe("需求录音.mp3");
    expect(loaded!.data.toString("utf8")).toContain("audio-body");

    // Older device without chat_attachments gets inline text fallback for docx and upgrade notice for audio
    const preparedOld = await prepareAgentAttachments(settings, u1, convId, "dev-legacy", cleanAtts);
    expect(preparedOld.note).toContain("季度总结报告");
    expect(preparedOld.note).toContain("客户端版本较旧");

    // Conversation media cleanup extracts both files/u/<uid>/... and chat-attachments/<uid>/...ref keys
    const cleanupKeys = extractConversationMediaKeys(
      [{ role: "user", content: "看看附件", attachments: prepared.updated }],
      u1.id,
    );
    expect(cleanupKeys.some((k) => k.startsWith(`files/u/${u1.id}/`))).toBe(true);
    expect(cleanupKeys.some((k) => k.startsWith(`chat-attachments/${u1.id}/${convId}/`) && k.endsWith(".ref"))).toBe(true);
  });
});
