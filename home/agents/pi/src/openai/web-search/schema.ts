import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";

import { codexJson, codexPrompt } from "../../lib/codex/index.ts";

const Count = Type.Integer({ minimum: 0 });

const Text = Type.Optional(Type.String());

export const Query = Type.Object({
  q: Type.String(),
  recency: Type.Optional(Count),
  domains: Type.Optional(Type.Array(Type.String())),
});

export const Open = Type.Object({ ref_id: Type.String(), lineno: Type.Optional(Count) });

export const Click = Type.Object({ ref_id: Type.String(), id: Count });

export const Find = Type.Object({ ref_id: Type.String(), pattern: Type.String() });

export const Screenshot = Type.Object({ ref_id: Type.String(), pageno: Count });

export const Finance = Type.Object({
  ticker: Type.String(),
  type: Type.Enum(["equity", "fund", "crypto", "index"]),
  market: Text,
});

export const Weather = Type.Object({
  location: Type.String(),
  start: Text,
  duration: Type.Optional(Count),
});

export const Sports = Type.Object({
  tool: Type.Optional(Type.Enum(["sports"])),
  fn: Type.Enum(["schedule", "standings"]),
  league: Type.Enum(["nba", "wnba", "nfl", "nhl", "mlb", "epl", "ncaamb", "ncaawb", "ipl"]),
  team: Text,
  opponent: Text,
  date_from: Text,
  date_to: Text,
  num_games: Type.Optional(Count),
  locale: Text,
});

export const Time = Type.Object({ utc_offset: Type.String() });

export interface Commands {
  search_query?: Static<typeof Query>[];
  open?: Static<typeof Open>[];
  click?: Static<typeof Click>[];
  find?: Static<typeof Find>[];
  screenshot?: Static<typeof Screenshot>[];
  response_length?: "short" | "medium" | "long";
}

export type CommandValue = Commands[keyof Commands];

const advertised = codexJson(
  "web_run_schema",
  Type.Object({
    type: Type.Literal("object"),
    properties: Type.Record(Type.String(), Type.Unknown()),
  }),
);

export const commandsSchema = Type.Unsafe<Commands>(advertised);

// Codex accepts these without advertising them.
const hidden = new Map<string, TSchema>([
  ["finance", Type.Array(Finance)],
  ["weather", Type.Array(Weather)],
  ["sports", Type.Array(Sports)],
  ["time", Type.Array(Time)],
]);

const JsonText = Type.String();

function parseHidden(name: string, schema: TSchema, value: CommandValue) {
  let parsed = value;

  // Harnesses send commands missing from the schema as JSON text.
  if (Value.Check(JsonText, value)) {
    try {
      parsed = JSON.parse(value);
    } catch {
      // Value.Errors reports the text.
    }
  }

  const [error] = Value.Errors(schema, parsed);

  if (error !== undefined) {
    throw new Error(`${name}${error.instancePath.replaceAll("/", ".")}: ${error.message}`);
  }

  return parsed;
}

// Pi already validated the advertised commands.
export function parseCommands(params: Commands) {
  return Object.fromEntries(
    Object.entries(params).flatMap(([name, value]) => {
      const schema = hidden.get(name);

      if (schema !== undefined && value !== undefined) {
        return [[name, parseHidden(name, schema, value)]];
      }

      return Object.hasOwn(advertised.properties, name) ? [[name, value]] : [];
    }),
  );
}

const standardModels = codexJson(
  "web_run_standard_models",
  Type.Array(Type.String(), { minItems: 1 }),
);

export function toolDescription(modelId: string | undefined): string {
  return standardModels.some((name) => modelId?.includes(name) === true)
    ? codexPrompt("web_run_description")
    : codexPrompt("web_run_compact_description");
}
