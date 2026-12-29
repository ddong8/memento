// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockGetWechatTicket, mockPollWechatTicket, mockSetAccessToken } = vi.hoisted(() => ({
  mockGetWechatTicket: vi.fn(),
  mockPollWechatTicket: vi.fn(),
  mockSetAccessToken: vi.fn(async () => {}),
}));

vi.mock("@/lib/api/auth", () => ({
  authApi: {
    getWechatTicket: mockGetWechatTicket,
    pollWechatTicket: mockPollWechatTicket,
  },
}));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({
    setAccessToken: mockSetAccessToken,
  }),
}));

vi.mock("@/lib/i18n", () => ({
  useI18n: () => ({
    locale: "zh-CN",
  }),
}));

vi.mock("@/lib/diag-log", () => ({
  logWebDiag: vi.fn(),
}));

import {
  WECHAT_POLL_INTERVAL_MS,
  WECHAT_POLL_RATE_LIMIT_BACKOFF_MS,
  WechatLoginSection,
} from "../src/app/auth/wechat-login";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("WechatLoginSection polling cadence, challenge propagation, and 429 backoff", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement("div");
    document.body.appendChild(host);
    mockGetWechatTicket.mockResolvedValue({
      ticket: "654321",
      challenge: "ch_test_nonce_123",
      nonce: "ch_test_nonce_123",
      expires_in: 300,
    });
    mockPollWechatTicket.mockResolvedValue({ status: "pending" });
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    host.remove();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  async function renderSection() {
    root = createRoot(host);
    await act(async () => {
      root!.render(<WechatLoginSection onAuthenticated={vi.fn()} />);
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it("polls at 2000ms cadence with the ticket challenge and backs off cleanly on 429", async () => {
    expect(WECHAT_POLL_INTERVAL_MS).toBe(2000);
    expect(WECHAT_POLL_RATE_LIMIT_BACKOFF_MS).toBe(10_000);

    await renderSection();
    expect(mockGetWechatTicket).toHaveBeenCalledTimes(1);
    expect(mockPollWechatTicket).toHaveBeenCalledTimes(0);

    // At 1000ms no poll fires yet (no longer 1s aggressive polling)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(mockPollWechatTicket).toHaveBeenCalledTimes(0);

    // At 2000ms first poll fires with exact ticket + challenge
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(mockPollWechatTicket).toHaveBeenCalledTimes(1);
    expect(mockPollWechatTicket).toHaveBeenCalledWith("654321", "ch_test_nonce_123");

    // Simulate HTTP 429 rate-limit error on next poll -> enters 10s backoff
    mockPollWechatTicket.mockRejectedValueOnce(new Error("API 429: Too Many Requests"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(mockPollWechatTicket).toHaveBeenCalledTimes(2);

    // During the next 8 seconds, interval ticks and focus events do NOT hammer /poll
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(8000);
    });
    expect(mockPollWechatTicket).toHaveBeenCalledTimes(2);

    // Once the 10s backoff window elapses, polling resumes cleanly
    mockPollWechatTicket.mockResolvedValueOnce({ status: "pending" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(mockPollWechatTicket).toHaveBeenCalledTimes(3);
  });
});
