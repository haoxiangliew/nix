import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import type {
  CompactionEntry,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { SubagentsService } from "@gotgenes/pi-subagents";

import { contentText } from "@earendil-works/pi-ai";
import { sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";
import { basename, resolve } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { runningTasks, timedOut } from "../agents/pending-work.ts";
import { errorMessage, oneLine, untildify } from "../core/index.ts";

const MAX_LABEL = 160;

const HISTORY =
  "The full conversation is in $PI_SESSION_FILE. To find exact details that this summary leaves out, run `rg -o '.{0,300}PATTERN.{0,300}' \"$PI_SESSION_FILE\"`. Do not read the whole file.";

const SKILL_BLOCK = /<skill name="[^"]+" location="([^"]+)">/g;

const ReadCall = Type.Object({ path: Type.String() });

const SkillList = Type.Object({ skills: Type.Array(Type.String()) });

function readSkills(message: AssistantMessage, succeeded: Set<string>, cwd: string): string[] {
  return message.content.flatMap((block) => {
    if (
      block.type !== "toolCall" ||
      block.name.toLowerCase() !== "read" ||
      !succeeded.has(block.id) ||
      !Value.Check(ReadCall, block.arguments)
    ) {
      return [];
    }

    const path = resolve(cwd, untildify(block.arguments.path));

    return basename(path) === "SKILL.md" ? [path] : [];
  });
}

function mentionedSkills(message: UserMessage): string[] {
  return [...contentText(message.content, "").matchAll(SKILL_BLOCK)].map((match) => match[1]!);
}

export function loadedSkills(
  entries: SessionEntry[],
  compaction: CompactionEntry | null,
  cwd: string,
): string[] {
  const details = compaction?.details;
  const earlier = Value.Check(SkillList, details) ? details.skills : [];

  const messages = entries.flatMap((entry) => sessionEntryToContextMessages(entry));

  const succeeded = new Set(
    messages.flatMap((message) =>
      message.role === "toolResult" && !message.isError ? [message.toolCallId] : [],
    ),
  );

  const loaded = messages.flatMap((message) => {
    if (message.role === "assistant") {
      return readSkills(message, succeeded, cwd);
    }

    return message.role === "user" ? mentionedSkills(message) : [];
  });

  return [...new Set([...earlier, ...loaded])].toSorted();
}

function section(title: string, lines: string[]): string[] {
  return lines.length > 0 ? [`${title}\n${lines.map((line) => `- ${line}`).join("\n")}`] : [];
}

function taskLines(session: string, warn: (message: string) => void): string[] {
  try {
    return runningTasks(session).map(({ id, label }) => oneLine(`${id}: ${label}`, MAX_LABEL));
  } catch (error) {
    // Throwing here would discard a paid summary.
    if (!timedOut(error)) {
      warn(`Can't list running tasks in the summary: ${errorMessage(error)}`);
    }

    return ["Unknown, because the check failed. List background tasks before starting new ones."];
  }
}

function subagentLines(subagents: SubagentsService | undefined): string[] {
  return (subagents?.listAgents() ?? [])
    .filter(({ status }) => status === "queued" || status === "running")
    .map(({ id, type, description, status }) =>
      oneLine(`${id} (${type}, ${status}): ${description}`, MAX_LABEL),
    );
}

export function formatActiveState(
  session: ExtensionContext["sessionManager"],
  subagents: SubagentsService | undefined,
  skills: string[],
  warn: (message: string) => void,
): string {
  const sections = [
    ...section(
      "Background tasks still running. Do not start duplicates:",
      taskLines(session.getSessionId(), warn),
    ),
    ...section("Subagents still running. Do not start duplicates:", subagentLines(subagents)),
    ...section("Skills loaded earlier. Read one again before relying on it:", skills),
    ...(session.getSessionFile() ? [HISTORY] : []),
  ];

  return sections.length > 0
    ? `\n\n<active-state>\nAs of this compaction:\n\n${sections.join("\n\n")}\n</active-state>`
    : "";
}
