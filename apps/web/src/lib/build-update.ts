"use client";

/**
 * Long-open windows (the desktop app, the phone app) pick up a newly deployed web build by reloading.
 *
 * It compares this page's build id (the commit, inlined at build: next.config.ts) with what the server
 * runs now (/build-id). It used to look for the main-app-<hash>.js chunk in /auth/login, which Turbopack
 * builds don't have: the check quit on load and windows kept the old code until restarted (2026-10-29,
 * a desktop opened before a fix kept running without it).
 *
 * It doesn't reload over text the user is writing: then it waits for them to move to another page, or
 * for the next check with the box empty.
 */

const CHECK_EVERY_MS = 60_000;

let stale = false;
let currentBuildId = "";

async function probeBuild(current: string): Promise<boolean> {
  if (!current) return false;
  if (!stale) {
    try {
      const res = await fetch(`/build-id?_bc=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) return false;
      const latest = (await res.text()).trim();
      stale = /^[\w.-]{1,64}$/.test(latest) && latest !== current;
    } catch {
      return false;
    }
  }
  if (stale && !writing()) {
    window.location.reload();
    return true;
  }
  return false;
}

export function watchForNewBuild(current: string = process.env.MEMENTO_BUILD_ID ?? ""): () => void {
  if (typeof window === "undefined" || !current) return () => {}; // dev or a build without the commit
  currentBuildId = current;
  const check = () => {
    if (document.visibilityState === "hidden") return;
    void probeBuild(current);
  };
  const onVisible = () => {
    if (document.visibilityState === "visible") check();
  };
  const onPageShow = (e: PageTransitionEvent) => {
    if (e.persisted) check();
  };
  const timer = setInterval(check, CHECK_EVERY_MS);
  window.addEventListener("focus", check);
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("pageshow", onPageShow);
  return () => {
    clearInterval(timer);
    window.removeEventListener("focus", check);
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("pageshow", onPageShow);
  };
}

/**
 * Check `/build-id` immediately (e.g. after a dynamic chunk fails to load across a deploy)
 * and reload the window when the server is already on a newer build and no draft is open.
 */
export function checkForNewBuildNow(): Promise<boolean> {
  if (typeof window === "undefined") return Promise.resolve(false);
  const current = currentBuildId || (process.env.MEMENTO_BUILD_ID ?? "");
  return probeBuild(current);
}

/** Called on moving to another page: a new build seen while the user was writing loads now. */
export function reloadIfNewBuild(): void {
  if (stale && !writing()) window.location.reload();
}

/** Text in a box the user may still send or save: the focused field, or any non-empty textarea. */
function writing(): boolean {
  const el = document.activeElement as HTMLElement | null;
  if (el?.isContentEditable && el.textContent?.trim()) return true;
  if (el instanceof HTMLInputElement && !NOT_TYPED.has(el.type) && el.value.trim()) return true;
  return Array.from(document.querySelectorAll("textarea")).some((t) => t.value.trim() !== "");
}

const NOT_TYPED = new Set(["checkbox", "radio", "button", "submit", "reset", "range", "color", "file", "hidden"]);
