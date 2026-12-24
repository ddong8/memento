import { describe, expect, it } from "vitest";

import {
  buildPairingConfirmPrompt,
  claimPairingCode,
  DEFAULT_UI_ORIGIN,
  isTrustedPairingUiOrigin,
  maybeUpgradeStandaloneRoute,
  parsePairingUrl,
  resolveBestStandaloneRoute,
  routeModeLabel,
} from "../src/lib/standalone-route";

function okHealth() {
  return Promise.resolve(new Response(JSON.stringify({ status: "ok" }), { status: 200 }));
}

function failHealth(status = 502) {
  return Promise.resolve(new Response(JSON.stringify({ detail: "offline" }), { status }));
}

describe("mobile standalone pairing & 3-channel auto-routing", () => {
  it("parses compact memento://pair links and rejects invalid payloads", () => {
    const raw =
      "memento://pair?v=1&code=code_1234567890abcdef1234&name=Mac-mini&lan=http%3A%2F%2F192.168.1.10%3A8771&ts=https%3A%2F%2Fmac.tail.ts.net&relay=https%3A%2F%2Fmem.ihasy.com%2Fapi%2Frelay%2Ft%2Ft_abcdefghijklmnopqrstuv&ui=https%3A%2F%2Fmem.ihasy.com";
    const parsed = parsePairingUrl(raw);
    expect(parsed).not.toBeNull();
    expect(parsed!.code).toBe("code_1234567890abcdef1234");
    expect(parsed!.profile).toEqual({
      deviceName: "Mac-mini",
      lanUrl: "http://192.168.1.10:8771",
      tsUrl: "https://mac.tail.ts.net",
      relayApiUrl: "https://mem.ihasy.com/api/relay/t/t_abcdefghijklmnopqrstuv",
      uiOrigin: DEFAULT_UI_ORIGIN,
    });

    expect(parsePairingUrl("memento://ask?id=123")).toBeNull();
    expect(parsePairingUrl("memento://pair?code=short&lan=http://192.168.1.1:8771")).toBeNull();
    expect(parsePairingUrl("memento://pair?code=code_1234567890abcdef1234")).toBeNull();
  });

  it("enforces strict ui origin allowlist in parsePairingUrl and builds clear domain confirmation prompts for signed-out & signed-in pairing", () => {
    const code = "code_1234567890abcdef1234";

    // 1) Official relay.ihasy.com + official mem.ihasy.com UI allowed (both explicit & implicit ui)
    const officialExplicit = parsePairingUrl(
      `memento://pair?v=1&code=${code}&relay=${encodeURIComponent("https://relay.ihasy.com/api/relay/t/t_abc")}&ui=${encodeURIComponent("https://mem.ihasy.com")}`,
    );
    expect(officialExplicit?.profile.uiOrigin).toBe("https://mem.ihasy.com");

    const officialImplicit = parsePairingUrl(
      `memento://pair?v=1&code=${code}&relay=${encodeURIComponent("https://relay.ihasy.com/api/relay/t/t_abc")}`,
    );
    expect(officialImplicit?.profile.uiOrigin).toBe("https://mem.ihasy.com");

    // 2) Self-hosted same-origin and same private organization domain over HTTPS allowed
    const selfHostedSameOrigin = parsePairingUrl(
      `memento://pair?v=1&code=${code}&relay=${encodeURIComponent("https://memento.corp.example/api/relay/t/t_abc")}&ui=${encodeURIComponent("https://memento.corp.example")}`,
    );
    expect(selfHostedSameOrigin?.profile.uiOrigin).toBe("https://memento.corp.example");

    const selfHostedSameOrg = parsePairingUrl(
      `memento://pair?v=1&code=${code}&relay=${encodeURIComponent("https://relay.corp.example/api/relay/t/t_abc")}&ui=${encodeURIComponent("https://app.corp.example")}`,
    );
    expect(selfHostedSameOrg?.profile.uiOrigin).toBe("https://app.corp.example");

    // 3) Arbitrary phishing / untrusted ui domains MUST be rejected completely (returns null)
    const phishingCases = [
      `memento://pair?v=1&code=${code}&lan=${encodeURIComponent("http://192.168.1.10:8772")}&ui=${encodeURIComponent("https://evil.attacker.com")}`,
      `memento://pair?v=1&code=${code}&relay=${encodeURIComponent("https://relay.ihasy.com/api/relay/t/t_abc")}&ui=${encodeURIComponent("https://mem.ihasy.com.evil.com")}`,
      `memento://pair?v=1&code=${code}&relay=${encodeURIComponent("https://relay.ihasy.com/api/relay/t/t_abc")}&ui=${encodeURIComponent("http://mem.ihasy.com")}`,
      `memento://pair?v=1&code=${code}&ts=${encodeURIComponent("https://victim.tail.ts.net")}&ui=${encodeURIComponent("https://attacker.other.ts.net")}`,
      `memento://pair?v=1&code=${code}&relay=${encodeURIComponent("https://victim.github.io/api/relay/t/t_abc")}&ui=${encodeURIComponent("https://attacker.github.io")}`,
      `memento://pair?v=1&code=${code}&lan=${encodeURIComponent("http://192.168.1.10:8772")}&ui=${encodeURIComponent("javascript:alert(1)")}`,
      `memento://pair?v=1&code=${code}&lan=${encodeURIComponent("http://192.168.1.10:8772")}&ui=${encodeURIComponent("https://user:pass@mem.ihasy.com")}`,
    ];
    for (const bad of phishingCases) {
      expect(parsePairingUrl(bad), `should reject malicious pairing URL: ${bad}`).toBeNull();
    }

    // Direct helper verification
    expect(isTrustedPairingUiOrigin("https://evil.example", { relayApiUrl: "https://relay.ihasy.com/api/relay/t/x" })).toBe(false);
    expect(isTrustedPairingUiOrigin("https://mem.ihasy.com", { lanUrl: "http://192.168.1.10:8772" })).toBe(true);

    // 4) Confirmation prompt always displays both Web UI origin and API endpoints for signed-out & signed-in users
    const promptSignedOut = buildPairingConfirmPrompt(
      {
        deviceName: "Office-Mac",
        lanUrl: "http://192.168.1.10:8772",
        tsUrl: "https://office.tail.ts.net",
        relayApiUrl: "https://relay.ihasy.com/api/relay/t/t_abc",
        uiOrigin: "https://mem.ihasy.com",
      },
      false,
    );
    expect(promptSignedOut.title).toContain("Office-Mac");
    expect(promptSignedOut.message).toContain("https://mem.ihasy.com");
    expect(promptSignedOut.message).toContain("http://192.168.1.10:8772");
    expect(promptSignedOut.message).toContain("https://office.tail.ts.net");
    expect(promptSignedOut.message).toContain("https://relay.ihasy.com");

    const promptSignedIn = buildPairingConfirmPrompt(
      {
        deviceName: "Office-Mac",
        lanUrl: "http://192.168.1.10:8772",
        uiOrigin: "https://mem.ihasy.com",
      },
      true,
    );
    expect(promptSignedIn.message).toContain("切换");
    expect(promptSignedIn.message).toContain("https://mem.ihasy.com");
    expect(promptSignedIn.message).toContain("http://192.168.1.10:8772");
  });

  it("picks LAN > Tailscale > Stateless Blind Relay in strict priority order", async () => {
    const profile = {
      deviceName: "Mac-mini",
      lanUrl: "http://192.168.1.10:8771",
      tsUrl: "https://mac.tail.ts.net",
      relayApiUrl: "https://mem.ihasy.com/api/relay/t/t_abcdefghijklmnopqrstuv",
      uiOrigin: DEFAULT_UI_ORIGIN,
    };

    // 1) All healthy -> prefers LAN
    const rLan = await resolveBestStandaloneRoute(profile, { fetchImpl: () => okHealth() });
    expect(rLan).toEqual({
      mode: "lan",
      webOrigin: "http://192.168.1.10:8771",
      apiBase: "http://192.168.1.10:8771",
      customApiBase: null,
    });

    // 2) LAN unreachable (away on 4G/5G), Tailscale healthy -> prefers Tailscale
    const rTs = await resolveBestStandaloneRoute(profile, {
      fetchImpl: (url) => (url.startsWith("http://192.168.") ? Promise.reject(new Error("timeout")) : okHealth()),
    });
    expect(rTs).toEqual({
      mode: "tailscale",
      webOrigin: "https://mac.tail.ts.net",
      apiBase: "https://mac.tail.ts.net",
      customApiBase: null,
    });

    // 3) LAN + Tailscale unreachable, Relay healthy -> uses mem.ihasy.com UI shell + blind relay customApiBase
    const rRelay = await resolveBestStandaloneRoute(profile, {
      fetchImpl: (url) => (url.includes("/api/relay/t/") ? okHealth() : failHealth(502)),
    });
    expect(rRelay).toEqual({
      mode: "relay",
      webOrigin: DEFAULT_UI_ORIGIN,
      apiBase: profile.relayApiUrl,
      customApiBase: profile.relayApiUrl,
    });
    expect(routeModeLabel(rRelay.mode)).toBe("无状态盲隧道");
  });

  it("falls back to Relay when LAN fails during claimPairingCode (e.g. first-time iOS Local Network prompt)", async () => {
    const profile = {
      deviceName: "Mac-mini",
      lanUrl: "http://192.168.1.10:8771",
      relayApiUrl: "https://mem.ihasy.com/api/relay/t/t_abcdefghijklmnopqrstuv",
      uiOrigin: DEFAULT_UI_ORIGIN,
    };
    const calls: string[] = [];
    const fetchMock = (url: string) => {
      calls.push(url);
      if (url === "http://192.168.1.10:8771/health") return okHealth();
      if (url === "http://192.168.1.10:8771/api/auth/pair/claim") return Promise.reject(new Error("Local network denied"));
      if (url.endsWith("/api/auth/pair/claim")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ access_token: "jwt-standalone-ok", refresh_token: "rt-standalone-ok" }),
            { status: 200 },
          ),
        );
      }
      return okHealth();
    };

    const res = await claimPairingCode(profile, "code_1234567890abcdef1234", fetchMock);
    expect(res.accessToken).toBe("jwt-standalone-ok");
    expect(res.refreshToken).toBe("rt-standalone-ok");
    expect(res.route.mode).toBe("relay");
    expect(calls).toContain("http://192.168.1.10:8771/api/auth/pair/claim");
    expect(calls).toContain("https://mem.ihasy.com/api/relay/t/t_abcdefghijklmnopqrstuv/api/auth/pair/claim");
  });

  it("auto-upgrades from relay to LAN when the phone returns to home Wi-Fi", async () => {
    const profile = {
      deviceName: "Mac-mini",
      lanUrl: "http://192.168.1.10:8771",
      tsUrl: "https://mac.tail.ts.net",
      relayApiUrl: "https://mem.ihasy.com/api/relay/t/t_abcdefghijklmnopqrstuv",
      uiOrigin: DEFAULT_UI_ORIGIN,
    };
    const up = await maybeUpgradeStandaloneRoute(profile, "relay", {
      fetchImpl: (url) => (url.startsWith("http://192.168.1.10") ? okHealth() : failHealth()),
    });
    expect(up?.mode).toBe("lan");
    expect(typeof up?.latencyMs).toBe("number");

    // Already on LAN: no upgrade probe needed
    const noop = await maybeUpgradeStandaloneRoute(profile, "lan", { fetchImpl: () => failHealth() });
    expect(noop).toBeNull();
  });
});
