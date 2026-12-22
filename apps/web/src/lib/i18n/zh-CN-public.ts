import common from "./zh-CN/common";
import landing from "./zh-CN/landing";

const zhCNPublic = {
  ...common,
  ...landing,
};

export default zhCNPublic;
export type PublicTranslations = typeof zhCNPublic;
