import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";

import { codexPrompt } from "../../lib/codex/index.ts";

// Ports codex-rs/codex-api/src/search.rs, ext/web-search/src/schema.rs and description.rs.
// Leaves out literature_search_query, which the search service rejects with HTTP 403, and
// image_query, which it rejects with HTTP 429 even after the retry delay. Either error fails the
// whole call.

const Count = (description: string) => Type.Integer({ minimum: 0, description });

const Optional = (description: string) => Type.Optional(Type.String({ description }));

export const Query = Type.Object({
  q: Type.String({ description: "Search query." }),
  recency: Type.Optional(Count("Whether to filter by recency, as a number of recent days.")),
  domains: Type.Optional(
    Type.Array(Type.String(), {
      description: "Whether to filter by a specific list of domains.",
    }),
  ),
});

export const Open = Type.Object({
  ref_id: Type.String({ description: "Reference id or URL to open." }),
  lineno: Type.Optional(Count("Line number to position the page at.")),
});

export const Click = Type.Object({
  ref_id: Type.String({ description: "Reference id containing the numbered link." }),
  id: Count("Numbered link id to open."),
});

export const Find = Type.Object({
  ref_id: Type.String({ description: "Reference id or URL to search within." }),
  pattern: Type.String({ description: "Text pattern to find." }),
});

export const Screenshot = Type.Object({
  ref_id: Type.String({ description: "Reference id or URL to screenshot." }),
  pageno: Count("Zero-indexed PDF page number."),
});

export const Finance = Type.Object({
  ticker: Type.String({ description: "Ticker symbol to look up." }),
  type: Type.Enum(["equity", "fund", "crypto", "index"], {
    description: "Asset type to look up.",
  }),
  market: Optional('ISO 3166-1 alpha-3 country code, "OTC", or "" for cryptocurrency.'),
});

export const Weather = Type.Object({
  location: Type.String({ description: 'Location in "Country, Area, City" format.' }),
  start: Optional("Start date in YYYY-MM-DD format. Defaults to today."),
  duration: Type.Optional(Count("Number of days to return. Defaults to 7.")),
});

export const Sports = Type.Object({
  tool: Type.Optional(Type.Enum(["sports"], { description: "Tool name for sports requests." })),
  fn: Type.Enum(["schedule", "standings"], { description: "Sports function to call." }),
  league: Type.Enum(["nba", "wnba", "nfl", "nhl", "mlb", "epl", "ncaamb", "ncaawb", "ipl"], {
    description: "League to look up.",
  }),
  team: Optional("Team to look up, using the common 3 or 4 letter alias used in broadcasts."),
  opponent: Optional("Opponent to use with `team` when narrowing the lookup."),
  date_from: Optional("Start date in YYYY-MM-DD format."),
  date_to: Optional("End date in YYYY-MM-DD format."),
  num_games: Type.Optional(Count("Number of games to return.")),
  locale: Optional("Locale for the lookup."),
});

export const Time = Type.Object({
  utc_offset: Type.String({ description: 'UTC offset formatted like "+03:00".' }),
});

const List = <T extends TSchema>(description: string, item: T) =>
  Type.Optional(Type.Array(item, { description }));

const commands = {
  search_query: List("Query the internet search engine for a given list of queries.", Query),
  open: List("Open pages by reference id or URL.", Open),
  click: List("Open links from previously opened pages.", Click),
  find: List("Find text patterns in pages.", Find),
  screenshot: List("Take screenshots of PDF pages.", Screenshot),
  response_length: Type.Optional(
    Type.Enum(["short", "medium", "long"], {
      description: "Set the length of the response to be returned.",
    }),
  ),
};

export const commandsSchema = Type.Object(commands);

export type Commands = Static<typeof commandsSchema>;

export type CommandValue = Commands[keyof Commands];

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

      return Object.hasOwn(commands, name) ? [[name, value]] : [];
    }),
  );
}

// Models that get the full description. Others get the compact one.
const STANDARD_PROMPT_MODELS = [
  "gpt-5.6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-6-astra",
  "gpt-6-luna",
  "gpt-6-sol",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
];

export function toolDescription(modelId: string | undefined): string {
  return STANDARD_PROMPT_MODELS.some((name) => modelId?.includes(name) === true)
    ? codexPrompt("web_run_description")
    : codexPrompt("web_run_compact_description");
}
