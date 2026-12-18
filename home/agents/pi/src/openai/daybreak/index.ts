import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import { errorMessage } from "../../lib/core/index.ts";
import { PROVIDER } from "../codex.ts";
import { daybreakCatalog, LABELS, programFor, type Program } from "./catalog.ts";

const STATUS = "daybreak";

const Payload = Type.Object({ model: Type.String() });

const Code = Type.Object({ code: Type.String() });

// Pi's error message drops the code of stream errors.
const StreamError = Type.Union([
  Type.Object({ type: Type.Literal("error"), code: Type.String() }),
  Type.Object({ type: Type.Literal("error"), error: Code }),
  Type.Object({ type: Type.Literal("response.failed"), response: Type.Object({ error: Code }) }),
]);

type StreamError = Static<typeof StreamError>;

interface Request {
  model: string;
  program: Program | undefined;
  code?: string;
}

const GUIDANCE = {
  cyber_policy: ({ model, program }: Request) =>
    program === undefined
      ? `OpenAI flagged this request for cybersecurity risk. Your account has no Daybreak access on ${model}. Choose a Daybreak model in /model.`
      : `OpenAI flagged this request for cybersecurity risk, even with ${LABELS[program]}.`,
  access_program_not_enabled: ({ model, program }: Request) =>
    `OpenAI rejected ${program === undefined ? "Daybreak" : LABELS[program]} on ${model}. Your account may have lost access. Pi rechecks the model catalog every 5 minutes.`,
  daybreak_red_strong_session_required: () =>
    "Daybreak Red requires a passkey or SSO sign-in. Run /login openai-codex with one, then retry.",
};

type ErrorCode = keyof typeof GUIDANCE;

function isErrorCode(code: string): code is ErrorCode {
  return Object.hasOwn(GUIDANCE, code);
}

const ERROR_CODES = Object.keys(GUIDANCE).filter(isErrorCode);

function streamErrorCode(error: StreamError): string {
  if ("response" in error) {
    return error.response.error.code;
  }

  return "error" in error ? error.error.code : error.code;
}

// HTTP errors keep the response body in the message.
function errorCode(request: Request, message: string | undefined): ErrorCode | undefined {
  if (request.code !== undefined) {
    return isErrorCode(request.code) ? request.code : undefined;
  }

  return ERROR_CODES.find((code) => message?.includes(code) === true);
}

export function daybreak(pi: ExtensionAPI): void {
  const catalog = daybreakCatalog(pi);
  let request: Request | undefined;
  let failing = false;
  let updates = 0;

  function show(ctx: ExtensionContext, program: Program | undefined): void {
    failing = false;
    ctx.ui.setStatus(STATUS, program && ctx.ui.theme.fg("muted", LABELS[program]));
  }

  function fail(ctx: ExtensionContext, cause: unknown, notify: boolean): void {
    ctx.ui.setStatus(STATUS, ctx.ui.theme.fg("error", "Daybreak (catalog failed)"));

    if (notify && !failing) {
      ctx.ui.notify(
        `The model catalog failed, so this request has no Daybreak. ${errorMessage(cause)}`,
        "warning",
      );
    }

    failing = true;
  }

  async function refresh(ctx: ExtensionContext): Promise<void> {
    const update = ++updates;
    const { model } = ctx;

    if (model?.provider !== PROVIDER) {
      show(ctx, undefined);

      return;
    }

    try {
      const program = await programFor(ctx, model, model.id);

      if (update === updates) {
        show(ctx, program);
      }
    } catch (cause) {
      if (update === updates) {
        fail(ctx, cause, false);
      }
    }
  }

  function refreshLater(ctx: ExtensionContext): void {
    void Promise.all([catalog.refresh(ctx), refresh(ctx)]).catch(() => {
      // The session ended.
    });
  }

  pi.on("before_provider_request", async (event, ctx) => {
    const { model } = ctx;
    const { payload } = event;

    if (model?.provider !== PROVIDER) {
      return;
    }

    request = undefined;

    if (!Value.Check(Payload, payload)) {
      return;
    }

    let program: Program | undefined;

    try {
      program = await programFor(ctx, model, payload.model);
    } catch (cause) {
      fail(ctx, cause, true);

      return;
    }

    request = { model: payload.model, program };

    if (payload.model === model.id) {
      ++updates;
      show(ctx, program);
    }

    if (program === undefined) {
      return;
    }

    // Mutate in place so compaction captures the change regardless of hook order.
    return Object.assign(payload, { access_programs: { cyber: program } });
  });

  pi.on("provider_stream_event", async (event) => {
    if (
      request !== undefined &&
      event.provider === PROVIDER &&
      Value.Check(StreamError, event.data)
    ) {
      request.code = streamErrorCode(event.data);
    }
  });

  pi.on("message_end", async (event, ctx) => {
    const { message } = event;
    const sent = request;

    if (message.role !== "assistant" || message.provider !== PROVIDER || sent === undefined) {
      return;
    }

    request = undefined;

    const code = message.stopReason === "error" ? errorCode(sent, message.errorMessage) : undefined;

    if (code !== undefined) {
      ctx.ui.notify(GUIDANCE[code](sent), "error");
    }
  });

  pi.on("model_select", async (_event, ctx) => refreshLater(ctx));
  pi.on("session_start", async (_event, ctx) => refreshLater(ctx));
}
