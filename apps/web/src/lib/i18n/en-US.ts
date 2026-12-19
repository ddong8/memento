import admin from "./en-US/admin";
import ask from "./en-US/ask";
import common from "./en-US/common";
import devicesProjects from "./en-US/devices-projects";
import landing from "./en-US/landing";
import memory from "./en-US/memory";
import studio from "./en-US/studio";
import tasksPlans from "./en-US/tasks-plans";
import type { Translations } from "./zh-CN";

const enUS: Translations = {
  ...common,
  ...ask,
  ...studio,
  ...memory,
  ...admin,
  ...tasksPlans,
  ...devicesProjects,
  ...landing,
};

export default enUS;
