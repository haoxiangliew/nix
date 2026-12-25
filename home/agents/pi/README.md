# pi extensions

`home/agents/default.nix` installs [pi](https://pi.dev) extensions and themes in `~/.pi/agent`.

## Configure

Set `programs.pi-coding-agent.settings` in `home/agents/default.nix`. Apply the configuration and run `/reload`.

Pi reads `~/.pi/agent/settings.json`. Missing keys use the defaults below. Invalid settings disable the affected extension.

Packages added with `pi install` precede Nix packages. Activation uninstalls packages you remove from the Nix list.

## ChatGPT plan

Run `/login openai-codex`, then select `openai-codex/gpt-6.2-sol` in `/model`.

## Patches

The build fails if an update breaks a patch in `patches/`.

- `pi-subagents.patch` changes [pi-subagents](https://www.npmjs.com/package/@gotgenes/pi-subagents):
  - Explore defaults to the newest Haiku.
  - The review loop collects results without starting extra turns.
  - `spawn` can give one child extra registered tools, such as `review_report`.
  - A fuzzy model name, such as `sonnet`, picks the newest match.
- `pi-review.patch` runs [pi-review](https://github.com/earendil-works/pi-review)'s `/review` through `review/`.
- `pi-permission-system.patch` lets `auto-mode.ts` allow requests outside the project.
- `codex-prompts.patch` adapts [Codex](https://github.com/openai/codex)'s auto-review policy, web search descriptions and prompt suggestions. `nix flake update codex` fetches the latest, except the suggestion prompt, which `default.nix` pins.
- `mcp-spill.js` saves oversized MCP replies to disk and reports the path in the error.

## Extensions

### `anthropic/`

Sends Anthropic OAuth requests as `claude --print` from the Claude Code binary in [`@anthropic-ai/claude-agent-sdk`](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk), pinned in `package.json`. Pi blocks requests that it can't match. The installed Claude Code and its login are not used. Supports macOS ARM64 and Linux x86-64.

Run `/login anthropic`. Run `/reload` after changing accounts or updating pi.

On non-Enterprise plans, pi stops after the first reply that uses usage credits.

The account's Claude Code catalog supplies models and badges for `/model` and the status line. Cyber Verification Program accounts get Claude Mythos. Catalog additions and renames disable Anthropic model updates from pi.dev.

Files in `~/.pi/agent/extensions/anthropic-billing/`:

| File                   | Contents                                                                                      |
| ---------------------- | --------------------------------------------------------------------------------------------- |
| `claude-home/`         | The binary's config for pi's account: device ID and feature flags. Deleted on account change. |
| `source-identity.json` | Cached scan of the binary                                                                     |
| `model-catalog.json`   | Model catalog. Refreshed at most once an hour. `--offline` skips refreshes.                   |

### `attention.ts`

Pi notifies you when it finishes or needs input. Esc suppresses the notification. The agent asks for decisions through `ask_user_question` instead of ending a turn with a question.

Herdr and Rex show open dialogs as blocked. Rex shows pending tasks, subagents and pre-prompt compaction as working. Set `callback: false` for long-running services so Rex can show pi as idle.

| Key                 | Default | Meaning                            |
| ------------------- | ------- | ---------------------------------- |
| `attention.title`   | `"pi"`  | Notification title                 |
| `attention.delayMs` | `1000`  | How long pi waits before notifying |

### `auto-mode.ts`

The rules in `home/agents/default.nix` allow read-only tools, read-only commands and project writes. A model reviews other requests under Codex's auto-review policy. The reviewer trusts your instructions and answers to `ask_user_question`, not tool calls or output.

After a denial, the agent follows the safer alternative or asks you to approve one retry. Errors, some requests outside the project and denials beyond `autoMode.maxDenials` open the permission dialog.

| Key                                     | Default                              | Meaning                                                                  |
| --------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------ |
| `autoMode.models`                       | `["openai-codex/codex-auto-review"]` | Reviewer models as `provider/id`. The first one with credentials reviews |
| `autoMode.reasoning`                    | `"low"`                              | Reasoning for the second stage                                           |
| `autoMode.firstStage`                   | `true`                               | Run the one-word first stage                                             |
| `autoMode.timeoutMs`                    | `30000`                              | Timeout for each model call, including its retries                       |
| `autoMode.maxRetries`                   | `3`                                  | Retries per model call after a transient error                           |
| `autoMode.retryDelayMs`                 | `250`                                | Wait before the first retry                                              |
| `autoMode.maxRetryDelayMs`              | `2000`                               | Longest wait between retries                                             |
| `autoMode.maxDenials`                   | `3`                                  | Denials in a row before further denials open the dialog                  |
| `autoMode.environment`                  | `[]`                                 | Organizations, domains, and services the reviewer trusts                 |
| `autoMode.context.messageTokens`        | `5000`                               | Limit per user message                                                   |
| `autoMode.context.toolCallTokens`       | `1000`                               | Limit per tool call                                                      |
| `autoMode.context.threadTokens`         | `30000`                              | Review thread size before it starts over                                 |
| `autoMode.investigation.maxCommands`    | `5`                                  | Programs the assessment may run per review. `0` turns this off           |
| `autoMode.investigation.timeoutMs`      | `10000`                              | Timeout per program                                                      |
| `autoMode.investigation.totalTimeoutMs` | `60000`                              | Time for the whole second stage, checked before each model call          |
| `autoMode.investigation.outputTokens`   | `2000`                               | Output kept per program                                                  |

### `compaction.ts`

Pi compacts at `summaryFork.compactAt` or its own threshold, whichever is lower. Set pi's threshold per model with `compaction.modelOverrides`. Pi's built-in summarizer is the fallback, except when idle.

Idle refresh and idle compaction require a known, finite, positive cache lifetime. For large sessions with a one-hour cache, pi refreshes the cache and compacts before expiry. After sleep or shutdown, pi checks expiry before the next prompt. The status line includes refresh costs.

`openai-codex` skips both idle actions. `/compact` and the context threshold still apply.

| Key                            | Default  | Meaning                                                                                |
| ------------------------------ | -------- | -------------------------------------------------------------------------------------- |
| `summaryFork.compactAt`        | `0.9`    | Fraction of the context window that triggers compaction                                |
| `summaryFork.precompute`       | `true`   | Write the summary in the background before the threshold. Local models skip this.      |
| `summaryFork.idle.minTokens`   | `150000` | Minimum context size for idle actions and `/fast` estimates                            |
| `summaryFork.idle.warmMinutes` | `240`    | Minutes to refresh an idle cache. `0` disables refreshes.                              |
| `summaryFork.idle.compact`     | `true`   | Compact after refreshes stop or on resume after expiry. `false` lets the cache expire. |

### `editor.ts`

The prompt editor. With `tuiMode = "regular"`, the autocomplete menu opens above the prompt once the transcript fills the screen.

### `fast/`

Run `/fast` to choose a speed. Enter applies it to this session. Ctrl+S saves the model default.

| Command                 | Effect                                             |
| ----------------------- | -------------------------------------------------- |
| `/fast off`             | Use standard speed.                                |
| `/fast on`              | Use Anthropic fast mode or Codex priority.         |
| `/fast ultrafast`       | Use Codex ultrafast where offered, fast elsewhere. |
| `--fast`, `--ultrafast` | Set the startup speed.                             |

For large idle sessions, the picker compares switching now with compacting first. Estimates require a warm cache with a known, finite, positive lifetime.

`openai-codex` offers only account tiers. It skips cost estimates and compaction offers.

Anthropic fast mode requires an OAuth login. When a model or account can't use it, the status line says why, such as `fast (disabled by your organization)`.

| Key                            | Default                  | Meaning                                       |
| ------------------------------ | ------------------------ | --------------------------------------------- |
| `fast.beta`                    | `"fast-mode-2026-02-01"` | `anthropic-beta` header that enables it       |
| `fast.costMultiplier`          | `2`                      | Price multiple for Anthropic fast replies     |
| `fast.ultrafastCostMultiplier` | `6`                      | Price multiple for ultrafast Codex replies    |
| `fastMode`                     | `{}`                     | Speed by `provider/id`. Omit a model for off. |

### Pane tools

Pi uses the tools for the current server, either herdr or [Rex](https://www.superlogical.com/rex). Claude Code and Codex keep their skills. New agents leave focus unchanged. Both servers notify pi when agents finish, go idle, block or fail.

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

Herdr requires a local server. Pi does not support `herdr --machine`. Pending agents appear above the editor. Keys and slash commands return the agent's state and screen.

Herdr opens each worktree in its own workspace. Once the work is committed, pi removes worktrees it created. It discards changes only on request.

#### `rex/`

Rex opens each worktree in its own tab. `rex_start` and `rex_run` work across sessions. Copies from pi go to the clipboard of the device running the Rex app, through OSC 52. Set `PI_CLIPBOARD_OSC52=0` to copy on the host instead.

Rex lists agents that use its [Program Status Protocol](https://www.superlogical.com/rex/docs/build/program-status). The pane label is the agent name. Only terminals count as panes.

- Address another session's pane by `session/name` or block ID. A new `session` label creates a session. Cross-session focus requires Remote Control.
- `rex_start` closes the pane on exit. `rex_run` keeps it open until `rex_close`.
- `rex_run` uses `$SHELL -i -c` after shell hooks such as direnv. `wait_for` matches output after `--- rex_run ---`. If the command exits first, the call fails with its exit status.

Nix links [panes.lua and worktree.lua](../rex) into `~/.config/rex`. Worktrees default to `~/Developer/.rex/worktrees/<repository>/<branch>`. Set `directory` in `~/.config/rex/worktree.json` to change the root.

Use the Worktrees command palette or run `rex do ~/.config/rex/worktree.lua --action NAME`.

| Action                    | Usage                                                                                                                                                           |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worktree_open`           | Choose Worktrees… to open the fzf picker. Press Enter to open, type a new name to create or press Ctrl+X to remove. Pass `branch` or `path` to skip the picker. |
| `worktree_remove_current` | Choose Remove This Tab's Worktree to remove the worktree and close its tab.                                                                                     |
| `worktree_remove`         | Remove by `branch` or `path`. Use `force` to discard changes. Command line only.                                                                                |
| `worktree_list`           | List the repository's worktrees and tabs. Command line only.                                                                                                    |

### `mcp-ancestors.ts`

In trusted projects, pi loads `.mcp.json` files between the configured root and the session directory. Nearer files take precedence. `~/.pi/agent/mcp.json` overrides all project files. Values support `${VAR}` and `${VAR:-default}`.

| Key                  | Default | Meaning                                                       |
| -------------------- | ------- | ------------------------------------------------------------- |
| `mcpAncestors.roots` | `[]`    | Use the nearest configured ancestor of the session directory. |

### `openai/`

Both features need `/login openai-codex`.

#### Daybreak

On `openai-codex` requests, pi sets `access_programs.cyber` to `daybreak_red` or `daybreak_blue` when the account's model catalog marks the model `available`. It prefers Red. The `daybreak` status shows the program. `/model` labels models, as in `GPT-6 Sol (Daybreak Blue)`.

Pi caches labels in `~/.pi/agent/extensions/daybreak-catalog/model-catalog.json`, keyed by a hash of the ChatGPT account ID. `--offline` uses only that file. If the catalog fails, pi sends no program and retries after 30 seconds. The error codes `cyber_policy`, `access_program_not_enabled` and `daybreak_red_strong_session_required` show a hint.

#### Web search

`web_run` gives any model Codex's `web.run`. It calls the ChatGPT `codex/alpha/search` endpoint as the Codex CLI. One call can batch several commands.

| Command           | Effect                                                                |
| ----------------- | --------------------------------------------------------------------- |
| `search_query`    | Search the web. Each query takes optional `recency` and `domains`.    |
| `open`            | Open a source ID or URL, optionally at `lineno`.                      |
| `click`           | Follow link `id` on an opened page.                                   |
| `find`            | Find `pattern` on an opened page.                                     |
| `screenshot`      | Capture page `pageno` of an opened PDF. The service returns no image. |
| `response_length` | Set `short`, `medium` or `long` output.                               |

Like Codex, pi also passes the unlisted `time`, `weather`, `finance` and `sports` commands. Pi leaves out Codex's `literature_search_query` and `image_query`. The service rejects them with HTTP 403 and 429, and either error fails the whole call.

Source IDs such as `turn0search0` last for the session. Expand a call to read each source's text.

Each request sends the previous and current user messages and up to 1,000 tokens of assistant text between them. In `openai-codex` sessions, the session model searches and its catalog `truncation_policy` caps output. In other sessions, `webSearch.model` searches and pi caps output at 50 KB. Pi retries server and network errors 4 times and rejects redirects.

| Key                           | Default           | Meaning                                                |
| ----------------------------- | ----------------- | ------------------------------------------------------ |
| `webSearch.model`             | `"gpt-6.3-astra"` | Search model for sessions on other providers           |
| `webSearch.mode`              | `"cached"`        | `cached`, `indexed` or `live`                          |
| `webSearch.userLocation`      | none              | Object with `country`, `region`, `city` and `timezone` |
| `webSearch.searchContextSize` | none              | `low`, `medium` or `high`                              |
| `webSearch.allowedDomains`    | none              | Domains to search. `[]` allows none                    |

### `prompt-suggestion.ts`

Suggests your next message in the empty prompt. Each suggestion costs one model request.

| Key          | Action                 |
| ------------ | ---------------------- |
| Tab or Right | Accept without sending |
| Esc          | Dismiss                |

| Key                        | Default | Meaning                            |
| -------------------------- | ------- | ---------------------------------- |
| `promptSuggestion.enabled` | `true`  | Suggest a message after each reply |

### `prompt-sections.ts`

Load this extension last in `packages` to preserve the cached system prompt when other extensions add instructions.

### `skill-mention.ts`

Use `$name` anywhere in a prompt to load a skill. `/skill:name` works only at the start.

### `statusline.ts`

The first footer line shows the selected segments. The second shows other extension statuses. Invalid settings restore pi's default footer.

On narrow terminals, pi shortens or hides segments to fit.

- Omit `talk`, `autoMode` or `fast` to hide its status. `cvp` shows the Anthropic catalog badge. `daybreak` shows the Daybreak program.
- `tokens` counts input `↑` and output `↓` since your last message. `~` marks estimated output.
- `cost` shows session cost and plan. Pi reads the Codex plan from its login token and the Claude plan from its Anthropic login. Unknown plans keep their original names.
- After `/login`, select a model to refresh the plan. `(sub)` means the plan is pending or unavailable. Offline mode skips the lookup. Errors show a warning.

| Key                   | Default                  | Meaning                                                                                                                                            |
| --------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `statusline.segments` | all, in the order listed | Segments to show, in order. Any of `talk`, `autoMode`, `model`, `thinking`, `fast`, `cvp`, `daybreak`, `cwd`, `context`, `cost`, `tokens`, `speed` |

### `recap.ts`

Shows a short recap above the editor when pi is idle. Run `/recap` to show it now. Each recap costs one model request and stays out of the session.

| Key             | Default | Meaning                                                  |
| --------------- | ------- | -------------------------------------------------------- |
| `recap.minutes` | `3`     | Idle minutes before the recap. `0` leaves only `/recap`. |

### `review/`

```text
/review [prompt]
/end-review
```

Omit `prompt` to open the editor. Use `$name` to include a skill. Each review runs on its own session branch. Use `/tree` to read past rounds. Review navigation always keeps the current files.

- **Review only** works like pi-review: the review stays on its branch, and `/end-review` asks how to return.
- **Review & fix** fixes findings in the original session. The final report lists fixes, checks and remaining work from all rounds.

| Verdict           | Review & fix                                                       |
| ----------------- | ------------------------------------------------------------------ |
| `needs attention` | Fix blockers and in-scope follow-ups, including P3s. Review again. |
| `correct`         | Fix remaining follow-ups and verify locally. Do not review again.  |

Each later review rechecks the previous review's findings by ID and sees earlier dismissals with their evidence. It isn't told what the fix pass changed.

In **Review & fix**, the agent reports each step with `review_verdict` or `review_fixes`. A step waits for its background tasks and subagents, and accepts no report until they finish.

The status line shows `review · <round> · <step> · <n> fixed` while the loop runs.

The agent asks with `ask_user_question` instead of stopping. Messages and answers steer the current step. A prompt sent between steps runs before the next step.

These stop the loop and keep edits:

- `/end-review` or Esc, on the review branch or in the original session
- A session branch change
- A failed turn, or a review without a verdict

After a **Review & fix** loop stops, `/review` offers to continue it from the unfinished step or start a new one. A session keeps one stopped loop, in `<session>.review-loop.json` beside the session file. Forks start without it.

#### Settings

| Key                                       | Default                    | Values                             |
| ----------------------------------------- | -------------------------- | ---------------------------------- |
| `review.defaultMode`                      | `"review"`                 | `"review"` or `"loop"`             |
| `review.primaryThinking`                  | `"inherit"`                | Session level or override          |
| `review.maxFixPasses`                     | `5`                        | Fix passes per review              |
| `review.maxAttemptsPerFinding`            | `2`                        | Attempts per finding across passes |
| `review.reviewOnlyAdversaries.<provider>` | `[]`                       | Review only                        |
| `review.adversaries.<provider>`           | First available suggestion | Review & fix                       |

Set `0` to disable a limit. Keep at least one limit enabled for **Review & fix**. The per-finding limit skips only that issue. The loop stops when no eligible fixes remain or it reaches the pass limit. Neither limit implies approval.

#### Reviewers

The session model is the primary reviewer. Adversaries review in parallel. After one round of replies, the primary gives the verdict. `maxConcurrent` limits subagents only.

Adversaries submit each report and reply with `review_report`, listing the IDs of the findings they raise. In **Review & fix**, the verdict must queue or dismiss each of those findings, and a dismissal cites `path:line`.

Use `[]` for the primary alone or `[{ "model": "provider/id", "thinking": "high" }]` for one adversary. Omit `thinking` to inherit the session level.

**Add adversary** tries the current mode's saved list, or the other mode's list if none is set. If no saved model is available, it uses these preferences:

| Session provider | Adversary preference        |
| ---------------- | --------------------------- |
| `anthropic`      | Astra via Codex             |
| `openai-codex`   | Fable                       |
| Other            | Fable, then Astra via Codex |

The primary reviewer runs checks requested by skills. In auto mode, reviewer output cannot grant permissions or expand the review scope.

### `talk.ts`

Toggle talk mode with `/talk` or Shift+Tab. Use `--talk` at startup. Each branch remembers its setting. Talk mode adds `talk.prompt` and blocks `talk.blockedTools`. Bash stays available. Toggling invalidates the prompt cache on models that reject mid-conversation system messages.

| Key                 | Default             | Meaning                                        |
| ------------------- | ------------------- | ---------------------------------------------- |
| `talk.prompt`       | none, required      | System instructions set by `talkPrompt` in Nix |
| `talk.blockedTools` | `["edit", "write"]` | Tools blocked in talk mode                     |
