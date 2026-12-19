"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

interface SidebarContextValue {
  /** Effective collapsed state (either user-collapsed or temporarily yielded for 3-column narrow desktop). */
  collapsed: boolean;
  /** Whether the sidebar is temporarily yielded to its compact rail while a 3rd column is docked on 1024–1279px screens. */
  yielded?: boolean;
  setCollapsed: (v: boolean | ((prev: boolean) => boolean)) => void;
  toggleCollapsed: () => void;
  /** Non-destructively yield/restore the sidebar without overwriting the user's saved localStorage preference. */
  setYielded?: (v: boolean) => void;
}

const SidebarContext = createContext<SidebarContextValue>({
  collapsed: false,
  yielded: false,
  setCollapsed: () => {},
  toggleCollapsed: () => {},
  setYielded: () => {},
});

export function SidebarProvider({ children }: { children: ReactNode }) {
  const [userCollapsed, setUserCollapsedState] = useState(() => {
    if (typeof window === "undefined") return false;
    try {
      return localStorage.getItem("memento_sidebar_collapsed") === "true";
    } catch {
      return false;
    }
  });
  const [yielded, setYieldedState] = useState(false);

  const collapsed = userCollapsed || yielded;

  const setCollapsed = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    setYieldedState(false);
    setUserCollapsedState((prev) => {
      const next = typeof v === "function" ? v(prev) : v;
      try {
        localStorage.setItem("memento_sidebar_collapsed", String(next));
      } catch (err) { logWebDiagIfUnexpected("sidebar-context:SidebarProvider", err); }
      return next;
    });
  }, []);

  const toggleCollapsed = useCallback(() => {
    // If the sidebar was only auto-yielded (user prefers it expanded), clicking toggle restores it immediately.
    if (yielded && !userCollapsed) {
      setYieldedState(false);
      return;
    }
    setCollapsed((v) => !v);
  }, [yielded, userCollapsed, setCollapsed]);

  const setYielded = useCallback((v: boolean) => {
    setYieldedState((prev) => (prev === v ? prev : v));
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Cmd+B / Ctrl+B to toggle sidebar on desktop
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
        const target = e.target as HTMLElement;
        if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
          return;
        }
        e.preventDefault();
        toggleCollapsed();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [toggleCollapsed]);

  const value = useMemo<SidebarContextValue>(
    () => ({ collapsed, yielded, setCollapsed, toggleCollapsed, setYielded }),
    [collapsed, yielded, setCollapsed, toggleCollapsed, setYielded],
  );

  return (
    <SidebarContext.Provider value={value}>
      {children}
    </SidebarContext.Provider>
  );
}

export const useSidebar = () => useContext(SidebarContext);
