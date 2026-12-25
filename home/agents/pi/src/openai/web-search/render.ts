import type { Theme } from "@earendil-works/pi-coding-agent";

import {
  getCapabilities,
  hyperlink,
  Text,
  wrapTextWithAnsi,
  type Component,
} from "@earendil-works/pi-tui";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";

import {
  Click,
  Finance,
  Find,
  Open,
  Query,
  Screenshot,
  Sports,
  Time,
  Weather,
  type Commands,
  type CommandValue,
} from "./schema.ts";

const Source = Type.Object({ title: Type.Optional(Type.String()), url: Type.String() });

type Source = Static<typeof Source>;

// Older transcripts have no mode.
export const DetailsSchema = Type.Object({
  sources: Type.Array(Source),
  mode: Type.Optional(Type.String()),
});

export type Details = Static<typeof DetailsSchema>;

function isControl(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

// The text comes from the web, so terminal sequences must not reach the terminal.
export function escapeControl(text: string): string {
  return Array.from(text, (char) => {
    const code = char.charCodeAt(0);

    return isControl(code) ? `\\x${code.toString(16).padStart(2, "0")}` : char;
  }).join("");
}

// The service wraps citation ids in private-use characters: \ue200cite\ue202turn0search3\ue201.
const CITATION = /\ue200cite\ue202([^\ue201]*)\ue201/g;

const PRIVATE_USE = /[\ue000-\uf8ff]/g;

function plain(line: string): string {
  return escapeControl(
    line.replace(CITATION, "$1").replace(PRIVATE_USE, "").replaceAll("\t", "   "),
  );
}

const TextResult = Type.Object({
  type: Type.Literal("text_result"),
  url: Type.Optional(Type.String()),
  title: Type.Optional(Type.String()),
});

// Results of other types, such as images, carry no source to list.
export const SearchResult = Type.Object({ type: Type.String() });

// PDF screenshot results have no url.
export function sources(results: readonly Static<typeof SearchResult>[] = []): Source[] {
  return results.flatMap((result, index) => {
    if (result.type !== "text_result") {
      return [];
    }

    if (!Value.Check(TextResult, result)) {
      const [error] = Value.Errors(TextResult, result);

      throw new Error(
        `web_run returned a malformed text_result at results.${index}${error?.instancePath.replaceAll("/", ".") ?? ""}: ${error?.message ?? "invalid"}`,
      );
    }

    return result.url === undefined ? [] : [{ title: result.title, url: result.url }];
  });
}

function parseUrl(url: string): URL | undefined {
  return URL.parse(url) ?? undefined;
}

function host(url: string): string {
  return parseUrl(url)?.hostname.replace(/^www\./, "") ?? url;
}

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

// "<host>/…/<last segment>"
function shortUrl(url: string, max = 60): string {
  const parsed = parseUrl(url);

  if (parsed === undefined) {
    return url;
  }

  const segments = parsed.pathname.split("/").filter(Boolean);
  const last = segments.at(-1);
  const name = host(url);

  const path =
    last === undefined ? "" : segments.length > 1 ? `/…/${decode(last)}` : `/${decode(last)}`;

  const full = `${name}${path}`;

  return full.length <= max ? full : `${full.slice(0, max - 1)}…`;
}

function isPdf(url: string): boolean {
  return parseUrl(url)?.pathname.toLowerCase().endsWith(".pdf") ?? false;
}

function page(url: string): string {
  const match = /page=(\d+)/.exec(parseUrl(url)?.hash ?? "");

  return match?.[1] === undefined ? "" : ` p.${match[1]}`;
}

// Named after the file when the service titles a PDF with its first line of text.
function fileTitle(url: string): string {
  const last = parseUrl(url)?.pathname.split("/").filter(Boolean).at(-1);
  const name = last === undefined ? "" : decode(last);

  if (name === "" || /^[0-9a-f]{24,}/i.test(name)) {
    return `${host(url)}${isPdf(url) ? " PDF" : ""}${page(url)}`;
  }

  return `${name}${page(url)}`;
}

function displayTitle(title: string | undefined, url: string): string {
  const text = title?.trim().replace(/^#+\s*/, "") ?? "";

  if (text === "" || text.startsWith("<") || (isPdf(url) && text.includes("|"))) {
    return fileTitle(url);
  }

  return text;
}

interface Step {
  verb: string;
  target: string;
  extra: string[];
}

type Args = ReadonlyMap<string, CommandValue>;

const JsonText = Type.String();

function items<T extends TSchema>(args: Args, name: string, schema: T): Static<T>[] {
  let value = args.get(name);

  // Harnesses send commands missing from the schema as JSON text.
  if (Value.Check(JsonText, value)) {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }

  return Array.isArray(value)
    ? value.flatMap((item) => (Value.Check(schema, item) ? [item] : []))
    : [];
}

function quoted(text: string): string {
  return `"${text}"`;
}

function queries(args: Args, name: string, verb: string): Step[] {
  return items(args, name, Query).map(({ q, recency, domains }) => ({
    verb,
    target: quoted(q),
    extra: [
      ...(recency === undefined ? [] : [`last ${recency}d`]),
      ...(domains === undefined || domains.length === 0 ? [] : [domains.join(", ")]),
    ],
  }));
}

function steps(args: Args): Step[] {
  return [
    ...queries(args, "search_query", "search"),
    ...items(args, "open", Open).map(({ ref_id, lineno }) => ({
      verb: "open",
      target: shortUrl(ref_id),
      extra: lineno === undefined ? [] : [`line ${lineno}`],
    })),
    ...items(args, "click", Click).map(({ ref_id, id }) => ({
      verb: "click",
      target: `link ${id} in ${shortUrl(ref_id)}`,
      extra: [],
    })),
    ...items(args, "find", Find).map(({ ref_id, pattern }) => ({
      verb: "find",
      target: `${quoted(pattern)} in ${shortUrl(ref_id)}`,
      extra: [],
    })),
    ...items(args, "screenshot", Screenshot).map(({ ref_id, pageno }) => ({
      verb: "page",
      target: `${pageno + 1} of ${shortUrl(ref_id)}`,
      extra: [],
    })),
    ...items(args, "finance", Finance).map(({ ticker, type }) => ({
      verb: "quote",
      target: ticker,
      extra: [type],
    })),
    ...items(args, "weather", Weather).map(({ location, duration }) => ({
      verb: "weather",
      target: location,
      extra: duration === undefined ? [] : [`${duration} days`],
    })),
    ...items(args, "sports", Sports).map(({ fn, league, team }) => ({
      verb: "sports",
      target: [league.toUpperCase(), team, fn].filter(Boolean).join(" "),
      extra: [],
    })),
    ...items(args, "time", Time).map(({ utc_offset }) => ({
      verb: "time",
      target: `UTC${utc_offset}`,
      extra: [],
    })),
  ];
}

export function renderCall(commands: Commands, theme: Theme): Text {
  const args = new Map(Object.entries(commands));
  const title = theme.fg("toolTitle", theme.bold("web_run"));
  const list = steps(args);
  const requested = args.get("response_length");
  const length = Value.Check(JsonText, requested) ? requested : undefined;

  if (list.length === 0) {
    return new Text(`${title} ${theme.fg("muted", "browsing the web")}`, 0, 0);
  }

  const indent = " ".repeat("web_run ".length);
  const width = Math.max(...list.map(({ verb }) => verb.length));

  const lines = list.map(({ verb, target, extra }, index) => {
    const tags = index === 0 && length !== undefined ? [...extra, length] : extra;
    const suffix = tags.length > 0 ? theme.fg("dim", ` · ${escapeControl(tags.join(" · "))}`) : "";

    return `${index === 0 ? `${title} ` : indent}${theme.fg("accent", verb.padEnd(width))} ${theme.fg("text", escapeControl(target))}${suffix}`;
  });

  return new Text(lines.join("\n"), 0, 0);
}

interface Block {
  title: string | undefined;
  url: string | undefined;
  ref: string | undefined;
  meta: string[];
  body: string[];
}

// A separator can follow a block's last text on the same line.
const SEPARATOR_LENGTH = 40;

const HEADER = /^(.*) \((https?:\/\/\S+)\)$/;

const MARKER = /^\ue200cite\ue202([^\ue201]*)\ue201 \[wordlim: \d+\] ?/;

const META = /^(Published|Crawled|Content type|Source|Total lines): ([^;\n]*)(?:;[ ]?|\n|$)/;

// Content type and Source repeat what the call line shows.
const SHOWN_META = new Set(["Published", "Crawled", "Total lines"]);

function parseBlock(lines: string[]): Block {
  const [first = "", second = "", ...others] = lines;
  const header = HEADER.exec(first);
  const marker = MARKER.exec(second);

  if (header === null || marker === null) {
    return { title: undefined, url: undefined, ref: undefined, meta: [], body: lines };
  }

  let rest = [second.slice(marker[0].length), ...others].join("\n");
  const meta: string[] = [];

  for (let match = META.exec(rest); match !== null; match = META.exec(rest)) {
    const [whole, key = "", value = ""] = match;

    if (SHOWN_META.has(key)) {
      meta.push(`${key.toLowerCase()} ${value.trim()}`);
    }

    rest = rest.slice(whole.length);
  }

  return { title: header[1], url: header[2], ref: marker[1], meta, body: rest.split("\n") };
}

// A regex split backtracks quadratically on long hyphen runs.
function separatorStart(line: string): number | undefined {
  let start = line.length;

  while (start > 0 && line[start - 1] === "-") {
    start -= 1;
  }

  return line.length - start >= SEPARATOR_LENGTH ? start : undefined;
}

function parseOutput(output: string): Block[] {
  const chunks: string[][] = [[]];

  for (const line of output.split("\n")) {
    const start = separatorStart(line);

    if (start === undefined) {
      chunks.at(-1)?.push(line);
    } else {
      chunks.at(-1)?.push(line.slice(0, start));
      chunks.push([]);
    }
  }

  return chunks.map(parseBlock);
}

function tidy(lines: readonly string[]): string[] {
  const kept: string[] = [];

  for (const line of lines) {
    const trimmed = line.trimEnd();

    if (trimmed !== "" || (kept.length > 0 && kept.at(-1) !== "")) {
      kept.push(trimmed);
    }
  }

  if (kept.at(-1) === "") {
    kept.pop();
  }

  return kept;
}

const LINE_NUMBER = /^(L\d+:)(.*)$/;

function bodyLine(line: string, theme: Theme): string {
  const numbered = LINE_NUMBER.exec(line);

  if (numbered !== null) {
    return `${theme.fg("dim", plain(numbered[1] ?? ""))}${theme.fg("toolOutput", plain(numbered[2] ?? ""))}`;
  }

  return theme.fg("toolOutput", plain(line));
}

interface Line {
  text: string;
  indent: number;
}

// Unlike Text, wrapped lines keep their indent.
class Indented implements Component {
  private cache: { width: number; lines: string[] } | undefined;

  constructor(private readonly lines: readonly Line[]) {}

  render(width: number): string[] {
    if (this.cache?.width !== width) {
      const lines = this.lines.flatMap(({ text, indent }) => {
        const pad = " ".repeat(Math.min(indent, Math.max(0, width - 20)));

        return text === "" ? [""] : wrapTextWithAnsi(text, width - pad.length).map((l) => pad + l);
      });

      this.cache = { width, lines };
    }

    return this.cache.lines;
  }

  invalidate(): void {
    this.cache = undefined;
  }
}

const BLANK: Line = { text: "", indent: 0 };

function link(text: string, url: string): string {
  return getCapabilities().hyperlinks ? hyperlink(text, escapeControl(url)) : text;
}

// Without hyperlinks, the URL itself stays copyable.
function where(url: string): string {
  return escapeControl(getCapabilities().hyperlinks ? host(url) : url);
}

function sourceLine({ title, url }: Source, theme: Theme): Line {
  return {
    text: `${theme.bold(link(plain(displayTitle(title, url)), url))} ${theme.fg("dim", where(url))}`,
    indent: 0,
  };
}

function renderBlock(block: Block, theme: Theme): Line[] {
  const body = tidy(block.body).map((line) => ({ text: bodyLine(line, theme), indent: 2 }));

  if (block.url === undefined) {
    return body;
  }

  const id = block.ref === undefined ? "" : `${theme.fg("accent", escapeControl(block.ref))} `;
  const title = theme.bold(link(plain(displayTitle(block.title, block.url)), block.url));
  const meta = [where(block.url), ...block.meta.map(escapeControl)].join(" · ");

  return [
    { text: `${id}${title}`, indent: 0 },
    { text: theme.fg("dim", meta), indent: 2 },
    ...body,
  ];
}

const NO_MATCH = "No matching text found for";

function noMatch(output: string): string | undefined {
  return output
    .split("\n")
    .find((line) => line.startsWith(NO_MATCH))
    ?.replace(NO_MATCH, "no match for");
}

function summary(details: Details | undefined, output: string, theme: Theme): string {
  const urls = new Set((details?.sources ?? []).map(({ url }) => url));
  const sites = new Set([...urls].map(host));

  const parts = [
    theme.fg("success", `${urls.size} ${urls.size === 1 ? "source" : "sources"}`),
    ...(sites.size > 1 ? [theme.fg("muted", `${sites.size} sites`)] : []),
    ...(details?.mode === undefined ? [] : [theme.fg("muted", details.mode)]),
  ];

  const missing = noMatch(output);

  if (missing !== undefined) {
    parts.push(theme.fg("warning", plain(missing)));
  }

  return parts.join(theme.fg("dim", " · "));
}

export function renderResult(
  details: Details | undefined,
  output: string | undefined,
  expandHint: string | undefined,
  theme: Theme,
): Component {
  const text = output ?? "";
  const head = { text: summary(details, text, theme), indent: 0 };

  if (expandHint !== undefined) {
    return new Text(`${head.text} ${theme.fg("dim", `(${expandHint})`)}`, 0, 0);
  }

  const list = details?.sources ?? [];
  const blocks = parseOutput(text);
  const shown = new Set(blocks.flatMap(({ url }) => (url === undefined ? [] : [url])));

  if (shown.size === 0) {
    const body = tidy(text.split("\n")).map((line) => ({ text: bodyLine(line, theme), indent: 0 }));

    return new Indented([
      head,
      ...list.map((source) => sourceLine(source, theme)),
      ...(body.length > 0 ? [BLANK, ...body] : []),
    ]);
  }

  // Truncation cuts the middle of the text, so its sources have no block.
  const rest = list.filter(({ url }) => !shown.has(url));

  return new Indented([
    head,
    ...blocks.flatMap((block) => [BLANK, ...renderBlock(block, theme)]),
    ...(rest.length > 0
      ? [BLANK, { text: theme.fg("muted", "Not in the text above"), indent: 0 }]
      : []),
    ...rest.map((source) => sourceLine(source, theme)),
  ]);
}
