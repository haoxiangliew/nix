# pi extensions

[pi](https://pi.dev) extensions and themes, installed in `~/.pi/agent` by `home/agents/default.nix`.

## Configure

Set `programs.pi-coding-agent.settings` in `home/agents/default.nix`, rebuild and run `/reload`. Invalid settings disable the affected extension.

Log in with `/login anthropic` and `/login openai-codex`. Run `/reload` after changing accounts.

## Patches

The build fails if an update breaks a patch in `patches/`. `nix flake update codex` updates the Codex prompts, except the pinned suggestion prompt.

## Extensions

### `anthropic/`

Uses your Claude plan. Supports macOS ARM64 and Linux x86-64. On non-Enterprise plans, pi stops after the first reply that uses usage credits.

### `attention.ts`

Notifies you when pi finishes or needs input. Esc suppresses the notification.

| Key                 | Default | Meaning                            |
| ------------------- | ------- | ---------------------------------- |
| `attention.title`   | `"pi"`  | Notification title                 |
| `attention.delayMs` | `1000`  | How long pi waits before notifying |

### `auto-mode.ts`

A model reviews tool calls that the rules in `home/agents/default.nix` don't allow.

| Key                                     | Default                              | Meaning                                            |
| --------------------------------------- | ------------------------------------ | -------------------------------------------------- |
| `autoMode.models`                       | `["openai-codex/codex-auto-review"]` | Reviewers. The first one with credentials is used. |
| `autoMode.reasoning`                    | `"low"`                              | Reasoning for the second stage                     |
| `autoMode.firstStage`                   | `true`                               | Run the one-word first stage                       |
| `autoMode.timeoutMs`                    | `30000`                              | Timeout per model call, including retries          |
| `autoMode.maxRetries`                   | `3`                                  | Retries per model call                             |
| `autoMode.retryDelayMs`                 | `250`                                | Wait before the first retry                        |
| `autoMode.maxRetryDelayMs`              | `2000`                               | Longest wait between retries                       |
| `autoMode.maxDenials`                   | `3`                                  | Denials in a row before pi asks you                |
| `autoMode.environment`                  | `[]`                                 | Trusted organizations, domains and services        |
| `autoMode.context.messageTokens`        | `5000`                               | Limit per user message                             |
| `autoMode.context.toolCallTokens`       | `1000`                               | Limit per tool call                                |
| `autoMode.context.threadTokens`         | `30000`                              | Review thread size before it starts over           |
| `autoMode.investigation.maxCommands`    | `5`                                  | Programs the reviewer may run. `0` turns this off. |
| `autoMode.investigation.timeoutMs`      | `10000`                              | Timeout per program                                |
| `autoMode.investigation.totalTimeoutMs` | `60000`                              | Time for the second stage                          |
| `autoMode.investigation.outputTokens`   | `2000`                               | Output kept per program                            |

### `compaction.ts`

Writes compaction summaries in the background and compacts idle sessions before their cache expires. `openai-codex` skips the idle actions.

| Key                            | Default  | Meaning                                                     |
| ------------------------------ | -------- | ----------------------------------------------------------- |
| `summaryFork.compactAt`        | `0.9`    | Fraction of the context window that triggers compaction     |
| `summaryFork.precompute`       | `true`   | Write the summary before the threshold                      |
| `summaryFork.idle.minTokens`   | `150000` | Minimum context size for idle actions and `/fast` estimates |
| `summaryFork.idle.warmMinutes` | `240`    | Minutes to refresh an idle cache. `0` disables refreshes.   |
| `summaryFork.idle.compact`     | `true`   | Compact when refreshes stop. `false` lets the cache expire. |

### `editor.ts`

While pi is working:

| Key         | Action                                              |
| ----------- | --------------------------------------------------- |
| Enter       | Send after the current tools finish                 |
| Enter twice | Stop pi and send now. This also ends a review loop. |
| Alt+Enter   | Send when pi finishes                               |

### `fast/`

Supports `anthropic`, `openai`, `openai-codex` and `fluidstack`.

| Command                 | Effect                                                                                 |
| ----------------------- | -------------------------------------------------------------------------------------- |
| `/fast`                 | Choose a speed. Enter applies it to the session. Ctrl+S saves it as the model default. |
| `/fast off`             | Use standard speed.                                                                    |
| `/fast on`              | Use Anthropic fast mode or OpenAI priority.                                            |
| `/fast ultrafast`       | Use OpenAI ultrafast where offered, fast elsewhere.                                    |
| `--fast`, `--ultrafast` | Set the startup speed.                                                                 |

| Key                            | Default                  | Meaning                                       |
| ------------------------------ | ------------------------ | --------------------------------------------- |
| `fast.beta`                    | `"fast-mode-2026-02-01"` | `anthropic-beta` header for fast mode         |
| `fast.costMultiplier`          | `2`                      | Price multiple for Anthropic fast replies     |
| `fast.ultrafastCostMultiplier` | `6`                      | Price multiple for ultrafast OpenAI replies   |
| `fastMode`                     | `{}`                     | Speed by `provider/id`. Omit a model for off. |

### `fluidctl/`

Claude, OpenAI and Gemini models from Fluidstack's LLM gateway, as `fluidstack/<model>`.

| Command             | Effect                                                              |
| ------------------- | ------------------------------------------------------------------- |
| `/login fluidstack` | Sign in with Okta. Over SSH, paste the address the browser ends on. |

### `herdr/` and `rex/`

Tools for running agents and commands in panes. Pi loads the set for the current server, herdr or [Rex](https://www.superlogical.com/rex).

| Herdr                   | Rex                   | Action                                      |
| ----------------------- | --------------------- | ------------------------------------------- |
| `herdr_start`           | `rex_start`           | Start an agent                              |
| `herdr_worktree`        | `rex_worktree`        | Open or create a worktree                   |
| `herdr_worktree_remove` | `rex_worktree_remove` | Remove a worktree and keep its branch       |
| `herdr_watch`           | `rex_watch`           | Send a prompt or keys, or wait for an agent |
| `herdr_run`             | `rex_run`             | Run a command                               |
| `herdr_read`            | `rex_read`            | Read agent state or pane output             |
| `herdr_agents`          | `rex_agents`          | List agents                                 |
| `herdr_close`           | `rex_close`           | Close a pane                                |
| `herdr_focus`           | `rex_focus`           | Switch to a pane                            |

`herdr --machine` is not supported.

In Rex, address another session's pane as `session/name`. Focusing it requires Remote Control. Copies go to the device running the Rex app. Set `PI_CLIPBOARD_OSC52=0` to copy on the host.

Manage Rex worktrees from the command palette or with `rex do ~/.config/rex/worktree.lua --action NAME`:

| Action                    | Effect                                                       |
| ------------------------- | ------------------------------------------------------------ |
| `worktree_open`           | Pick a worktree, or pass `branch` or `path`. Ctrl+X removes. |
| `worktree_remove_current` | Remove this tab's worktree                                   |
| `worktree_remove`         | Remove by `branch` or `path`. `force` discards changes.      |
| `worktree_list`           | List worktrees and tabs                                      |

Worktrees go in `~/Developer/.rex/worktrees`. Set `directory` in `~/.config/rex/worktree.json` to change it.

### `mcp-servers/`

Loads `.mcp.json` from each folder between the configured root and the session directory, in trusted projects. Nearer files win. `~/.pi/agent/mcp.json` overrides them all. Values support `${VAR}` and `${VAR:-default}`.

| Key                  | Default | Meaning                       |
| -------------------- | ------- | ----------------------------- |
| `mcpAncestors.roots` | `[]`    | Folders to start loading from |

Your Claude and ChatGPT connectors are in `/mcp`, off by default. Enable one there for the session, or in `.mcp.json` to keep it on:

```json
{
  "mcpServers": {
    "claude-google-drive": { "enabled": true },
    "chatgpt-github": { "enabled": true }
  }
}
```

These entries also accept `exposure` and `toolExposure`. Run `/reload` after adding a connector.

### `openai/`

Requires `/login openai-codex`. Labels Daybreak models in `/model` and adds the `web_run` search tool for every model.

| Key                           | Default           | Meaning                                                |
| ----------------------------- | ----------------- | ------------------------------------------------------ |
| `webSearch.model`             | `"gpt-6.3-astra"` | Search model for sessions on other providers           |
| `webSearch.mode`              | `"cached"`        | `cached`, `indexed` or `live`                          |
| `webSearch.userLocation`      | none              | Object with `country`, `region`, `city` and `timezone` |
| `webSearch.searchContextSize` | none              | `low`, `medium` or `high`                              |
| `webSearch.allowedDomains`    | none              | Domains to search. `[]` allows none.                   |

### `prompt-suggestion.ts`

Suggests your next message. Tab or Right accepts it without sending. Esc dismisses it. Each suggestion costs one model request.

| Key                        | Default | Meaning                            |
| -------------------------- | ------- | ---------------------------------- |
| `promptSuggestion.enabled` | `true`  | Suggest a message after each reply |

### `prompt-sections.ts`

Keeps the system prompt cached when other extensions add instructions. Load it last in `packages`.

### `recap.ts`

Shows a recap when pi is idle. `/recap` shows it now. Each recap costs one model request.

| Key             | Default | Meaning                                                  |
| --------------- | ------- | -------------------------------------------------------- |
| `recap.minutes` | `30`    | Idle minutes before the recap. `0` leaves only `/recap`. |

### `review/`

```text
/review [prompt]
/end-review
```

Omit `prompt` to open the editor, then pick a mode:

| Mode                  | Effect                                                                                        |
| --------------------- | --------------------------------------------------------------------------------------------- |
| Review Once           | List the findings                                                                             |
| Review & Fix Loop     | Fix the findings and review again until the verdict is `correct`                              |
| Review & Collect Loop | Review again as if the findings were fixed until the verdict is `correct`, then list them all |

Messages steer the current step.

`/end-review`, Esc or switching branches stops the loop and keeps the edits. `/review` can continue a stopped loop. Use `/tree` to read past rounds.

| Key                                       | Default                    | Meaning                                    |
| ----------------------------------------- | -------------------------- | ------------------------------------------ |
| `review.defaultMode`                      | `"once"`                   | `"once"`, `"fix-loop"` or `"collect-loop"` |
| `review.primaryThinking`                  | `"inherit"`                | Thinking level of the primary reviewer     |
| `review.maxFixPasses`                     | `5`                        | Passes in a fix loop. `0` for no limit.    |
| `review.maxAttemptsPerFinding`            | `2`                        | Attempts per finding. `0` for no limit.    |
| `review.maxCollectRounds`                 | `5`                        | Rounds in a collect loop                   |
| `review.reviewOnceAdversaries.<provider>` | `[]`                       | Extra reviewers for Review Once            |
| `review.adversaries.<provider>`           | First available suggestion | Extra reviewers for the loops              |

A fix loop needs at least one limit. List extra reviewers by session provider, as in `[{ "model": "provider/id", "thinking": "high" }]`. Use `[]` for none.

### `skill-mention.ts`

Type `$name` anywhere in a prompt to load a skill.

### `statusline.ts`

`statusline.segments` sets the items on each line. Default:

```nix
statusline.segments = [
  [ "talk" "autoMode" "model" "thinking" "fast" "cvp" "daybreak" "cwd" ]
  [ "context" "cost" "tokens" "speed" ]
];
```

`~` marks estimated tokens. `(sub)` means the plan is unknown. Select a model after `/login` to refresh it.

### `talk.ts`

Blocks edits so you can discuss first. Toggle with `/talk` or Shift+Tab, or start with `--talk`. Bash stays available.

| Key                 | Default             | Meaning                    |
| ------------------- | ------------------- | -------------------------- |
| `talk.prompt`       | none, required      | System instructions        |
| `talk.blockedTools` | `["edit", "write"]` | Tools blocked in talk mode |
