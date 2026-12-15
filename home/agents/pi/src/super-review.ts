// The session model must collect the results. Otherwise pi-subagents posts each result
// as a separate turn.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentsService } from "@gotgenes/pi-subagents";

import { DynamicBorder, getSelectListTheme, keyText } from "@earendil-works/pi-coding-agent";
import { Container, fuzzyFilter, Input, SelectList, Spacer, Text } from "@earendil-works/pi-tui";
import { getSubagentsService } from "@gotgenes/pi-subagents";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import { loadOrReport, saveSetting } from "./lib/core/index.ts";

const Adversary = Type.Object(
  {
    model: Type.String({ pattern: "^[^/\\s]+/\\S+$" }),
    thinking: Type.Optional(Type.Enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"])),
  },
  { additionalProperties: false },
);

type Adversary = Static<typeof Adversary>;

const Config = Type.Object(
  {
    adversaries: Type.Record(Type.String(), Type.Array(Adversary, { minItems: 1 }), {
      default: {},
    }),
    // The limit excludes final sign-off.
    rounds: Type.Integer({ minimum: 1, default: 3 }),
  },
  { additionalProperties: false, default: {} },
);

type Config = Static<typeof Config>;

const SUGGESTED_MODELS = new Map<string, string[]>([
  ["anthropic", ["openai-codex/gpt-6.3-astra", "openai/gpt-6.3-astra"]],
  ["openai", ["anthropic/claude-fable-5-2"]],
  ["openai-codex", ["anthropic/claude-fable-5-2"]],
]);

const REVIEW_PROMPT_EVENT = "review:prompt";

const ReviewPrompt = Type.Object({ prompt: Type.String(), freshSession: Type.Boolean() });

const NO_ADVERSARY = "No adversary";

const CUSTOM_ADVERSARIES = "Custom adversaries";

const CONTEXT_TYPE = "super-review";

function rules(limit: number): string {
  return `- Judge each finding by what the review instructions say to flag.
- Reply to each open finding with exactly one decision: accept, withdraw, or reject. For reject, cite file:line and explain why the review instructions exclude it. Without both, the rejection counts as acceptance.
- Apply the same rules to priorities. Use the priority levels in the review instructions.
- Agreement requires every reviewer to accept the finding.
- After ${limit} rounds, apply the deadlock rule. Drop findings any reviewer still rejects. Use the least severe proposed priority for unresolved ratings.`;
}

function adversaryBriefing(others: number, limit: number): string {
  return `${others === 1 ? "Another model" : `${others} other models`} ran the same review. The list below names the authors of findings you did not raise. Apply these rules:

${rules(limit)}

Each round, answer every open finding and priority you receive. Reviewers work in parallel and exchange replies in the next round. Confirm the final list and verdict or identify each point that misstates your position.`;
}

const ResumeCall = Type.Object({ resume: Type.String(), prompt: Type.String() });

type Pending = {
  service: SubagentsService;
  prompt: string;
  inheritContext: boolean;
  adversaries: Adversary[];
  reviewer: string;
  limit: number;
};

type Spawned = { id: string; model: string; rulesSent: boolean };

type Review = {
  service: SubagentsService;
  adversaries: Spawned[];
  reviewer: string;
  limit: number;
  consensusStarted: boolean;
};

function suggested(ctx: ExtensionContext, provider: string): Adversary[] | undefined {
  const available = new Set(
    ctx.modelRegistry.getAvailable().map((model) => `${model.provider}/${model.id}`),
  );

  const model = SUGGESTED_MODELS.get(provider)?.find((ref) => available.has(ref));

  return model === undefined ? undefined : [{ model }];
}

function presetLabel(preset: Adversary[]): string {
  const names = preset.map(({ model }) => model).join(", ");

  return `${preset.length === 1 ? "Adversary" : "Adversaries"} (${names})`;
}

function withThinking(models: string[], known: Adversary[]): Adversary[] {
  return models.map((model) => known.find((adversary) => adversary.model === model) ?? { model });
}

function pickModels(
  ctx: ExtensionContext,
  initial: string[],
  onSave: (models: string[]) => void,
): Promise<string[]> {
  const available = ctx.modelRegistry
    .getAvailable()
    .map((model) => `${model.provider}/${model.id}`);

  // Keep unavailable models checked until the user removes them.
  const models = [...new Set([...initial, ...available])].toSorted(
    (a, b) => Number(initial.includes(b)) - Number(initial.includes(a)) || a.localeCompare(b),
  );

  const checked = new Set(initial);
  const selection = () => models.filter((model) => checked.has(model));

  return ctx.ui.custom<string[]>((tui, theme, keybindings, done) => {
    const searchInput = new Input();
    const listContainer = new Container();
    const footer = new Text("");
    const container = new Container();
    const accent = (text: string) => theme.fg("accent", text);
    let unsaved = false;

    const listTheme = {
      ...getSelectListTheme(),
      scrollInfo: (text: string) => theme.fg("dim", text),
      noMatch: () => theme.fg("warning", "  No matching models"),
    };

    function showList(current: string | undefined): SelectList {
      const query = searchInput.getValue();

      const rows = models.map((model) => ({
        value: model,
        label: `${checked.has(model) ? "[x]" : "[ ]"} ${model}${available.includes(model) ? "" : " (unavailable)"}`,
      }));

      const shown = query ? fuzzyFilter(rows, query, (row) => row.value) : rows;
      const list = new SelectList(shown, Math.min(shown.length, 10), listTheme);

      list.setSelectedIndex(shown.findIndex((row) => row.value === current));
      listContainer.clear();
      listContainer.addChild(list);

      const hints = `Type to filter • ${keyText("tui.select.confirm")} toggle • ${keyText("app.models.save")} save • ${keyText("tui.select.cancel")} done • ${checked.size} selected`;

      footer.setText(theme.fg("dim", hints) + (unsaved ? theme.fg("warning", " (unsaved)") : ""));

      return list;
    }

    let selectList = showList(undefined);

    for (const child of [
      new DynamicBorder(accent),
      new Text(accent(theme.bold(CUSTOM_ADVERSARIES))),
      searchInput,
      new Spacer(1),
      listContainer,
      footer,
      new DynamicBorder(accent),
    ]) {
      container.addChild(child);
    }

    function toggle(model: string): void {
      if (!checked.delete(model)) {
        checked.add(model);
      }

      unsaved = true;
    }

    function handleInput(data: string): void {
      const current = selectList.getSelectedItem()?.value;
      const query = searchInput.getValue();

      if (keybindings.matches(data, "tui.select.cancel")) {
        done(selection());

        return;
      }

      if (keybindings.matches(data, "app.models.save")) {
        onSave(selection());
        unsaved = false;
      } else if (keybindings.matches(data, "tui.select.confirm") && current !== undefined) {
        toggle(current);
      } else {
        searchInput.handleInput(data);

        if (searchInput.getValue() === query) {
          selectList.handleInput(data);
        }
      }

      selectList = showList(selectList.getSelectedItem()?.value ?? current);
      tui.requestRender();
    }

    return {
      render: (width: number) => container.render(width),
      invalidate: () => container.invalidate(),
      handleInput,
      get focused() {
        return searchInput.focused;
      },
      set focused(value: boolean) {
        searchInput.focused = value;
      },
    };
  });
}

function reviewerInstructions({ adversaries, reviewer, limit }: Review): string {
  const subagents = adversaries.map(({ id, model }) => `- ${model}, subagent "${id}"`).join("\n");

  return `These models ran the same review as subagents:

${subagents}

Resolve every finding with all reviewers before publishing. The first message includes the rules automatically. Do not repeat them. Forward new user messages in your next reply because idle subagents miss them.

${rules(limit)}

Each round, all reviewers respond in parallel to the previous round.

1. Collect each review with get_subagent_result and wait: true. Report and exclude failed reviewers. If all fail, use your own review and stop.
2. Match findings only for the same defect on overlapping lines. Findings everyone raised count as agreed. All others remain open.
3. Call subagent for each reviewer with resume set to its ID and run_in_background: true. First send open findings it did not raise and name their authors. In later rounds, send your replies and the other reviewers' replies.
4. While they work, check the code and answer each open finding you did not raise.
5. Collect replies with get_subagent_result and wait: true. Drop findings their authors withdraw.
6. Repeat steps 3 to 5 for open issues only. Apply the deadlock rule after ${limit} rounds.
7. Resume each reviewer with run_in_background: true. Send the final list and verdict. Collect each reply with get_subagent_result and correct any misstatement of agreement.
8. Use the requested review format. Start by saying this review replaces the first and that any missing findings were dropped. Include the human reviewer callouts from every review. Name the author after each title. Use ${reviewer} for yourself. Mark deadlock decisions on findings and priorities. Give each side one sentence.`;
}

// After a failed start, no review will collect the other agents.
function spawnAll(spawn: Pending, sessionThinking: string): Spawned[] {
  const spawned: Spawned[] = [];

  try {
    for (const { model, thinking } of spawn.adversaries) {
      // A general-purpose agent without its own prompt inherits the session prompt and tools.
      const id = spawn.service.spawn("general-purpose", spawn.prompt, {
        description: "Super review adversary",
        model,
        thinkingLevel: thinking ?? sessionThinking,
        foreground: false,
        bypassQueue: true,
        inheritContext: spawn.inheritContext,
      });

      spawned.push({ id, model, rulesSent: false });
    }
  } catch (error) {
    for (const { id } of spawned) {
      spawn.service.abort(id);
    }

    throw error;
  }

  return spawned;
}

export default function (pi: ExtensionAPI) {
  let config: Config | undefined;
  let service: SubagentsService | undefined;
  let reviewPrompt: Static<typeof ReviewPrompt> | undefined;
  let pending: Pending | undefined;
  let review: Review | undefined;

  function loadConfig(ctx: ExtensionContext): void {
    config = loadOrReport(ctx, "Super review", "superReview", Config);
  }

  async function pickCustom(
    ctx: ExtensionContext,
    provider: string,
    preset: Adversary[],
  ): Promise<Adversary[]> {
    const models = await pickModels(
      ctx,
      preset.map(({ model }) => model),
      (selected) => {
        saveSetting(
          `superReview/adversaries/${provider}`,
          selected.length > 0 ? withThinking(selected, preset) : undefined,
        );
        loadConfig(ctx);
        ctx.ui.notify(`Default adversaries for ${provider}: ${selected.join(", ") || "none"}`);
      },
    );

    return withThinking(models, preset);
  }

  async function ask(
    ctx: ExtensionContext,
    provider: string,
    saved: Adversary[] | undefined,
  ): Promise<Adversary[] | undefined> {
    const preset = saved ?? suggested(ctx, provider);

    const option = await ctx.ui.select(
      "Adversaries:",
      preset === undefined
        ? [NO_ADVERSARY, CUSTOM_ADVERSARIES]
        : [NO_ADVERSARY, presetLabel(preset), CUSTOM_ADVERSARIES],
    );

    if (option === CUSTOM_ADVERSARIES) {
      const custom = await pickCustom(ctx, provider, preset ?? []);

      return custom.length > 0 ? custom : ask(ctx, provider, config?.adversaries[provider]);
    }

    return option === undefined || option === NO_ADVERSARY ? undefined : preset;
  }

  pi.on("session_start", async (_event, ctx) => {
    loadConfig(ctx);
    // Child sessions replace the shared service.
    service = getSubagentsService();
  });

  pi.events.on(REVIEW_PROMPT_EVENT, (data) => {
    Value.Assert(ReviewPrompt, data);
    reviewPrompt = data;
  });

  pi.on("input", async (event, ctx) => {
    const emitted = reviewPrompt;

    if (event.source !== "extension" || event.text !== emitted?.prompt) {
      return;
    }

    reviewPrompt = undefined;

    const session = ctx.model;
    const settings = config;

    if (settings === undefined || service === undefined || session === undefined) {
      return;
    }

    const adversaries =
      ctx.mode === "tui"
        ? await ask(ctx, session.provider, settings.adversaries[session.provider])
        : undefined;

    // A run that starts during the dialog invalidates the prompt.
    if (adversaries !== undefined && ctx.isIdle()) {
      pending = {
        service,
        prompt: event.text,
        inheritContext: !emitted.freshSession,
        adversaries,
        reviewer: `${session.provider}/${session.id}`,
        limit: settings.rounds * adversaries.length,
      };
    }
  });

  // Start after compaction but before agent_start. Then pi-subagents holds results until the run ends.
  pi.on("before_agent_start", async (event, ctx) => {
    if (event.messageType !== "user") {
      return;
    }

    const spawn = pending;

    pending = undefined;

    // Do not carry a rejected review prompt into the next run.
    if (spawn === undefined || event.prompt !== spawn.prompt) {
      return;
    }

    const adversaries = spawnAll(spawn, pi.getThinkingLevel());

    review = {
      service: spawn.service,
      adversaries,
      reviewer: spawn.reviewer,
      limit: spawn.limit,
      consensusStarted: false,
    };

    const names = adversaries.map(({ id, model }) => `${model} (${id})`).join(", ");

    ctx.ui.notify(`Adversary review started: ${names}.`, "info");
  });

  pi.on("input", async (event) => {
    const current = review;

    if (current !== undefined && event.source !== "extension") {
      await Promise.all(current.adversaries.map(({ id }) => current.service.steer(id, event.text)));
    }
  });

  // Collect results before pi-subagents posts them.
  pi.on("agent_before_settle", async (event) => {
    if (review === undefined || review.consensusStarted || event.outcome !== "completed") {
      return;
    }

    review.consensusStarted = true;

    const content = reviewerInstructions(review);

    return {
      entries: [{ type: "custom_message", customType: CONTEXT_TYPE, content, display: false }],
      continue: true,
    };
  });

  pi.on("agent_settled", async () => {
    const current = review;

    review = undefined;

    if (current === undefined) {
      return;
    }

    for (const { id } of current.adversaries) {
      current.service.abort(id);
    }
  });

  pi.on("tool_call", async (event) => {
    if (
      review === undefined ||
      event.toolName !== "subagent" ||
      !Value.Check(ResumeCall, event.input)
    ) {
      return;
    }

    const { resume, prompt } = event.input;
    const target = review.adversaries.find(({ id, rulesSent }) => id === resume && !rulesSent);

    if (target !== undefined) {
      target.rulesSent = true;
      event.input.prompt = `${adversaryBriefing(review.adversaries.length, review.limit)}\n\n---\n\n${prompt}`;
    }
  });
}
