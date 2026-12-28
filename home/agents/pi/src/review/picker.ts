import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";

import {
  DynamicBorder,
  ExtensionEditorComponent,
  keyText,
  ModelSelectorComponent,
  type ModelRuntime,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";

import { loadOrReport, modelKey, saveSetting } from "../lib/core/index.ts";
import { Mode } from "./state.ts";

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

const Presets = Type.Record(Type.String(), Type.Array(Adversary), { default: {} });

const Config = Type.Object(
  {
    defaultMode: Mode,
    primaryThinking: Type.Enum(thinkingLevels, { default: "inherit" }),
    maxFixPasses: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 5 }),
    maxAttemptsPerFinding: Type.Integer({
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
      default: 2,
    }),
    maxCollectRounds: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, default: 5 }),
    adversaries: Presets,
    reviewOnceAdversaries: Presets,
  },
  { additionalProperties: false, default: {} },
);

type Config = Static<typeof Config>;

const modes: [Mode, string][] = [
  ["once", "Review Once"],
  ["fix-loop", "Review & Fix Loop"],
  ["collect-loop", "Review & Collect Loop"],
];

type Preset = "once" | "loop";

function presetOf(mode: Mode): Preset {
  return mode === "once" ? "once" : "loop";
}

const fable: Adversary = { model: "anthropic/claude-fable-5-2" };

const astra: Adversary = { model: "openai-codex/gpt-6.3-astra" };

const suggestions = new Map<string, Adversary[]>([
  ["anthropic", [astra]],
  ["openai-codex", [fable]],
]);

function cycle(
  level: Config["primaryThinking"],
  session: ReturnType<ExtensionAPI["getThinkingLevel"]>,
) {
  const current = level === "inherit" ? session : level;
  const next = levels[(levels.indexOf(current) + 1) % levels.length]!;

  return next === session ? "inherit" : next;
}

function validLimits(config: Config) {
  return (
    config.defaultMode !== "fix-loop" || config.maxFixPasses > 0 || config.maxAttemptsPerFinding > 0
  );
}

type Catalog = Map<string, string>;

function footer(theme: Theme, width: number, shortcuts: string[]) {
  const lines: string[] = [];
  let line = "";

  for (const shortcut of shortcuts) {
    const space = shortcut.indexOf(" ");
    const key = theme.fg("text", shortcut.slice(0, space));
    const hint = key + theme.fg("muted", shortcut.slice(space));

    if (line && visibleWidth(line + hint) + 3 > width) {
      lines.push(line);
      line = "";
    }

    line += (line ? "   " : "  ") + hint;
  }

  lines.push(line);

  return lines.map((text) => truncateToWidth(text, width));
}

function modelColumn(width: number) {
  return Math.min(35, width - (width >= 46 ? 20 : 9));
}

function chooseModel(ctx: ExtensionContext, excluded: Set<string>, current?: string) {
  const registry = ctx.modelRegistry;
  const available = () => registry.getAvailable().filter((m) => !excluded.has(modelKey(m)));
  const models = available();
  const eligible = new Set(models.map(modelKey));
  const scoped = ctx.scopedModels.filter(({ model }) => eligible.has(modelKey(model)));

  const runtime: Pick<ModelRuntime, "getAvailableSnapshot" | "getModel" | "getError" | "refresh"> =
    {
      getAvailableSnapshot: available,
      getModel: (provider, id) => registry.find(provider, id),
      getError: () => registry.getError(),
      refresh: (options) => registry.refresh(options),
    };

  return ctx.ui.custom<string | undefined>(
    (tui, _theme, _keys, done) =>
      new ModelSelectorComponent(
        tui,
        models.find((m) => modelKey(m) === current),
        // SAFETY: Pi 1.10's selector calls only the four methods checked by Pick.
        runtime as ModelRuntime, // oxlint-disable-line typescript/no-unsafe-type-assertion
        scoped,
        (model) => done(modelKey(model)),
        () => done(undefined),
      ),
    { blocked: { kind: "question", message: "Choose an adversary" } },
  );
}

type Limit = "maxFixPasses" | "maxAttemptsPerFinding" | "maxCollectRounds";

const limits: Record<Mode, Limit[]> = {
  once: [],
  "collect-loop": ["maxCollectRounds"],
  "fix-loop": ["maxFixPasses", "maxAttemptsPerFinding"],
};

const limitLabels: Record<Limit, string> = {
  maxFixPasses: "Max passes",
  maxAttemptsPerFinding: "Fixes per issue",
  maxCollectRounds: "Max rounds",
};

type Row = "mode" | "primary" | Limit | "start" | number;

function isLimit(row: Row): row is Limit {
  return !isModel(row) && row in limitLabels;
}

function isModel(row: Row): row is number {
  return Number.isInteger(row);
}

function rowHints(row: Row, others: Adversary[]) {
  if (row === "start") {
    return ["Enter start review"];
  }

  if (row === "mode") {
    return ["Enter switch mode"];
  }

  if (isModel(row) && !others[row]) {
    return ["Enter add adversary"];
  }

  if (row === "primary" || isModel(row)) {
    const thinking = `${keyText("app.thinking.cycle")} thinking`;

    return row === "primary" ? [thinking] : ["Enter change model", thinking, "Backspace remove"];
  }

  return ["←→ adjust"];
}

async function pickSettings(
  ctx: ExtensionContext,
  config: Config,
  provider: string,
  primary: string,
  session: ReturnType<ExtensionAPI["getThinkingLevel"]>,
) {
  function readCatalog(): Catalog {
    return new Map(ctx.modelRegistry.getAvailable().map((m) => [modelKey(m), m.name || m.id]));
  }

  let catalog = readCatalog();
  const name = catalog.get(primary) ?? primary;
  const candidates = suggestions.get(provider) ?? [fable, astra];
  const presets = { once: config.reviewOnceAdversaries, loop: config.adversaries };

  function initial(preset: Preset) {
    const suggested = candidates.find((item) => item.model !== primary && catalog.has(item.model));
    const fallback = preset === "loop" && suggested ? [suggested] : [];

    return structuredClone(presets[preset][provider] ?? fallback).filter(
      (item) => item.model !== primary,
    );
  }

  const drafts = { once: initial("once"), loop: initial("loop") };

  let others = drafts[presetOf(config.defaultMode)];
  let row: Row = "start";
  const changed = new Set<Preset>();

  function canAdd() {
    return [...catalog.keys()].some(
      (id) => id !== primary && !others.some((item) => item.model === id),
    );
  }

  function rows(): Row[] {
    const result: Row[] = ["mode", "primary", ...others.keys()];

    if (canAdd()) {
      result.push(others.length);
    }

    result.push(...limits[config.defaultMode], "start");

    return result;
  }

  function save() {
    const preset = presetOf(config.defaultMode);

    if (changed.has(preset)) {
      presets[preset][provider] = structuredClone(others);
    }

    saveSetting("review", config);
    ctx.ui.notify("Review defaults saved.");
  }

  function toggleMode() {
    const next = modes.findIndex(([mode]) => mode === config.defaultMode) + 1;
    config.defaultMode = modes[next % modes.length]![0];
    others = drafts[presetOf(config.defaultMode)];
    row = "start";
  }

  function cycleThinking() {
    if (row === "primary") {
      config.primaryThinking = cycle(config.primaryThinking, session);
    } else if (isModel(row) && others[row]) {
      const target = others[row]!;
      const level = cycle(target.thinking ?? "inherit", session);
      target.thinking = level === "inherit" ? undefined : level;
      changed.add(presetOf(config.defaultMode));
    }
  }

  function adjust(step: number) {
    if (isLimit(row)) {
      const least = row === "maxCollectRounds" ? 1 : 0;
      config[row] = Math.min(Number.MAX_SAFE_INTEGER, Math.max(least, config[row] + step));
    }
  }

  function editRow(data: string, cursor: number, thinking: boolean) {
    if (matchesKey(data, "backspace") && isModel(row) && others[row]) {
      others.splice(row, 1);
      changed.add(presetOf(config.defaultMode));
      row = rows()[cursor] ?? "start";
    } else if (matchesKey(data, "tab")) {
      toggleMode();
    } else if (thinking) {
      cycleThinking();
    } else if (matchesKey(data, "left")) {
      adjust(-1);
    } else if (matchesKey(data, "right")) {
      adjust(1);
    }
  }

  function menu() {
    return ctx.ui.custom<"start" | number | undefined>(
      (tui, theme, keys, done) => {
        const muted = (text: string) => theme.fg("muted", text);
        const accent = (text: string) => theme.fg("accent", text);
        const border = new DynamicBorder();

        function modelLine(
          id: string,
          label: string,
          level: Config["primaryThinking"],
          width: number,
        ) {
          const source = id.split("/")[0];

          const effort =
            level === "inherit"
              ? muted(session + (width >= 46 ? " · session" : ""))
              : accent(level);

          if (width < 23) {
            return truncateToWidth(label, width);
          }

          const size = modelColumn(width);
          const badge = muted(`  [${source}]`);

          const model =
            visibleWidth(label + badge) <= size ? label + badge : truncateToWidth(label, size);

          return model + " ".repeat(size - visibleWidth(model) + 2) + effort;
        }

        function modeLine(width: number) {
          const labels = modes.map(([mode, label]) =>
            mode === config.defaultMode
              ? theme.fg(mode === "fix-loop" ? "warning" : "accent", theme.bold(`● ${label}`))
              : muted(`○ ${label}`),
          );

          const line = labels.join("  ");

          return visibleWidth(line) <= width
            ? line
            : labels[modes.findIndex(([mode]) => mode === config.defaultMode)]!;
        }

        function fields(key: Row, width: number) {
          if (key === "start") {
            return ["▶ Start review", ""] as const;
          }

          if (key === "mode") {
            return ["Mode", modeLine(width)] as const;
          }

          if (key === "primary") {
            return ["Primary", modelLine(primary, name, config.primaryThinking, width)] as const;
          }

          if (isLimit(key)) {
            return [limitLabels[key], String(config[key] || "Off")] as const;
          }

          return adversaryFields(key, width);
        }

        function adversaryFields(key: number, width: number) {
          const item = others[key];

          if (!item) {
            return ["", muted("+ Add adversary")] as const;
          }

          const label = catalog.get(item.model);

          const value = label
            ? modelLine(item.model, label, item.thinking ?? "inherit", width)
            : theme.fg("error", item.model + " unavailable");

          return ["Adversary", value] as const;
        }

        function help(key: Row, width: number) {
          const lines = footer(theme, width, [
            "Tab switch mode",
            "↑↓ navigate",
            ...rowHints(key, others),
            keyText("app.models.save") + " save defaults",
            "Esc cancel",
          ]);

          if (!validLimits(config)) {
            lines.unshift("  " + theme.fg("error", "Enable at least one fix limit."));
          }

          return lines;
        }

        function render(width: number) {
          const options = rows();
          const lines = [...border.render(width), ""];
          const start = Math.max(0, Math.min(options.indexOf(row) - 4, options.length - 9));
          const column = width >= 62 ? 18 : 16;

          for (const key of options.slice(start, start + 9)) {
            const [label, value] = fields(key, Math.max(1, width - column - 2));

            const padded = label.padEnd(column);

            const left =
              key === row
                ? accent("→ " + theme.bold(padded))
                : "  " + (key === "mode" ? theme.bold(padded) : muted(padded));

            if (key === "primary") {
              const heading = "  Reviewers";
              lines.push(
                "",
                theme.bold(
                  width >= column + 25
                    ? heading.padEnd(column + 4 + modelColumn(width - column - 2)) + "Thinking"
                    : heading,
                ),
              );
            } else if (key === limits[config.defaultMode][0]) {
              lines.push("", theme.bold("  Limits"));
            } else if (key === "start") {
              lines.push("");
            }

            lines.push(left + value);
          }

          lines.push("", ...help(row, width), ...border.render(width));

          return lines.map((line) => truncateToWidth(line, width));
        }

        function activate() {
          if (row === "start") {
            if (validLimits(config)) {
              done("start");
            }
          } else if (isModel(row)) {
            done(row);
          } else if (row === "mode") {
            toggleMode();
          }
        }

        function handleInput(data: string) {
          const options = rows();
          const cursor = options.indexOf(row);

          if (keys.matches(data, "tui.select.cancel")) {
            done(undefined);
          } else if (keys.matches(data, "tui.select.confirm")) {
            activate();
          } else if (keys.matches(data, "app.models.save")) {
            if (validLimits(config)) {
              save();
            }
          } else if (keys.matches(data, "tui.select.up")) {
            row = options[(cursor + options.length - 1) % options.length]!;
          } else if (keys.matches(data, "tui.select.down")) {
            row = options[(cursor + 1) % options.length]!;
          } else {
            editRow(data, cursor, keys.matches(data, "app.thinking.cycle"));
          }

          tui.requestRender();
        }

        return { render, handleInput, invalidate: () => border.invalidate() };
      },
      { blocked: { kind: "question", message: "Choose review settings" } },
    );
  }

  function preferredModel(excluded: Set<string>) {
    const preset = presetOf(config.defaultMode);

    const preferred =
      presets[preset][provider] ?? presets[preset === "once" ? "loop" : "once"][provider] ?? [];

    return [...preferred, ...candidates].find(
      (item) => catalog.has(item.model) && !excluded.has(item.model),
    );
  }

  async function editAdversary(action: number) {
    const current = others[action];

    const excluded = new Set([
      primary,
      ...others.filter((item) => item !== current).map((item) => item.model),
    ]);

    const next = current ? undefined : preferredModel(excluded);

    if (next) {
      others.push({ ...next });
      changed.add(presetOf(config.defaultMode));
      row = action;

      return;
    }

    const model = await chooseModel(ctx, excluded, current?.model);
    catalog = readCatalog();

    if (model && model !== current?.model) {
      others[action] = { model, thinking: current?.thinking };
      changed.add(presetOf(config.defaultMode));
    }

    if (model) {
      row = action;
    }

    if (!rows().includes(row)) {
      row = "start";
    }
  }

  for (;;) {
    const action = await menu();

    if (action === undefined) {
      return undefined;
    }

    if (action === "start") {
      return { config, others };
    }

    await editAdversary(action);
  }
}

export async function chooseReview(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  args: string,
  provider: string,
  primary: string,
) {
  // Check the settings before the user writes a focus.
  const saved = loadOrReport(ctx, "Review", "review", Config);

  if (saved === undefined) {
    return undefined;
  }

  const inline = args.trim().replace(/^custom(?:\s+|$)/, "");
  const focus = inline || (await showEditor(pi, ctx))?.trim();

  if (!focus) {
    return undefined;
  }

  const session = pi.getThinkingLevel();
  const choice = await pickSettings(ctx, saved, provider, primary, session);

  if (!choice) {
    return undefined;
  }

  const { config, others } = choice;
  const { primaryThinking, maxFixPasses, maxAttemptsPerFinding, maxCollectRounds } = config;
  checkSelection(ctx, primary, others);

  const reviewers = [
    { model: primary, thinking: primaryThinking === "inherit" ? session : primaryThinking },
    ...others.map((item) => ({ model: item.model, thinking: item.thinking ?? session })),
  ];

  return {
    focus,
    reviewers,
    mode: config.defaultMode,
    maxFixPasses,
    maxAttemptsPerFinding,
    maxCollectRounds,
  };
}

function checkSelection(ctx: ExtensionContext, primary: string, others: Adversary[]) {
  if (!ctx.model || modelKey(ctx.model) !== primary || !ctx.isIdle() || ctx.hasPendingMessages()) {
    throw new Error("Session changed. Run /review again.");
  }

  const available = new Set(ctx.modelRegistry.getAvailable().map(modelKey));

  for (const { model } of others) {
    if (!available.has(model)) {
      throw new Error(`Reviewer unavailable: ${model}`);
    }
  }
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
