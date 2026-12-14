// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isAuthedAppLayout } from "../src/app/client-layout";
import { api, invalidateApiCache } from "../src/lib/api-client";

describe("first-login auth shell isolation", () => {
  it("keeps plain layout on all /auth/*, landing, and share routes even after token is set", () => {
    expect(isAuthedAppLayout("/auth/login", false, "jwt-token")).toBe(false);
    expect(isAuthedAppLayout("/auth/register", false, "jwt-token")).toBe(false);
    expect(isAuthedAppLayout("/auth/handoff", false, "jwt-token")).toBe(false);
    expect(isAuthedAppLayout("/auth/callback", false, "jwt-token")).toBe(false);
    expect(isAuthedAppLayout("/auth", false, "jwt-token")).toBe(false);
    expect(isAuthedAppLayout("/", false, "jwt-token")).toBe(false);
    expect(isAuthedAppLayout("/s", false, "jwt-token")).toBe(false);
    expect(isAuthedAppLayout("/s/share-token", false, "jwt-token")).toBe(false);
  });

  it("renders authenticated app shell only on app routes with a loaded token", () => {
    expect(isAuthedAppLayout("/ask", false, "jwt-token")).toBe(true);
    expect(isAuthedAppLayout("/app", false, "jwt-token")).toBe(true);
    expect(isAuthedAppLayout("/projects", false, "jwt-token")).toBe(true);
    expect(isAuthedAppLayout("/ask", true, "jwt-token")).toBe(false);
    expect(isAuthedAppLayout("/ask", false, null)).toBe(false);
  });

  it("uses full reload after login/register and defers setToken until desktop handoff completes", () => {
    const loginSrc = readFileSync(join(__dirname, "../src/app/auth/login/page.tsx"), "utf8");
    const registerSrc = readFileSync(join(__dirname, "../src/app/auth/register/page.tsx"), "utf8");
    const authCtxSrc = readFileSync(join(__dirname, "../src/lib/auth-context.tsx"), "utf8");
    const backdropSrc = readFileSync(join(__dirname, "../src/components/aurora/AuroraBackdrop.tsx"), "utf8");

    expect(loginSrc).toContain("window.location.replace(resolvePostLoginDest())");
    expect(loginSrc).not.toContain("router.push(");
    expect(registerSrc).toContain('window.location.replace("/ask")');
    expect(registerSrc).not.toContain('router.replace("/ask")');

    const loginBlock = authCtxSrc.slice(authCtxSrc.indexOf("const login = useCallback"), authCtxSrc.indexOf("const setAccessToken ="));
    expect(loginBlock.indexOf("await notifyDesktopSignedIn")).toBeGreaterThan(-1);
    expect(loginBlock.indexOf("setToken(res.access_token)")).toBeGreaterThan(loginBlock.indexOf("await notifyDesktopSignedIn"));

    // AuroraBackdrop must not use expensive 100px+ live CSS filter: blur() passes
    expect(backdropSrc).not.toContain('filter: "blur(');
  });
});

describe("fresh GET in-flight deduplication for HTTP/1.1 standalone", () => {
  const originalFetch = globalThis.fetch;
  const store = new Map<string, string>();

  beforeEach(() => {
    store.clear();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    });
    invalidateApiCache();
    localStorage.setItem("dr_token", "test-jwt");
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    invalidateApiCache();
    store.clear();
    vi.unstubAllGlobals();
  });

  it("collapses concurrent getDevicesFresh and getDevices calls into a single network request", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });

    globalThis.fetch = vi.fn(async () => {
      calls += 1;
      await gate;
      return new Response(JSON.stringify([{ id: "d1", device_id: "d1", name: "Mac", online: true }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const p1 = api.getDevicesFresh();
    const p2 = api.getDevicesFresh();
    const p3 = api.getDevicesFresh();
    const p4 = api.getDevices();

    release();
    const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);
    expect(calls).toBe(1);
    expect(r1).toHaveLength(1);
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);
    expect(r4).toEqual(r1);

    // Subsequent cached read reuses the fresh payload
    const r5 = await api.getDevices();
    expect(calls).toBe(1);
    expect(r5).toEqual(r1);

    // A later fresh call after completion fetches again cleanly
    const p6 = api.getDevicesFresh();
    const r6 = await p6;
    expect(calls).toBe(2);
    expect(r6).toEqual(r1);
  });
});
