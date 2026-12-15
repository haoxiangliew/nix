import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";

import {
  DynamicBorder,
  ExtensionEditorComponent,
  getSelectListTheme,
  keyText,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  fuzzyFilter,
  Input,
  matchesKey,
  SelectList,
  Spacer,
  Text,
  truncateToWidth,
  visibleWidth,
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

function chooseModel(
  ctx: ExtensionContext,
  catalog: Catalog,
  selected: Adversary[],
  index: number,
) {
  const current = selected[index]?.model;
  const taken = new Set(selected.map((item) => item.model));
  const all = [...catalog.keys()].filter((id) => id === current || !taken.has(id));
  const scope = new Set(ctx.scopedModels.map(({ model }) => `${model.provider}/${model.id}`));
  all.sort((a, b) => Number(b === current) - Number(a === current) || a.localeCompare(b));

  const scoped = all.filter((id) => scope.has(id));

  return ctx.ui.custom<string | undefined>(
    (tui, theme, keys, done) => {
      let limited = scoped.length > 0 && (!current || scope.has(current));
      const search = new Input();
      const frame = new Container();
      const title = new Text("", 0, 0);
      const body = new Container();
      const detail = new Text("", 0, 0);

      const hints = {
        render: (width: number) =>
          footer(theme, width, [
            "Type to filter",
            "↑↓ move",
            ...(scoped.length ? ["Tab scope"] : []),
            "Enter select",
            "Esc back",
          ]),
        invalidate: () => {},
      };

      function show(preferred?: string) {
        const query = search.getValue();
        const source = limited ? scoped : all;

        const matches = query
          ? fuzzyFilter(source, query, (id) => `${id} ${catalog.get(id)}`)
          : source;

        const rows = matches.map((value) => {
          const slash = value.indexOf("/");
          const mark = value === current ? theme.fg("accent", "✓ ") : "  ";

          return {
            value,
            label:
              mark + value.slice(slash + 1) + theme.fg("muted", `  [${value.slice(0, slash)}]`),
          };
        });

        const list = new SelectList(rows, 10, {
          ...getSelectListTheme(),
          noMatch: () => theme.fg("muted", "  No matching models"),
        });

        list.setSelectedIndex(matches.indexOf(preferred ?? ""));
        body.clear();
        body.addChild(list);
        title.setText(
          theme.bold(current ? "Change adversary" : "Add adversary") +
            (scoped.length
              ? theme.fg("muted", limited ? "   Scoped models" : "   All models")
              : ""),
        );

        return list;
      }

      let list = show(current);

      for (const child of [
        new DynamicBorder(),
        new Spacer(1),
        title,
        search,
        new Spacer(1),
        body,
        new Spacer(1),
        detail,
        hints,
        new DynamicBorder(),
      ]) {
        frame.addChild(child);
      }

      function handleInput(data: string) {
        const id = list.getSelectedItem()?.value;

        if (keys.matches(data, "tui.select.cancel")) {
          done(undefined);
        } else if (keys.matches(data, "tui.select.confirm")) {
          if (id) {
            done(id);
          }
        } else if (scoped.length && keys.matches(data, "tui.input.tab")) {
          limited = !limited;
          list = show(id);
        } else {
          const before = search.getValue();
          search.handleInput(data);

          if (before === search.getValue()) {
            list.handleInput(data);
          } else {
            list = show();
          }
        }

        tui.requestRender();
      }

      return {
        capturesViewportInput: true,
        render(width: number) {
          const id = list.getSelectedItem()?.value;
          detail.setText(id ? theme.fg("muted", `  ${catalog.get(id)}`) : "");

          return frame.render(width);
        },
        invalidate: () => frame.invalidate(),
        handleInput,
        get focused() {
          return search.focused;
        },
        set focused(value: boolean) {
          search.focused = value;
        },
      };
    },
    { blocked: { kind: "question", message: "Choose an adversary" } },
  );
}

type Row = "mode" | "primary" | "maxFixPasses" | "maxAttemptsPerFinding" | number;

function isModel(row: Row): row is number {
  return Number.isInteger(row);
}

function adjust(config: Config, others: Adversary[], row: Row, step: number) {
  if (row === "mode") {
    config.defaultMode = config.defaultMode === "review" ? "loop" : "review";
  } else if (row === "primary") {
    config.primaryThinking = cycle(config.primaryThinking, step);
  } else if (row === "maxFixPasses" || row === "maxAttemptsPerFinding") {
    config[row] = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, config[row] + step));
  } else {
    const target = others[row]!;
    const level = cycle(target.thinking ?? "inherit", step);
    target.thinking = level === "inherit" ? undefined : level;
  }
}

function rowHints(row: Row, others: Adversary[]) {
  if (isModel(row)) {
    return others[row]
      ? ["Enter change", "←→ thinking", "Backspace remove"]
      : ["Enter add adversary"];
  }

  const labels = {
    mode: "mode",
    primary: "thinking",
    maxFixPasses: "fix passes",
    maxAttemptsPerFinding: "fixes per issue",
  };

  return ["←→ " + labels[row], "a change model", "Enter start"];
}

function initialReviewers(config: Config, provider: string, catalog: Catalog) {
  const candidates = suggestions.get(provider) ?? [fable, ...astra];
  const suggested = candidates.find((item) => catalog.has(item.model));
  const preset = config.adversaries[provider] ?? (suggested ? [suggested] : []);

  return structuredClone(preset);
}

async function pickSettings(
  ctx: ExtensionContext,
  provider: string,
  primary: string,
  session: string,
) {
  const config = loadSettings("review", Config);

  if (!validLimits(config)) {
    throw new Error("Set review.maxFixPasses or review.maxAttemptsPerFinding above zero.");
  }

  const catalog: Catalog = new Map(
    ctx.modelRegistry.getAvailable().map((m) => [`${m.provider}/${m.id}`, m.name || m.id]),
  );

  const others = initialReviewers(config, provider, catalog).filter(
    (item) => item.model !== primary,
  );

  const name = catalog.get(primary) ?? primary;
  catalog.delete(primary);
  let changedModels = false;
  let cursor = 0;

  function rows(): Row[] {
    const result: Row[] = ["mode", "primary", ...others.keys()];

    if (
      others.length === 0 ||
      [...catalog.keys()].some((id) => !others.some((item) => item.model === id))
    ) {
      result.push(others.length);
    }

    if (config.defaultMode === "loop") {
      result.push("maxFixPasses", "maxAttemptsPerFinding");
    }

    return result;
  }

  function save() {
    // Saving unrelated settings must not lock in a suggested model.
    if (changedModels) {
      config.adversaries[provider] = others;
    }

    saveSetting("review", config);
    ctx.ui.notify("Review defaults saved.");
  }

  function remove(row: Row) {
    if (isModel(row) && others[row]) {
      others.splice(row, 1);
      changedModels = true;
      cursor = Math.min(cursor, rows().length - 1);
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

          const size = Math.max(1, Math.min(35, width - visibleWidth(effort) - 2));
          const badge = muted(`  [${source}]`);

          const model =
            visibleWidth(label + badge) <= size ? label + badge : truncateToWidth(label, size);

          return model + " ".repeat(size - visibleWidth(model) + 2) + effort;
        }

        function modeLine(width: number) {
          const loop = config.defaultMode === "loop";
          const read = loop ? muted("○ Review only") : accent(theme.bold("● Review only"));

          const fix = loop
            ? theme.fg("warning", theme.bold("● Review & fix"))
            : muted("○ Review & fix");

          if (width < 31) {
            return loop ? fix : read;
          }

          return read + "    " + fix;
        }

        function fields(row: Row, width: number) {
          if (row === "mode") {
            return ["Mode", modeLine(width)] as const;
          }

          if (row === "primary") {
            return ["Primary", modelLine(primary, name, config.primaryThinking, width)] as const;
          }

          if (row === "maxFixPasses") {
            return ["Fix passes", String(config.maxFixPasses || "Off")] as const;
          }

          if (row === "maxAttemptsPerFinding") {
            return ["Fixes per issue", String(config.maxAttemptsPerFinding || "Off")] as const;
          }

          return adversaryFields(row, width);
        }

        function adversaryFields(row: number, width: number) {
          const item = others[row];

          if (!item) {
            return [
              others.length ? "" : "Adversary",
              muted(others.length ? "+ Add adversary" : "None   + Add adversary"),
            ] as const;
          }

          const label = catalog.get(item.model);

          const value = label
            ? modelLine(item.model, label, item.thinking ?? "inherit", width)
            : theme.fg("error", item.model + " unavailable");

          return [others.length > 1 ? `Adversary ${row + 1}` : "Adversary", value] as const;
        }

        function help(row: Row, width: number) {
          const lines = footer(theme, width, [
            "↑↓ move",
            ...rowHints(row, others),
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
          const row = options[cursor]!;
          const lines = [...border.render(width), ""];
          const start = Math.max(0, Math.min(cursor - 4, options.length - 9));
          const column = width >= 62 ? 18 : 16;

          for (const [i, key] of options.slice(start, start + 9).entries()) {
            const [label, value] = fields(key, Math.max(1, width - column - 2));
            const selected = start + i === cursor;

            const left = selected
              ? accent("→ " + theme.bold(label.padEnd(column)))
              : "  " + muted(label.padEnd(column));

            if (key === "maxFixPasses") {
              lines.push("");
            }

            lines.push(left + value);
          }

          lines.push("", ...help(row, width), ...border.render(width));

          return lines.map((line) => truncateToWidth(line, width));
        }

        function submit(row: Row, persist: boolean) {
          if (!persist && isModel(row)) {
            done(row);

            return;
          }

          if (!validLimits(config)) {
            return;
          }

          if (persist) {
            save();
          } else {
            done("start");
          }
        }

        function change(row: Row, data: string) {
          if (matchesKey(data, "tab") && !isModel(row) && row !== "primary") {
            return;
          }

          if (isModel(row) && (!others[row] || matchesKey(data, "space"))) {
            done(row);

            return;
          }

          adjust(config, others, row, matchesKey(data, "left") ? -1 : 1);

          if (isModel(row)) {
            changedModels = true;
          }
        }

        function handleInput(data: string) {
          const options = rows();
          const row = options[cursor]!;

          if (keys.matches(data, "tui.select.cancel")) {
            done(undefined);
          } else if (keys.matches(data, "tui.select.confirm")) {
            submit(row, false);
          } else if (keys.matches(data, "app.models.save")) {
            submit(row, true);
          } else if (keys.matches(data, "tui.select.up")) {
            cursor = (cursor + options.length - 1) % options.length;
          } else if (keys.matches(data, "tui.select.down")) {
            cursor = (cursor + 1) % options.length;
          } else if (matchesKey(data, "a")) {
            done(isModel(row) ? row : 0);
          } else if (matchesKey(data, "backspace")) {
            remove(row);
          } else if (adjustKeys.some((key) => matchesKey(data, key))) {
            change(row, data);
          }

          tui.requestRender();
        }

        return { render, handleInput, invalidate: () => border.invalidate() };
      },
      { blocked: { kind: "question", message: "Choose review settings" } },
    );
  }

  for (;;) {
    const action = await menu();

    if (action === undefined) {
      return undefined;
    }

    if (action === "start") {
      return { config, others };
    }

    const model = await chooseModel(ctx, catalog, others, action);

    if (!model) {
      continue;
    }

    cursor = 0;

    if (model !== others[action]?.model) {
      others[action] = { model, thinking: others[action]?.thinking };
      changedModels = true;
    }
  }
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

  const session = pi.getThinkingLevel();
  const choice = await pickSettings(ctx, provider, primary, session);

  if (!choice) {
    return undefined;
  }

  const { config, others } = choice;
  const { primaryThinking, maxFixPasses, maxAttemptsPerFinding } = config;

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
