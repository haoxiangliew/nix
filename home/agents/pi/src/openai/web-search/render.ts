import type { Theme } from "@earendil-works/pi-coding-agent";

import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const Source = Type.Object({ title: Type.Optional(Type.String()), url: Type.String() });

type Source = Static<typeof Source>;

export const DetailsSchema = Type.Object({ sources: Type.Array(Source) });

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

const TextResult = Type.Object({
  type: Type.Literal("text_result"),
  url: Type.Optional(Type.String()),
  title: Type.Optional(Type.String()),
});

// Results of other types, such as images, carry no source to list.
export const SearchResult = Type.Object({ type: Type.String() });

// The model already has the text. PDF screenshot results have no url.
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

const Operation = Type.Object({
  q: Type.Optional(Type.String()),
  ref_id: Type.Optional(Type.String()),
  pattern: Type.Optional(Type.String()),
});

type Operation = Static<typeof Operation>;

type Args = Record<string, unknown>;

function operations(args: Args, names: string[]): Operation[] {
  return names.flatMap((name) => {
    const value: unknown = args[name];

    return Array.isArray(value) ? value.filter((item) => Value.Check(Operation, item)) : [];
  });
}

// Mirrors Codex's web_search_action_detail.
function action(args: Args): string {
  const queries = operations(args, ["search_query", "image_query"]);

  if (queries.length > 0) {
    return `Searching ${queries.map(({ q }) => q).join(" | ")}`;
  }

  const [find] = operations(args, ["find"]);

  if (find !== undefined) {
    return `Finding '${find.pattern ?? ""}' in ${find.ref_id ?? ""}`;
  }

  const [page] = operations(args, ["open", "click", "screenshot"]);

  return page === undefined ? "Searching the web" : `Opening ${page.ref_id ?? ""}`;
}

export function renderCall(args: Args, theme: Theme): Text {
  return new Text(
    `${theme.fg("toolTitle", theme.bold("web_run "))}${theme.fg("muted", escapeControl(action(args)))}`,
    0,
    0,
  );
}

export function renderSources(
  details: Details | undefined,
  expandHint: string | undefined,
  theme: Theme,
): Text {
  const list = details?.sources ?? [];
  const summary = theme.fg("success", `${list.length} ${list.length === 1 ? "source" : "sources"}`);

  if (expandHint !== undefined) {
    return new Text(list.length > 0 ? `${summary} (${expandHint})` : summary, 0, 0);
  }

  const lines = list.map(
    ({ title, url }) =>
      `${theme.fg("text", escapeControl(title ?? url))} ${theme.fg("dim", escapeControl(url))}`,
  );

  return new Text([summary, ...lines].join("\n"), 0, 0);
}
