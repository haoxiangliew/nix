import { readFileSync } from "node:fs";
import { Type, type TSchema } from "typebox";
import { Value } from "typebox/value";

// Ports codex-rs/codex-api/src/search.rs, ext/web-search/src/schema.rs and description.rs.

export const LITERATURE_SEARCH_QUERY = "literature_search_query";

const Count = (description: string) => Type.Integer({ minimum: 0, description });

const Queries = (description: string) =>
  Type.Optional(
    Type.Array(
      Type.Object({
        q: Type.String({ description: "Search query." }),
        recency: Type.Optional(Count("Whether to filter by recency, as a number of recent days.")),
        domains: Type.Optional(
          Type.Array(Type.String(), {
            description: "Whether to filter by a specific list of domains.",
          }),
        ),
      }),
      { description },
    ),
  );

const Operations = <T extends Parameters<typeof Type.Object>[0]>(description: string, fields: T) =>
  Type.Optional(Type.Array(Type.Object(fields), { description }));

const commands = {
  search_query: Queries("Query the internet search engine for a given list of queries."),
  image_query: Queries("Query the image search engine for a given list of queries."),
  open: Operations("Open pages by reference id or URL.", {
    ref_id: Type.String({ description: "Reference id or URL to open." }),
    lineno: Type.Optional(Count("Line number to position the page at.")),
  }),
  click: Operations("Open links from previously opened pages.", {
    ref_id: Type.String({ description: "Reference id containing the numbered link." }),
    id: Count("Numbered link id to open."),
  }),
  find: Operations("Find text patterns in pages.", {
    ref_id: Type.String({ description: "Reference id or URL to search within." }),
    pattern: Type.String({ description: "Text pattern to find." }),
  }),
  screenshot: Operations("Take screenshots of PDF pages.", {
    ref_id: Type.String({ description: "Reference id or URL to screenshot." }),
    pageno: Count("Zero-indexed PDF page number."),
  }),
  response_length: Type.Optional(
    Type.Enum(["short", "medium", "long"], {
      description: "Set the length of the response to be returned.",
    }),
  ),
};

const literature = {
  [LITERATURE_SEARCH_QUERY]: Queries(
    "Search for scientific papers. Open relevant papers and cite the primary sources you use.",
  ),
};

export function commandsSchema(supportsLiterature: boolean) {
  const { search_query, ...rest } = commands;

  return Type.Object({ search_query, ...(supportsLiterature ? literature : {}), ...rest });
}

const Optional = (description: string) => Type.Optional(Type.String({ description }));

// Codex accepts these without advertising them, and checks them before sending.
const hidden: Record<string, TSchema> = {
  finance: Type.Array(
    Type.Object({
      ticker: Type.String({ description: "Ticker symbol to look up." }),
      type: Type.Enum(["equity", "fund", "crypto", "index"], {
        description: "Asset type to look up.",
      }),
      market: Optional('ISO 3166-1 alpha-3 country code, "OTC", or "" for cryptocurrency.'),
    }),
  ),
  weather: Type.Array(
    Type.Object({
      location: Type.String({ description: 'Location in "Country, Area, City" format.' }),
      start: Optional("Start date in YYYY-MM-DD format. Defaults to today."),
      duration: Type.Optional(Count("Number of days to return. Defaults to 7.")),
    }),
  ),
  sports: Type.Array(
    Type.Object({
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
    }),
  ),
  time: Type.Array(
    Type.Object({
      utc_offset: Type.String({ description: 'UTC offset formatted like "+03:00".' }),
    }),
  ),
};

const COMMANDS = new Set([
  ...Object.keys(commands),
  LITERATURE_SEARCH_QUERY,
  ...Object.keys(hidden),
]);

// Pi already validated the advertised commands.
export function parseCommands(
  params: Record<string, unknown>,
  supportsLiterature: boolean,
): Record<string, unknown> {
  if (!supportsLiterature && params[LITERATURE_SEARCH_QUERY] !== undefined) {
    throw new Error(`${LITERATURE_SEARCH_QUERY} is unavailable for this model`);
  }

  for (const [name, schema] of Object.entries(hidden)) {
    const value = params[name];

    if (value === undefined) {
      continue;
    }

    const [error] = Value.Errors(schema, value);

    if (error !== undefined) {
      throw new Error(`${name}${error.instancePath.replaceAll("/", ".")}: ${error.message}`);
    }
  }

  return Object.fromEntries(Object.entries(params).filter(([key]) => COMMANDS.has(key)));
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

const LITERATURE_GUIDANCE =
  "\n## Literature search guidance\nFor arXiv papers, web search queries search titles and abstracts, while literature_search_query also searches the full text. Relevant papers may be missed when the information you need appears only in the body of the paper. You can use literature_search_query when answering requires finding research papers and arXiv is a relevant source.\n";

function markdown(name: string): string {
  return readFileSync(new URL(name, import.meta.url), "utf8");
}

export function toolDescription(modelId: string | undefined, supportsLiterature: boolean): string {
  if (STANDARD_PROMPT_MODELS.some((name) => modelId?.includes(name) === true)) {
    return markdown("./web_run_description.md");
  }

  const compact = markdown("./web_run_compact_description.md");

  return supportsLiterature ? compact + LITERATURE_GUIDANCE : compact;
}
