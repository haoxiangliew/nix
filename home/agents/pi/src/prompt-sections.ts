// Forcing the system prompt invalidates the cached prompt and tool list.
// Keep appended instructions in a separate section.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SECTION = "appended";

export default function (pi: ExtensionAPI) {
  pi.on("before_agent_start", async (event) => {
    const options = event.systemPromptOptions;
    const forced = options.forceSystemPrompt;

    if (forced === undefined) {
      return;
    }

    delete options.forceSystemPrompt;

    const prompt = event.systemPrompt;

    if (forced === prompt) {
      return;
    }

    if (!forced.startsWith(`${prompt}\n\n`)) {
      options.forceSystemPrompt = forced;

      return;
    }

    options.sections = { ...options.sections, [SECTION]: forced.slice(prompt.length + 2) };
  });
}
