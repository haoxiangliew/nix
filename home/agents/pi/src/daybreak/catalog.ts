import { isModelType, type Api, type Model, type Provider } from "@earendil-works/pi-ai";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { codexAccount, codexModels, type CodexModel } from "../lib/accounts/index.ts";
import { errorMessage, offline, writePrivateFile } from "../lib/core/index.ts";

export const PROVIDER = "openai-codex";

// Highest first. Codex prefers Blue.
const PROGRAMS = ["daybreak_red", "daybreak_blue"] as const;

export type Program = (typeof PROGRAMS)[number];

export const LABELS: Record<Program, string> = {
  daybreak_red: "Daybreak Red",
  daybreak_blue: "Daybreak Blue",
};

type Programs = ReadonlyMap<string, Program>;

const Saved = Type.Object({
  scope: Type.String(),
  models: Type.Array(
    Type.Object({
      id: Type.String(),
      program: Type.Union(PROGRAMS.map((program) => Type.Literal(program))),
    }),
  ),
});

declare global {
  // Recognizes labelled providers from before a /reload.
  var piDaybreakBases: WeakMap<Provider, Provider> | undefined;
}

const bases = (globalThis.piDaybreakBases ??= new WeakMap());

const savedPath = () => join(getAgentDir(), "extensions", "daybreak-catalog", "model-catalog.json");

function daybreakProgram(entry: CodexModel | undefined): Program | undefined {
  if (entry?.daybreakAvailability !== "available") {
    return undefined;
  }

  return PROGRAMS.find((program) => entry.cyber.includes(program));
}

export async function programFor(
  ctx: ExtensionContext,
  model: Model<Api>,
  id: string,
): Promise<Program | undefined> {
  return daybreakProgram((await codexModels(ctx, model)).get(id));
}

function readSaved(): { scope: string; programs: Programs } | undefined {
  const path = savedPath();
  let text: string;

  try {
    text = readFileSync(path, "utf8");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
      return undefined;
    }

    throw cause;
  }

  let saved: unknown;

  try {
    saved = JSON.parse(text);
  } catch (cause) {
    throw new Error(`${path} isn't valid JSON`, { cause });
  }

  if (!Value.Check(Saved, saved)) {
    throw new Error(`${path} has an unexpected format`);
  }

  return {
    scope: saved.scope,
    programs: new Map(saved.models.map(({ id, program }) => [id, program])),
  };
}

function save(scope: string, programs: Programs): void {
  const models = [...programs].map(([id, program]) => ({ id, program }));

  writePrivateFile(savedPath(), JSON.stringify({ scope, models }));
}

// The caller drops errors once the session ends, so report write failures here.
function persist(ctx: ExtensionContext, write: () => void): void {
  try {
    write();
  } catch (cause) {
    ctx.ui.notify(`Couldn't save the Daybreak catalog: ${errorMessage(cause)}`, "warning");
  }
}

function scopeOf(account: string): string {
  return createHash("sha256").update(account).digest("hex");
}

function catalogPrograms(models: ReadonlyMap<string, CodexModel>): Programs {
  return new Map(
    [...models].flatMap(([id, entry]) => {
      const program = daybreakProgram(entry);

      return program === undefined ? [] : [[id, program] as const];
    }),
  );
}

function samePrograms(a: Programs | undefined, b: Programs): boolean {
  return a?.size === b.size && [...b].every(([id, program]) => a.get(id) === program);
}

function labelled<M extends Model<Api>>(model: M, programs: Programs): M {
  const program = programs.get(model.id);

  return program === undefined ? model : { ...model, name: `${model.name} (${LABELS[program]})` };
}

// Wrapping pi's provider keeps pi.dev model updates and models.json overrides.
function labelledProvider(base: Provider, programs: Programs): Provider {
  const provider: Provider = {
    ...base,
    getModels: () => base.getModels().map((model) => labelled(model, programs)),
    getAllModels: () =>
      (base.getAllModels?.() ?? base.getModels()).map((model) =>
        isModelType(model, "chat") ? labelled(model, programs) : model,
      ),
  };

  bases.set(provider, base);

  return provider;
}

function codexModel(ctx: ExtensionContext): Model<Api> | undefined {
  return ctx.modelRegistry.getAll().find(({ provider }) => provider === PROVIDER);
}

interface DaybreakCatalog {
  refresh(ctx: ExtensionContext): Promise<void>;
}

export function daybreakCatalog(pi: ExtensionAPI): DaybreakCatalog {
  let saved: ReturnType<typeof readSaved>;
  let readError: unknown;
  let shown: Programs | undefined;
  let warned = false;

  try {
    saved = readSaved();
  } catch (cause) {
    readError = cause;
  }

  function show(ctx: ExtensionContext, programs: Programs | undefined): void {
    if (programs !== undefined && samePrograms(shown, programs)) {
      return;
    }

    const registry = ctx.modelRegistry;
    const native = registry.getRegisteredNativeProvider(PROVIDER);

    if (native !== undefined && bases.has(native)) {
      pi.unregisterProvider(PROVIDER);
    }

    shown = undefined;

    // Another extension owns the provider.
    if (
      programs === undefined ||
      programs.size === 0 ||
      registry.getRegisteredNativeProvider(PROVIDER)
    ) {
      return;
    }

    const base = registry.getProvider(PROVIDER);

    if (base !== undefined) {
      pi.registerProvider(labelledProvider(base, programs));
      shown = programs;
    }
  }

  function warn(ctx: ExtensionContext, message: string): void {
    if (!warned) {
      warned = true;
      ctx.ui.notify(message, "warning");
    }
  }

  async function load(ctx: ExtensionContext, model: Model<Api>): Promise<void> {
    let scope: string;

    try {
      scope = scopeOf(await codexAccount(ctx, model));
    } catch {
      // No openai-codex login.
      show(ctx, undefined);

      return;
    }

    if (saved !== undefined && saved.scope !== scope) {
      saved = undefined;
      persist(ctx, () => rmSync(savedPath(), { force: true }));
    }

    show(ctx, saved?.programs);

    if (offline()) {
      return;
    }

    let programs: Programs;

    try {
      programs = catalogPrograms(await codexModels(ctx, model));
    } catch (cause) {
      warn(ctx, `Couldn't refresh the openai-codex model catalog: ${errorMessage(cause)}`);

      return;
    }

    if (!samePrograms(saved?.programs, programs)) {
      saved = { scope, programs };
      persist(ctx, () => save(scope, programs));
    }

    show(ctx, programs);
  }

  return {
    async refresh(ctx) {
      if (readError !== undefined) {
        ctx.ui.notify(
          `Couldn't read the saved Daybreak catalog: ${errorMessage(readError)}`,
          "warning",
        );
        readError = undefined;
      }

      const model = codexModel(ctx);

      if (model !== undefined) {
        await load(ctx, model);
      }
    },
  };
}
