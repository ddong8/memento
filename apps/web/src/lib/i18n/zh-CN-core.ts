import { createSafeTranslationsProxy } from "./context";
import ask from "./zh-CN/ask";
import common from "./zh-CN/common";
import devicesProjects from "./zh-CN/devices-projects";
import landing from "./zh-CN/landing";
import type { Translations } from "./zh-CN";

/**
 * Lightweight authenticated core zh-CN dictionary for AuthenticatedAppShell.
 * Ships `common` + `ask` + `devices-projects` + `landing` synchronously while deferring heavy
 * route-specific slices (`admin`, `studio`, `memory`, `tasks-plans`) to route-driven lazy chunks.
 */
export const zhCNCoreRaw = {
  ...common,
  ...ask,
  ...devicesProjects,
  ...landing,
};

const zhCNCore: Translations = createSafeTranslationsProxy(
  zhCNCoreRaw as unknown as Record<string, unknown>,
);

export default zhCNCore;
