import type { ImageContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { contentText } from "@earendil-works/pi-ai";

export * from "./hint.ts";

interface Message {
  text: string;
  images: ImageContent[];
}

interface Queue {
  steers: Message[];
  followUps: Message[];
}

interface Delivery {
  now: Message;
  later: Message[];
}

const NOTE = "interject";

// Pi joins the messages it returns on abort with this.
const SEPARATOR = "\n\n";

function merge(messages: Message[], text: string): Message {
  return { text, images: messages.flatMap(({ images }) => images) };
}

// Input events fire before skills and templates expand.
function sentPattern({ text }: Message): string {
  if (text.startsWith("/")) {
    return String.raw`([\s\S]+?)`;
  }

  // skill-mention.ts puts the skills first and drops the $ from their names.
  const sent = RegExp.escape(text).replaceAll(String.raw`\$`, String.raw`\$?`);

  return text.includes("$") ? String.raw`((?:<skill [\s\S]+?\n\n)??${sent})` : `(${sent})`;
}

function sentTexts(messages: Message[], returned: string): string[] | undefined {
  // Templates can contain the separator.
  const ambiguous = messages.some(
    ({ text }, index) => text.startsWith("/") && messages[index + 1]?.text.startsWith("/"),
  );

  return ambiguous
    ? undefined
    : returned.match(new RegExp(`^${messages.map(sentPattern).join(SEPARATOR)}$`))?.slice(1);
}

function split({ steers, followUps }: Queue, returned: string): Delivery {
  const messages = [...steers, ...followUps];
  const texts = sentTexts(messages, returned);

  if (texts === undefined) {
    return { now: merge(messages, returned), later: [] };
  }

  return {
    now: merge(steers, texts.slice(0, steers.length).join(SEPARATOR)),
    later: followUps.map((message, index) => ({
      ...message,
      text: texts[steers.length + index] ?? message.text,
    })),
  };
}

function note(partialReply: string): string {
  const interrupted =
    "The user interrupted you to send their next message. Running commands were stopped and may have partly run. Check their effects before you rely on them. Messages from background work and other agents may have been lost. If you were waiting for any, check their status.";

  return partialReply === ""
    ? interrupted
    : `${interrupted}\n\nYour reply was cut off. The user saw this much of it:\n\n<partial_reply>\n${partialReply}\n</partial_reply>`;
}

export interface Interjector {
  hasSteer(): boolean;
  interject(ctx: ExtensionContext, takeQueue: () => string): boolean;
  forgetQueue(): void;
}

// Extensions can't read pi's queue, so this keeps a copy.
export function interjector(pi: ExtensionAPI): Interjector {
  let queue: Queue = { steers: [], followUps: [] };
  let runStarting = false;
  let interjection: Message | undefined;
  let partialReply = "";
  let later: Message[] = [];

  function forgetQueue() {
    queue = { steers: [], followUps: [] };
  }

  function send({ text, images }: Message, deliverAs: "steer" | "followUp") {
    pi.sendUserMessage([{ type: "text", text }, ...images], { deliverAs });
  }

  function sendInterjection() {
    if (interjection === undefined) {
      return;
    }

    const message = interjection;

    interjection = undefined;
    // The auto-mode reviewer trusts user messages.
    pi.sendMessage({ customType: NOTE, content: note(partialReply), display: false });
    send(message, "steer");
  }

  pi.on("input", ({ text, images = [], streamingBehavior }) => {
    if (streamingBehavior !== undefined) {
      queue[streamingBehavior === "steer" ? "steers" : "followUps"].push({ text, images });
    }

    return { action: "continue" };
  });

  pi.on("before_agent_start", ({ messageType }) => {
    runStarting = messageType === "user";
  });

  pi.on("message_start", ({ message }) => {
    if (message.role !== "user") {
      return;
    }

    if (runStarting) {
      runStarting = false;

      return;
    }

    const text = contentText(message.content, "");
    const isDelivered = (queued: Message) => queued.text === text;
    const queues = [queue.steers, queue.followUps];

    // An expanded message matches nothing. Pi delivers steers first, then follow-ups, in order.
    const from =
      queues.find((messages) => messages.some(isDelivered)) ??
      queues.find((messages) => messages.length > 0);

    from?.splice(Math.max(from.findIndex(isDelivered), 0), 1);
  });

  pi.on("message_end", ({ message }) => {
    if (
      interjection !== undefined &&
      message.role === "assistant" &&
      message.stopReason === "aborted"
    ) {
      partialReply ||= contentText(message.content).trim();
    }
  });

  // Pi queues follow-ups only during a run.
  pi.on("agent_start", () => {
    if (interjection === undefined) {
      later.splice(0).forEach((message) => send(message, "followUp"));
    }
  });

  pi.on("agent_settled", () => {
    forgetQueue();
    sendInterjection();
  });

  return {
    hasSteer: () => queue.steers.length > 0,
    interject(ctx, takeQueue) {
      if (interjection !== undefined || queue.steers.length === 0 || !ctx.hasPendingMessages()) {
        return false;
      }

      const waiting = queue;
      const returned = takeQueue();

      forgetQueue();
      partialReply = "";
      ({ now: interjection, later } = split(waiting, returned));

      if (ctx.isIdle()) {
        sendInterjection();
      }

      return true;
    },
    forgetQueue,
  };
}
