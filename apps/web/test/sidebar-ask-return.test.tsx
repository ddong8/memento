// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LAST_ASK_CONV_KEY,
  buildAskHref,
  getLastAskHref,
  readLastAskConversationId,
  setLastAskConversationId,
} from "../src/lib/ask/last-conversation";
import { forgetConversation } from "../src/lib/ask/cache";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const storageMap = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => storageMap.get(k) ?? null,
  setItem: (k: string, v: string) => void storageMap.set(k, String(v)),
  removeItem: (k: string) => void storageMap.delete(k),
  clear: () => storageMap.clear(),
  key: (i: number) => [...storageMap.keys()][i] ?? null,
  get length() {
    return storageMap.size;
  },
});

let currentPathname = "/ask";
const pushMock = vi.fn();
const prefetchMock = vi.fn();

vi.mock("next/navigation", () => ({
  usePathname: () => currentPathname,
  useRouter: () => ({
    push: pushMock,
    prefetch: prefetchMock,
    replace: vi.fn(),
  }),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    onClick,
    onMouseEnter,
    onTouchStart,
    className,
    style,
    title,
    "aria-label": ariaLabel,
  }: {
    href: string;
    children: ReactNode;
    onClick?: (e: React.MouseEvent<HTMLAnchorElement>) => void;
    onMouseEnter?: () => void;
    onTouchStart?: () => void;
    className?: string;
    style?: React.CSSProperties;
    title?: string;
    "aria-label"?: string;
  }) => (
    <a
      href={href}
      onClick={onClick}
      onMouseEnter={onMouseEnter}
      onTouchStart={onTouchStart}
      className={className}
      style={style}
      title={title}
      aria-label={ariaLabel}
    >
      {children}
    </a>
  ),
}));

vi.mock("@/lib/i18n", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/i18n")>("../src/lib/i18n");
  return {
    useI18n: () => ({
      t: actual.locales["zh-CN"].translations,
      locale: "zh-CN",
    }),
  };
});

vi.mock("@/lib/sidebar-context", () => ({
  useSidebar: () => ({ collapsed: false, toggleCollapsed: vi.fn() }),
}));

vi.mock("@/hooks/useClientEnv", () => ({
  useIsDesktopApp: () => false,
  useIsMacDesktop: () => false,
  useIsClient: () => true,
}));

vi.mock("@/lib/desktop", () => ({
  desktop: () => null,
}));

vi.mock("@/components/UserMenu", () => ({
  UserMenu: () => <div data-testid="user-menu" />,
}));

vi.mock("@/lib/api-client", () => ({
  getApiBase: () => "",
  authFetch: vi.fn(),
  api: {
    getDevicesFresh: vi.fn().mockResolvedValue([]),
    getTodos: vi.fn().mockResolvedValue({ counts: { open: 0 } }),
    listProjects: vi.fn().mockResolvedValue([]),
    getDevices: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock("@/lib/ask/device-polling", () => ({
  subscribeDeviceWakeups: () => () => {},
}));

import Sidebar from "../src/components/layout/Sidebar";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  pushMock.mockReset();
  prefetchMock.mockReset();
  currentPathname = "/ask";
  window.history.replaceState(null, "", "/ask");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function renderSidebar(pathname: string) {
  currentPathname = pathname;
  window.history.replaceState(null, "", pathname);
  act(() => {
    root.render(<Sidebar open={true} onClose={vi.fn()} />);
  });
}

function findAskNavLink(): HTMLAnchorElement {
  const links = [...host.querySelectorAll("a")];
  const navLink = links.find((a) => a.textContent?.includes("AI 执事"));
  if (!navLink) throw new Error("AI 执事 link not found");
  return navLink;
}

function findBrandLink(): HTMLAnchorElement {
  const links = [...host.querySelectorAll("a")];
  const brandLink = links.find((a) => a.textContent?.includes("Memento"));
  if (!brandLink) throw new Error("Brand link not found");
  return brandLink;
}

describe("returning from studio (or another menu) to the exact previous AI 执事 conversation", () => {
  it("tracks active conversation switches and new chats in Sidebar links without snapping back to initial boot conversation", () => {
    localStorage.setItem(LAST_ASK_CONV_KEY, "conv-old-boot");
    renderSidebar("/ask");

    expect(findAskNavLink().getAttribute("href")).toBe("/ask?id=conv-old-boot");
    expect(findBrandLink().getAttribute("href")).toBe("/ask?id=conv-old-boot");

    // User switches to conv-current in HistoryDrawer (which calls setLastAskConversationId)
    act(() => {
      setLastAskConversationId("conv-current");
    });

    expect(findAskNavLink().getAttribute("href")).toBe("/ask?id=conv-current");
    expect(findBrandLink().getAttribute("href")).toBe("/ask?id=conv-current");
    expect(localStorage.getItem("memento_last_route")).toBe("/ask?id=conv-current");

    // User goes to 演播台 (/studio) and then clicks AI 执事
    renderSidebar("/studio");
    expect(findAskNavLink().getAttribute("href")).toBe("/ask?id=conv-current");
    expect(findBrandLink().getAttribute("href")).toBe("/ask?id=conv-current");

    act(() => {
      findAskNavLink().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(localStorage.getItem("memento_last_route")).toBe("/ask?id=conv-current");
    expect(localStorage.getItem("memento_last_menu_route")).toBe("/ask?id=conv-current");

    // Starting a blank new chat clears the conversation ID so returning from /studio keeps New Chat
    renderSidebar("/ask");
    act(() => {
      setLastAskConversationId(null);
    });
    expect(findAskNavLink().getAttribute("href")).toBe("/ask");
    expect(findBrandLink().getAttribute("href")).toBe("/ask");
    expect(localStorage.getItem("memento_last_route")).toBe("/ask");

    // Forgetting a deleted active conversation also resets Sidebar links to /ask
    act(() => {
      setLastAskConversationId("conv-deleted");
    });
    expect(findAskNavLink().getAttribute("href")).toBe("/ask?id=conv-deleted");
    act(() => {
      forgetConversation("conv-deleted");
    });
    expect(findAskNavLink().getAttribute("href")).toBe("/ask");
    expect(readLastAskConversationId()).toBeNull();
  });

  it("resolves live localStorage conversation ID at click time even if storage changed silently before clicking AI 执事 from /studio", () => {
    localStorage.setItem(LAST_ASK_CONV_KEY, "conv-stale");
    renderSidebar("/studio");
    expect(findAskNavLink().getAttribute("href")).toBe("/ask?id=conv-stale");

    // Simulate a raw localStorage mutation without dispatching any custom event
    localStorage.setItem(LAST_ASK_CONV_KEY, "conv-live");

    const evt = new MouseEvent("click", { bubbles: true, cancelable: true });
    act(() => {
      findAskNavLink().dispatchEvent(evt);
    });

    expect(evt.defaultPrevented).toBe(true);
    expect(pushMock).toHaveBeenCalledWith("/ask?id=conv-live");
    expect(localStorage.getItem("memento_last_route")).toBe("/ask?id=conv-live");
    expect(localStorage.getItem("memento_last_menu_route")).toBe("/ask?id=conv-live");
  });

  it("prevents redundant navigation when clicking AI 执事 or Logo while already on /ask", () => {
    localStorage.setItem(LAST_ASK_CONV_KEY, "conv-active");
    renderSidebar("/ask");

    const navEvt = new MouseEvent("click", { bubbles: true, cancelable: true });
    const brandEvt = new MouseEvent("click", { bubbles: true, cancelable: true });
    act(() => {
      findAskNavLink().dispatchEvent(navEvt);
      findBrandLink().dispatchEvent(brandEvt);
    });

    expect(navEvt.defaultPrevented).toBe(true);
    expect(brandEvt.defaultPrevented).toBe(true);
    expect(pushMock).not.toHaveBeenCalled();
  });

  it("keeps memento_last_route on /studio when background Ask conversation updates while away", () => {
    window.history.replaceState(null, "", "/studio");
    localStorage.setItem("memento_last_route", "/studio");
    setLastAskConversationId("conv-bg-new");

    expect(getLastAskHref()).toBe(buildAskHref("conv-bg-new"));
    expect(localStorage.getItem("memento_last_route")).toBe("/studio");
  });

  it("enforces Studio and Ask page contracts against stale conversation hijacking", () => {
    const studioSrc = readFileSync(join(__dirname, "../src/app/studio/page.tsx"), "utf8");
    const publishStart = studioSrc.indexOf("const handlePublishToChat = async () =>");
    const publishEnd = studioSrc.indexOf("const handleComputeAction", publishStart);
    expect(publishStart).toBeGreaterThan(-1);
    expect(publishEnd).toBeGreaterThan(publishStart);
    const publishBody = studioSrc.slice(publishStart, publishEnd);
    expect(publishBody).not.toContain("memento_last_ask_conv_id");
    expect(publishBody).not.toContain("memento_switch_chat");
    expect(publishBody).not.toContain("setLastAskConversationId");
    expect(studioSrc).toContain("useRouteShown(");

    const askSrc = readFileSync(join(__dirname, "../src/app/ask/page.tsx"), "utf8");
    const loadStart = askSrc.indexOf("const loadConversation = useCallback(");
    const setBeforeFetchIdx = askSrc.indexOf("setLastAskConversationId(id);", loadStart);
    const fetchIdx = askSrc.indexOf("await api.getAskConversation(id", loadStart);
    expect(loadStart).toBeGreaterThan(-1);
    expect(setBeforeFetchIdx).toBeGreaterThan(loadStart);
    expect(setBeforeFetchIdx).toBeLessThan(fetchIdx);
  });
});
