// Block calls instead of removing tools so the tool list stays cached.
// Models without mid-conversation system messages still need a new prompt on each toggle.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { Type, type Static } from "typebox";

import { loadOrReport } from "./lib/core/index.ts";

const Config = Type.Object(
  {
    prompt: Type.String({ minLength: 1 }),
    blockedTools: Type.Array(Type.String(), { default: ["edit", "write"] }),
  },
  { additionalProperties: false, default: {} },
);

type Config = Static<typeof Config>;

const SECTION = "talk_mode";

function blockWrites(pi: ExtensionAPI, current: () => Config | undefined): void {
  pi.on("tool_call", async (event) => {
    if (current()?.blockedTools.includes(event.toolName)) {
      return {
        block: true,
        reason:
          "Talk mode is read-only. Suggest the change instead. The user can turn it off with /talk.",
      };
    }
  });
}

export default function (pi: ExtensionAPI) {
  let enabled = false;
  let config: Config | undefined;

  blockWrites(pi, () => (enabled ? config : undefined));

  pi.on("before_agent_start", async (event) => {
    if (enabled && config !== undefined) {
      event.systemPromptOptions.sections[SECTION] = config.prompt;
    }
  });

  pi.registerFlag("talk", {
    description: "Start in read-only talk mode",
    type: "boolean",
    default: false,
  });

  function showStatus(ctx: ExtensionContext): void {
    ctx.ui.setStatus("talk", enabled ? ctx.ui.theme.fg("warning", "talk") : undefined);
  }

  function toggle(ctx: ExtensionContext): void {
    if (config === undefined) {
      ctx.ui.notify("Talk mode is off because `talk` in settings.json is invalid.", "error");

      return;
    }

    enabled = !enabled;
    showStatus(ctx);
    pi.appendEntry("talk-mode", enabled);
    ctx.ui.notify(
      enabled
        ? `Talk mode is on. It blocks ${new Intl.ListFormat("en").format(config.blockedTools)}.`
        : "Talk mode is off.",
    );
  }

  pi.registerCommand("talk", {
    description: "Toggle read-only talk mode",
    handler: async (_args, ctx) => toggle(ctx),
  });

  // Shift+Tab requires rebinding app.thinking.cycle in keybindings.json.
  pi.registerShortcut("shift+tab", {
    description: "Toggle read-only talk mode",
    handler: async (ctx) => toggle(ctx),
  });

  function restore(ctx: ExtensionContext): void {
    const saved = ctx.sessionManager
      .getBranch()
      .findLast((e) => e.type === "custom" && e.customType === "talk-mode");

    enabled =
      config !== undefined &&
      (saved?.type === "custom" ? saved.data === true : pi.getFlag("talk") === true);

    showStatus(ctx);
  }

  pi.on("session_start", async (_event, ctx) => {
    config = loadOrReport(ctx, "Talk mode", "talk", Config);
    restore(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => restore(ctx));
}
