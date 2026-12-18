import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { daybreak } from "./daybreak/index.ts";
import { webSearch } from "./web-search/index.ts";

export default function (pi: ExtensionAPI) {
  daybreak(pi);
  webSearch(pi);
}
