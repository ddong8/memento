// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import MemoryLoading from "../src/app/memory/loading";
import PersonaLoading from "../src/app/memory/persona/loading";
import StudioLoading from "../src/app/studio/loading";
import PlansLoading from "../src/app/plans/loading";
import DailyLoading from "../src/app/daily/loading";
import DevicesLoading from "../src/app/devices/loading";
import SkillsLoading from "../src/app/skills/loading";
import AdminLoading from "../src/app/admin/loading";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LOADING_ROUTES: Array<{ route: string; Component: React.ComponentType }> = [
  { route: "/memory", Component: MemoryLoading },
  { route: "/memory/persona", Component: PersonaLoading },
  { route: "/studio", Component: StudioLoading },
  { route: "/plans", Component: PlansLoading },
  { route: "/daily", Component: DailyLoading },
  { route: "/devices", Component: DevicesLoading },
  { route: "/skills", Component: SkillsLoading },
  { route: "/admin", Component: AdminLoading },
];

describe("Next.js route loading.tsx skeletons", () => {
  it("renders accessible Aurora skeletons for all 8 heavy routes with zero gradients or hardcoded greys", () => {
    for (const { route, Component } of LOADING_ROUTES) {
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        act(() => {
          root.render(React.createElement(Component));
        });
        const html = container.innerHTML;
        expect(html.toLowerCase(), `${route} must not use gradients`).not.toContain("gradient");
        expect(html, `${route} must not use hardcoded Tailwind gray/slate`).not.toMatch(
          /\b(bg|text|border)-(gray|slate|zinc|neutral)-/,
        );
        expect(html, `${route} must guard horizontal overflow`).toContain("overflow-x-hidden");
        expect(container.querySelector('[aria-busy="true"]'), `${route} missing aria-busy`).toBeTruthy();
        expect(
          container.querySelectorAll(".aurora-skeleton").length,
          `${route} should render Aurora skeleton blocks`,
        ).toBeGreaterThanOrEqual(4);
      } finally {
        act(() => root.unmount());
        container.remove();
      }
    }
  });
});
