import { registerFullZhCN } from "./context";
import admin from "./zh-CN/admin";
import ask from "./zh-CN/ask";
import common from "./zh-CN/common";
import devicesProjects from "./zh-CN/devices-projects";
import landing from "./zh-CN/landing";
import memory from "./zh-CN/memory";
import studio from "./zh-CN/studio";
import tasksPlans from "./zh-CN/tasks-plans";
import type { DeepStringify } from "./types";

const zhCN = {
  ...common,
  ...ask,
  ...studio,
  ...memory,
  ...admin,
  ...tasksPlans,
  ...devicesProjects,
  ...landing,
};

registerFullZhCN(zhCN);

export default zhCN;

export type Translations = DeepStringify<typeof zhCN>;
