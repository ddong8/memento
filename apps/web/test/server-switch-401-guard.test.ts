import { afterEach, describe, expect, it, vi } from "vitest";
import { authFetch, isServerSwitchingInProgress, setServerSwitchingInProgress } from "../src/lib/server-endpoint";

describe("server-switch 401 redirect suppression", () => {
  afterEach(() => {
    setServerSwitchingInProgress(false);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("does not clear token or redirect to /auth/login on 401 while a desktop server switch is in progress", async () => {
    const removeItem = vi.fn();
    const getItem = vi.fn((k: string) => (k === "dr_token" ? "tok_old" : null));
    let href = "http://127.0.0.1:8770/ask";
    vi.stubGlobal("localStorage", { getItem, removeItem });
    vi.stubGlobal("window", {
      location: {
        origin: "http://127.0.0.1:8770",
        protocol: "http:",
        hostname: "127.0.0.1",
        port: "8770",
        pathname: "/ask",
        get href() {
          return href;
        },
        set href(next: string) {
          href = next;
        },
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));

    setServerSwitchingInProgress(true);
    expect(isServerSwitchingInProgress()).toBe(true);
    const res = await authFetch("http://127.0.0.1:8770/api/devices");
    expect(res.status).toBe(401);
    expect(removeItem).not.toHaveBeenCalled();
    expect(href).toBe("http://127.0.0.1:8770/ask");

    // Once switching ends, normal 401 behavior resumes
    setServerSwitchingInProgress(false);
    await authFetch("http://127.0.0.1:8770/api/devices");
    expect(removeItem).toHaveBeenCalledWith("dr_token");
    expect(href).toBe("/auth/login");
  });
});
