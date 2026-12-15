# pi extensions

`home/agents/default.nix` installs these [pi](https://pi.dev) extensions, patches and theme in `~/.pi/agent`.

## Configure

Set `programs.pi-coding-agent.settings` in `home/agents/default.nix`. Apply the configuration, then run `/reload`.

Pi reads `~/.pi/agent/settings.json` and uses the defaults below for missing keys. Unknown keys and invalid values disable the affected extension.

Activation keeps packages added with `pi install` ahead of the Nix list. Removing a package from the list uninstalls it.

## ChatGPT plan

Run `/login openai-codex`, then select `openai-codex/gpt-6.2-sol` in `/model`.

## Patches

The build fails if an update breaks a patch in `patches/`.

- `pi-subagents.patch` changes [pi-subagents](https://www.npmjs.com/package/@gotgenes/pi-subagents):
  - Explore defaults to the newest Haiku.
  - The review loop collects results without starting extra turns.
  - A fuzzy model name, such as `sonnet`, picks the newest match.
- `pi-permission-system.patch` lets `auto-mode.ts` allow requests outside the project.
- `mcp-spill.js` saves oversized MCP replies to disk and reports the path in the error.

## Extensions

### `anthropic/`

Requires Claude Code on macOS ARM64 or Linux x86-64. Run `/reload` after updating pi or `claude`, or after switching accounts.

Pi matches the headers, system prompt and body signature of the installed `claude --print` for all Anthropic OAuth requests. It blocks requests it cannot match. On non-Enterprise plans, pi stops sending requests once a reply consumes usage credits.

Pi reads the account's Claude Code catalog, including Claude Mythos for Cyber Verification Program accounts. Catalog badges appear in `/model` and the status line. While the catalog adds or renames models, pi skips Anthropic updates from pi.dev.

Pi caches the catalog in `~/.pi/agent/extensions/anthropic-billing/model-catalog.json`. It refreshes at most once an hour. `--offline` skips refreshes.

### `attention.ts`

Pi notifies you when it finishes or needs input unless you canceled with Esc. Herdr and Rex show open questions and dialogs as blocked. Rex shows pending tasks, subagents and pre-prompt compaction as working.

Set `callback: false` for long-running services so Rex can show pi as idle.

The agent uses `ask_user_question` for decisions only you can make. It does not end a turn with a question in chat.

| Key                 | Default | Meaning                            |
| ------------------- | ------- | ---------------------------------- |
| `attention.title`   | `"pi"`  | Notification title                 |
| `attention.delayMs` | `1000`  | How long pi waits before notifying |

### `auto-mode.ts`

A model reviews tool requests for pi-permission-system. The rules in `home/agents/default.nix` allow read-only tools, read-only commands and project writes without review. The reviewer trusts your messages and answers to `ask_user_question`, not tool calls or output.

After a denial, the agent follows the reviewer's safer alternative or asks for approval before one retry. Errors, some requests outside the project and denials beyond `autoMode.maxDenials` open the permission dialog.

| Key                                     | Default                                                          | Meaning                                                                  |
| --------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `autoMode.models`                       | `["openai-codex/codex-auto-review", "openai/codex-auto-review"]` | Reviewer models as `provider/id`. The first one with credentials reviews |
| `autoMode.reasoning`                    | `"low"`                                                          | Reasoning for the second stage                                           |
| `autoMode.firstStage`                   | `true`                                                           | Run the one-word first stage                                             |
| `autoMode.timeoutMs`                    | `30000`                                                          | Timeout for each model call, including its retries                       |
| `autoMode.maxRetries`                   | `3`                                                              | Retries per model call after a transient error                           |
| `autoMode.retryDelayMs`                 | `250`                                                            | Wait before the first retry                                              |
| `autoMode.maxRetryDelayMs`              | `2000`                                                           | Longest wait between retries                                             |
| `autoMode.maxDenials`                   | `3`                                                              | Denials in a row before further denials open the dialog                  |
| `autoMode.environment`                  | `[]`                                                             | Organizations, domains, and services the reviewer trusts                 |
| `autoMode.context.messageTokens`        | `5000`                                                           | Limit per user message                                                   |
| `autoMode.context.toolCallTokens`       | `1000`                                                           | Limit per tool call                                                      |
| `autoMode.context.threadTokens`         | `30000`                                                          | Review thread size before it starts over                                 |
| `autoMode.investigation.maxCommands`    | `5`                                                              | Programs the assessment may run per review. `0` turns this off           |
| `autoMode.investigation.timeoutMs`      | `10000`                                                          | Timeout per program                                                      |
| `autoMode.investigation.totalTimeoutMs` | `60000`                                                          | Time for the whole second stage, checked before each model call          |
| `autoMode.investigation.outputTokens`   | `2000`                                                           | Output kept per program                                                  |

### `compaction.ts`

For compaction and `/tree`, pi summarizes a session copy with full tool results. It reuses the prompt cache when possible and omits thinking blocks Anthropic would discard.

Pi compacts at the end of a turn when context reaches `summaryFork.compactAt`. If the summary fails, automatic compaction waits. Manual compaction and branch summaries can use pi's own summarizer.

Idle refresh and compaction require a known, finite, positive cache lifetime. `openai-codex` skips both idle actions. `/compact` and the context threshold still work.

For large sessions with a one-hour cache, pi refreshes the cache during the idle period and compacts before expiry. If pi was closed or the machine was asleep, pi checks for expiry before the next prompt. The status line includes refresh costs.

| Key                            | Default  | Meaning                                                                                |
| ------------------------------ | -------- | -------------------------------------------------------------------------------------- |
| `summaryFork.compactAt`        | `0.9`    | Fraction of the context window that triggers compaction                                |
| `summaryFork.idle.minTokens`   | `150000` | Minimum context size for idle actions and `/fast` estimates                            |
| `summaryFork.idle.warmMinutes` | `240`    | Minutes to refresh an idle cache. `0` disables refreshes.                              |
| `summaryFork.idle.compact`     | `true`   | Compact after refreshes stop or on resume after expiry. `false` lets the cache expire. |

### `fast/`

Run `/fast` to choose a speed. Enter applies it to this session. Ctrl+S saves the model default.

| Command                 | Effect                                                    |
| ----------------------- | --------------------------------------------------------- |
| `/fast off`             | Use standard speed.                                       |
| `/fast on`              | Use Anthropic fast mode or OpenAI priority.               |
| `/fast ultrafast`       | Use OpenAI ultrafast on listed models and fast elsewhere. |
| `--fast`, `--ultrafast` | Set the startup speed.                                    |

For large idle sessions with a warm cache, the picker compares the cost of switching now with compacting first. Estimates require a known, finite, positive cache lifetime.

`openai-codex` uses only tiers in the account catalog. It skips rewrite estimates and compaction offers.

| Key                            | Default                                                        | Meaning                                       |
| ------------------------------ | -------------------------------------------------------------- | --------------------------------------------- |
| `fast.models`                  | `["claude-fable-5-2", "claude-mythos-5-2", "claude-opus-5-5"]` | Anthropic models that support fast mode       |
| `fast.beta`                    | `"fast-mode-2026-02-01"`                                       | `anthropic-beta` header that enables it       |
| `fast.costMultiplier`          | `2`                                                            | Price multiple for Anthropic fast replies     |
| `fast.ultrafastModels`         | `["gpt-6.3-astra", "gpt-6.2-sol"]`                             | `openai` models that support ultrafast        |
| `fast.ultrafastCostMultiplier` | `6`                                                            | Price multiple for ultrafast OpenAI replies   |
| `fastMode`                     | `{}`                                                           | Speed by `provider/id`. Omit a model for off. |

### Pane tools

Pi uses the tools for its current server, either herdr or [Rex](https://www.superlogical.com/rex). Claude Code and Codex keep their respective skills. Starting an agent leaves focus in the current pane. Both servers notify pi when an agent finishes, goes idle, blocks or fails.

| Herdr                   | Rex                   | Action                                                                          |
| ----------------------- | --------------------- | ------------------------------------------------------------------------------- |
| `herdr_start`           | `rex_start`           | Start an agent in a pane, tab or worktree with an optional task.                |
| `herdr_worktree`        | `rex_worktree`        | Open or create a worktree for inspection. Use the start tool to assign changes. |
| `herdr_worktree_remove` | `rex_worktree_remove` | Remove a worktree and close its workspace or tabs. Keep the branch.             |
| `herdr_watch`           | `rex_watch`           | Send a prompt or keys. With only an agent name, wait for it.                    |
| `herdr_run`             | `rex_run`             | Run a command in a pane or tab. Optionally wait for matching output.            |
| `herdr_read`            | `rex_read`            | Read agent state or recent pane output without blank lines or dividers.         |
| `herdr_agents`          | `rex_agents`          | List agents and identify pi's pane. Rex groups agents by session and tab.       |
| `herdr_close`           | `rex_close`           | Close a pane.                                                                   |
| `herdr_focus`           | `rex_focus`           | Switch to a pane on request.                                                    |

#### `herdr/`

Use the local server. Pi does not support `herdr --machine`. Herdr lists pending agents above the editor. Keys and slash commands return the agent's state and screen.

Each worktree has its own workspace in herdr's worktree directory. After you commit the work, pi removes worktrees it created. It discards changes only on request.

#### `rex/`

Rex opens each worktree in its own tab. Use `rex_start` and `rex_run` in any session.

Rex lists programs that report their state through the [Program Status Protocol](https://www.superlogical.com/rex/docs/build/program-status). Use the pane label as the agent name. Only terminals count as panes.

- Address another session's pane by `session/name` or block ID. A new `session` label creates a session. Cross-session focus requires Remote Control.
- `rex_start` closes the pane on exit. `rex_run` keeps it open until `rex_close`.
- `rex_run` uses `$SHELL -i -c` after shell hooks such as direnv. `wait_for` matches lines after `--- rex_run ---`. An earlier exit returns the command's exit status as an error.

Nix links [panes.lua and worktree.lua](../rex) into `~/.config/rex`. Set `directory` in `~/.config/rex/worktree.json` to change the worktree root. The default path is `~/Developer/.rex/worktrees/<repository>/<branch>`.

Use the Worktrees command palette or run `rex do ~/.config/rex/worktree.lua --action NAME`.

| Action                    | Usage                                                                                                                                                           |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worktree_open`           | Choose Worktrees… to open the fzf picker. Press Enter to open, type a new name to create or press Ctrl+X to remove. Pass `branch` or `path` to skip the picker. |
| `worktree_remove_current` | Choose Remove This Tab's Worktree to remove the worktree and close its tab.                                                                                     |
| `worktree_remove`         | Remove by `branch` or `path`. Use `force` to discard changes. Command line only.                                                                                |
| `worktree_list`           | List the repository's worktrees and tabs. Command line only.                                                                                                    |

### `mcp-ancestors.ts`

Trusted projects load `.mcp.json` files between the configured root and the session directory. Nearer files take precedence. `~/.pi/agent/mcp.json` overrides them all. Values support `${VAR}` and `${VAR:-default}`.

| Key                  | Default | Meaning                                                       |
| -------------------- | ------- | ------------------------------------------------------------- |
| `mcpAncestors.roots` | `[]`    | Use the nearest configured ancestor of the session directory. |

### `prompt-sections.ts`

Load this extension last in `packages` to preserve the cached system prompt when other extensions add instructions.

### `skill-mention.ts`

Use `$name` anywhere in a prompt to load a skill. `/skill:name` works only at the start.

### `statusline.ts`

The first footer line shows the selected segments. The second shows other extension statuses. Invalid settings restore pi's default footer.

- Omit `talk`, `autoMode` or `fast` to hide its status. `cvp` shows the Anthropic catalog badge.
- `tokens` counts input `↑` and output `↓` since your last message. `~` marks estimated output.
- `cost` shows session cost and the subscription plan. Pi reads the Codex plan from its login token and the Anthropic plan from `claude auth status`, which uses the CLI login. Unknown plans retain their original names.
- After `/login`, select a model to refresh the plan. `(sub)` means the plan is pending or unavailable, including with `--offline`. Lookup errors also show a warning.

| Key                   | Default                  | Meaning                                                                                                                                |
| --------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `statusline.segments` | all, in the order listed | Segments to show, in order. Any of `talk`, `autoMode`, `model`, `thinking`, `fast`, `cvp`, `cwd`, `context`, `cost`, `tokens`, `speed` |

### `review/`

`/review [prompt]` opens the editor if you omit the prompt. Use `$name` to load a skill.

- **Review only** reports findings without edits.
- **Review and fix in a loop** lets the original session fix blockers. Fresh reviewers check each pass for regressions. Follow-ups and human callouts never trigger edits.

`/end-review` stops the review and any active fix. New input, a model switch or a branch change does the same. Existing edits remain. A question stops the loop but stays open for your answer.

#### Picker

| Key          | Action                                                  |
| ------------ | ------------------------------------------------------- |
| Up / Down    | Select a row. Type to filter models.                    |
| Left / Right | Adjust the selected value.                              |
| Space        | Toggle the mode or an adversary.                        |
| Tab          | Cycle thinking levels.                                  |
| Enter / Esc  | Start or cancel the review.                             |
| Ctrl+S       | Save defaults. Other changes apply only to this review. |

#### Settings

| Key                             | Default                    | Values                                                                     |
| ------------------------------- | -------------------------- | -------------------------------------------------------------------------- |
| `review.defaultMode`            | `"review"`                 | `"review"` or `"loop"`                                                     |
| `review.primaryThinking`        | `"inherit"`                | Session level or a primary reviewer override                               |
| `review.maxFixPasses`           | `5`                        | Fix passes per review                                                      |
| `review.maxAttemptsPerFinding`  | `2`                        | Attempts per finding ID                                                    |
| `review.adversaries.<provider>` | First available suggestion | List of `{ "model", "thinking" }` entries. Use `[]` for the primary alone. |

Set either limit to `0` to disable it, but keep one enabled. Reviewers check the last pass. Remaining blockers prevent approval.

The session model decides the verdict. Adversaries inherit the session's thinking level unless you set `thinking`. Pi suggests the first available model or uses the primary alone.

| Session provider         | Adversary preference                                       |
| ------------------------ | ---------------------------------------------------------- |
| `anthropic`              | Astra via Codex, then Astra via the OpenAI API             |
| `openai`, `openai-codex` | Fable                                                      |
| Other                    | Fable, then Astra via Codex, then Astra via the OpenAI API |

Reviewers share `maxConcurrent`. A separate agent runs skills marked `metadata.review-check: "true"` once per round. Setup errors stop the review.

During fixes, auto mode trusts your original scope and mode selection, not reviewer output. Nix imports the rubric and fix instructions from [pi-review](https://github.com/earendil-works/pi-review).

### `talk.ts`

Toggle talk mode with `/talk` or Shift+Tab. Start pi with `--talk` to enable it. Each branch remembers its setting. Talk mode adds `talk.prompt` and blocks `talk.blockedTools`. Bash remains available. Toggling invalidates the prompt cache on models that cannot accept mid-conversation system messages.

| Key                 | Default             | Meaning                                        |
| ------------------- | ------------------- | ---------------------------------------------- |
| `talk.prompt`       | none, required      | System instructions set by `talkPrompt` in Nix |
| `talk.blockedTools` | `["edit", "write"]` | Tools blocked in talk mode                     |
