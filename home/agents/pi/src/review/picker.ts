import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";

import {
  DynamicBorder,
  ExtensionEditorComponent,
  getSelectListTheme,
  keyText,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  fuzzyFilter,
  Input,
  matchesKey,
  SelectList,
  Spacer,
  Text,
} from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";

import { loadSettings, saveSetting } from "../lib/core/index.ts";

const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const Adversary = Type.Object(
  {
    model: Type.String({ pattern: "^[^/\\s]+/\\S+$" }),
    thinking: Type.Optional(Type.Enum(levels)),
  },
  { additionalProperties: false },
);

export type Adversary = Static<typeof Adversary>;

const thinkingLevels = ["inherit", ...levels] as const;

const adjustKeys = ["tab", "space", "left", "right"] as const;

const Config = Type.Object(
  {
    defaultMode: Type.Enum(["review", "loop"], { default: "review" }),
    primaryThinking: Type.Enum(thinkingLevels, { default: "inherit" }),
    maxFixPasses: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 5 }),
    maxAttemptsPerFinding: Type.Integer({
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
      default: 2,
    }),
    adversaries: Type.Record(Type.String(), Type.Array(Adversary), { default: {} }),
  },
  { additionalProperties: false, default: {} },
);

type Config = Static<typeof Config>;

export type FixLimits = Pick<Config, "maxFixPasses" | "maxAttemptsPerFinding">;

const fable: Adversary = { model: "anthropic/claude-fable-5-2" };

const astra: Adversary[] = [
  { model: "openai-codex/gpt-6.3-astra" },
  { model: "openai/gpt-6.3-astra" },
];

const suggestions = new Map<string, Adversary[]>([
  ["anthropic", astra],
  ["openai", [fable]],
  ["openai-codex", [fable]],
]);

function cycle(level: Config["primaryThinking"], step: number) {
  const count = thinkingLevels.length;

  return thinkingLevels[(thinkingLevels.indexOf(level) + step + count) % count]!;
}

function validLimits(config: FixLimits) {
  return config.maxFixPasses > 0 || config.maxAttemptsPerFinding > 0;
}

async function pickSettings(ctx: ExtensionContext, provider: string, primary: string) {
  const config = loadSettings("review", Config);

  if (!validLimits(config)) {
    throw new Error("Set review.maxFixPasses or review.maxAttemptsPerFinding above zero.");
  }

  const available = new Set(ctx.modelRegistry.getAvailable().map((m) => `${m.provider}/${m.id}`));
  const candidates = suggestions.get(provider) ?? [fable, ...astra];
  const suggested = candidates.find((item) => available.has(item.model));
  const preset = config.adversaries[provider] ?? (suggested ? [suggested] : []);
  const initial = preset.filter((item) => item.model !== primary);
  const thinking = new Map(initial.map((item) => [item.model, item.thinking]));
  const checked = new Set(thinking.keys());
  const models = [...new Set([...checked, ...available])].filter((model) => model !== primary);

  const selection = () => [...checked].map((model) => ({ model, thinking: thinking.get(model) }));

  function adjustModel(model: string, data: string, step: number) {
    if (matchesKey(data, "space")) {
      if (!checked.delete(model)) {
        checked.add(model);
      }

      return;
    }

    const level = cycle(thinking.get(model) ?? "inherit", step);
    thinking.set(model, level === "inherit" ? undefined : level);
    checked.add(model);
  }

  const others = await ctx.ui.custom<Adversary[] | undefined>(
    (tui, theme, keybindings, done) => {
      const search = new Input();
      const body = new Container();
      const title = new Text("");
      const footer = new Text("");
      const container = new Container();
      const accent = (text: string) => theme.fg("accent", text);
      let unsaved = false;
      let modelsChanged = false;

      const listTheme = {
        ...getSelectListTheme(),
        scrollInfo: (text: string) => theme.fg("dim", text),
        noMatch: (text: string) => theme.fg("warning", text),
      };

      function showList(current?: string) {
        const query = search.getValue();
        const mode = config.defaultMode === "review" ? "Review only" : "Review and fix in a loop";

        const settings = [
          { value: "mode", label: `Mode                  ${mode}` },
          { value: "primary", label: `Primary thinking      ${config.primaryThinking}` },
          {
            value: "maxFixPasses",
            label: `Fix passes            ${config.maxFixPasses || "off"}`,
          },
          {
            value: "maxAttemptsPerFinding",
            label: `Attempts per finding  ${config.maxAttemptsPerFinding || "off"}`,
          },
        ];

        const matches = query ? fuzzyFilter(models, query, (model) => model) : models;

        const rows = matches.map((model) => ({
          value: model,
          label: `[${checked.has(model) ? "x" : " "}] ${model} [${thinking.get(model) ?? "inherit"}]${available.has(model) ? "" : " (unavailable)"}`,
        }));

        const shown = query ? rows : [...settings, ...rows];
        const list = new SelectList(shown, 10, listTheme);
        list.setSelectedIndex(shown.findIndex((row) => row.value === current));
        body.clear();
        body.addChild(list);
        title.setText(accent(theme.bold(`${mode} • ${primary} • ${checked.size} extra`)));

        const hints = `Left/right adjust • Space toggle • Tab thinking • Type to filter\n${keyText("app.models.save")} save defaults • Enter start • Esc cancel`;

        footer.setText(theme.fg("dim", hints) + (unsaved ? theme.fg("warning", " (unsaved)") : ""));

        return list;
      }

      let list = showList();

      for (const child of [
        new DynamicBorder(accent),
        title,
        search,
        new Spacer(1),
        body,
        footer,
        new DynamicBorder(accent),
      ]) {
        container.addChild(child);
      }

      function adjust(key: string, data: string) {
        const step = matchesKey(data, "left") ? -1 : 1;

        if (key === "mode") {
          config.defaultMode = config.defaultMode === "review" ? "loop" : "review";
        } else if (key === "primary") {
          config.primaryThinking = cycle(config.primaryThinking, step);
        } else if (key === "maxFixPasses" || key === "maxAttemptsPerFinding") {
          config[key] = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, config[key] + step));
        } else {
          adjustModel(key, data, step);
          modelsChanged = true;
        }

        unsaved = true;
      }

      function submit(save: boolean) {
        if (!validLimits(config)) {
          footer.setText(theme.fg("error", "Keep at least one fix limit above zero."));
          tui.requestRender();

          return;
        }

        if (!save) {
          done(selection());

          return;
        }

        // Leave automatic suggestions in effect unless the user changed the model list.
        if (modelsChanged) {
          config.adversaries[provider] = selection();
        }

        saveSetting("review", config);
        unsaved = false;
        list = showList(list.getSelectedItem()?.value);
        tui.requestRender();
        ctx.ui.notify("Review defaults saved.");
      }

      function navigate(data: string) {
        const current = list.getSelectedItem()?.value;
        const query = search.getValue();

        if (current && adjustKeys.some((key) => matchesKey(data, key))) {
          adjust(current, data);
        } else {
          search.handleInput(data);

          if (query === search.getValue()) {
            list.handleInput(data);
          }
        }

        list = showList(list.getSelectedItem()?.value);
        tui.requestRender();
      }

      function handleInput(data: string) {
        if (keybindings.matches(data, "tui.select.cancel")) {
          done(undefined);
        } else if (keybindings.matches(data, "tui.select.confirm")) {
          submit(false);
        } else if (keybindings.matches(data, "app.models.save")) {
          submit(true);
        } else {
          navigate(data);
        }
      }

      return {
        render: (width: number) => container.render(width),
        invalidate: () => container.invalidate(),
        handleInput,
        get focused() {
          return search.focused;
        },
        set focused(value: boolean) {
          search.focused = value;
        },
      };
    },
    { blocked: { kind: "question", message: "Choose review settings" } },
  );

  return others && { config, others };
}

export async function chooseReview(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  args: string,
  provider: string,
  primary: string,
) {
  const inline = args.trim().replace(/^custom(?:\\s+|$)/, "");
  const focus = inline || (await showEditor(pi, ctx))?.trim();

  if (!focus) {
    return undefined;
  }

  const choice = await pickSettings(ctx, provider, primary);

  if (!choice) {
    return undefined;
  }

  const { config, others } = choice;
  const { primaryThinking, maxFixPasses, maxAttemptsPerFinding } = config;
  const session = pi.getThinkingLevel();

  const reviewers = [
    { model: primary, thinking: primaryThinking === "inherit" ? session : primaryThinking },
    ...others.map((item) => ({ model: item.model, thinking: item.thinking ?? session })),
  ];

  return {
    focus,
    reviewers,
    autoFix: config.defaultMode === "loop",
    maxFixPasses,
    maxAttemptsPerFinding,
  };
}

function showEditor(pi: ExtensionAPI, ctx: ExtensionContext) {
  let skills: AutocompleteProvider | undefined;
  pi.events.emit("skill-mention:autocomplete", {
    provide: (provider: AutocompleteProvider) => {
      skills = provider;
    },
  });
  const provider = skills;
  const title = "What should reviewers check?";

  if (!provider) {
    return ctx.ui.editor(title);
  }

  return ctx.ui.custom<string | undefined>((tui, _theme, keys, done) => {
    const dialog = new ExtensionEditorComponent(
      tui,
      keys,
      title,
      undefined,
      done,
      () => done(undefined),
      undefined,
      pi.getSettings().externalEditor?.trim() || undefined,
    );

    const editor = dialog["editor"];
    editor.setAutocompleteProvider(provider);
    const handle = dialog.handleInput.bind(dialog);
    dialog.handleInput = (data) =>
      editor.isShowingAutocomplete() && matchesKey(data, "escape")
        ? editor.handleInput(data)
        : handle(data);

    return dialog;
  });
}
