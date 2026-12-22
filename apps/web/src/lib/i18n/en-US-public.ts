import common from "./en-US/common";
import landing from "./en-US/landing";
import type { DeepStringify } from "./types";
import type { PublicTranslations } from "./zh-CN-public";

const enUSPublic: DeepStringify<PublicTranslations> = {
  ...common,
  ...landing,
};

export default enUSPublic;
