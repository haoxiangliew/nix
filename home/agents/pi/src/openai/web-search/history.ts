import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

import { approxTokens, truncateText } from "./truncate.ts";

// Ports codex-rs/ext/web-search/src/history.rs.

const ASSISTANT_CONTEXT_TOKEN_LIMIT = 1000;

interface Message {
  type: "message";
  role: "user" | "assistant";
  content: { type: Part; text: string }[];
}

type Part = "input_text" | "output_text";

function texts(content: UserMessage["content"] | AssistantMessage["content"]): string[] {
  return Array.isArray(content)
    ? content.flatMap((part) => (part.type === "text" && part.text ? [part.text] : []))
    : [content];
}

function message(entry: SessionEntry): Message | undefined {
  if (entry.type !== "message") {
    return undefined;
  }

  const agentMessage = entry.message;

  if (agentMessage.role !== "user" && agentMessage.role !== "assistant") {
    return undefined;
  }

  const { role } = agentMessage;
  const type: Part = role === "user" ? "input_text" : "output_text";
  const content = texts(agentMessage.content).map((text) => ({ type, text }));

  // Unlike Codex, a user message with only images still counts as a turn.
  return content.length > 0 || role === "user" ? { type: "message", role, content } : undefined;
}

function retainLastTwoUserTurns(messages: Message[]): Message[] {
  const users = messages.flatMap((item, index) => (item.role === "user" ? [index] : []));
  const last = users.at(-1);

  if (last === undefined) {
    return [];
  }

  return messages.slice(users.at(-2) ?? last, last + 1);
}

function limitAssistantText(messages: Message[]): Message[] {
  let remaining = ASSISTANT_CONTEXT_TOKEN_LIMIT;

  return messages.flatMap((item) => {
    if (item.role === "user") {
      return item.content.length > 0 ? [item] : [];
    }

    const content = item.content.flatMap((part) => {
      if (remaining === 0) {
        return [];
      }

      const count = approxTokens(Buffer.byteLength(part.text));

      if (count <= remaining) {
        remaining -= count;

        return [part];
      }

      const text = truncateText(part.text, { mode: "tokens", limit: remaining });

      remaining = 0;

      return [{ ...part, text }];
    });

    return content.length > 0 ? [{ ...item, content }] : [];
  });
}

export function recentInput(entries: readonly SessionEntry[]): Message[] | undefined {
  const messages = entries.flatMap((entry) => message(entry) ?? []);
  const recent = limitAssistantText(retainLastTwoUserTurns(messages));

  return recent.length > 0 ? recent : undefined;
}
