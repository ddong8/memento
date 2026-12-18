// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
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

const LOADING_ROUTES: Array<{ route: string; file: string; Component: React.ComponentType }> = [
  { route: "/memory", file: "src/app/memory/loading.tsx", Component: MemoryLoading },
  { route: "/memory/persona", file: "src/app/memory/persona/loading.tsx", Component: PersonaLoading },
  { route: "/studio", file: "src/app/studio/loading.tsx", Component: StudioLoading },
  { route: "/plans", file: "src/app/plans/loading.tsx", Component: PlansLoading },
  { route: "/daily", file: "src/app/daily/loading.tsx", Component: DailyLoading },
  { route: "/devices", file: "src/app/devices/loading.tsx", Component: DevicesLoading },
  { route: "/skills", file: "src/app/skills/loading.tsx", Component: SkillsLoading },
  { route: "/admin", file: "src/app/admin/loading.tsx", Component: AdminLoading },
];

describe("Next.js route loading.tsx skeletons", () => {
  it("renders accessible Aurora skeletons for all 8 heavy routes with zero gradients or hardcoded greys", () => {
    const webRoot = path.resolve(__dirname, "..");

    for (const { route, file, Component } of LOADING_ROUTES) {
      const src = fs.readFileSync(path.join(webRoot, file), "utf8");
      expect(src.toLowerCase(), `${route} must not use gradients`).not.toContain("gradient");
      expect(src, `${route} must not use hardcoded Tailwind gray/slate`).not.toMatch(/\b(bg|text|border)-(gray|slate|zinc|neutral)-/);
      expect(src, `${route} must guard horizontal overflow`).toContain("overflow-x-hidden");

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        act(() => {
          root.render(React.createElement(Component));
        });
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
