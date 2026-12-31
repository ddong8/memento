import { afterEach, describe, expect, it, vi } from "vitest";

import { subscribeRemoteDesktopEvents } from "@/lib/api/remote-desktop";

describe("subscribeRemoteDesktopEvents authentication", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends the login token in the Authorization header and keeps it out of the URL", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(
        async () => new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } }),
      );

    const unsubscribe = subscribeRemoteDesktopEvents("sess-1", {}, { token: "login-jwt" });
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    unsubscribe();

    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/remote-desktop\/sessions\/sess-1\/events$/);
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer login-jwt");
  });
});
