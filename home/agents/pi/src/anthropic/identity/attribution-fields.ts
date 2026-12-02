const fieldNameCharacters = new Set("abcdefghijklmnopqrstuvwxyz0123456789_");

// Fields are " name=value;" entries. Names are lowercase snake_case, so an interpolated NUL
// can only appear in a value.
export function attributionEntries(source: string): [string, string][] {
  const entries = source.split(";");

  if (entries.length < 2 || entries.pop() !== "") {
    throw new Error("Claude CLI attribution field terminator changed. Request blocked.");
  }

  return entries.map((entry) => {
    const separator = entry.indexOf("=");
    const field = entry.slice(1, separator);

    if (
      !entry.startsWith(" ") ||
      separator < 2 ||
      !field.split("").every((character) => fieldNameCharacters.has(character))
    ) {
      throw new Error("Claude CLI attribution field changed. Request blocked.");
    }

    return [field, entry.slice(separator + 1)];
  });
}

export function attributionFields(attribution: string, prefix: string): Map<string, string> {
  if (!attribution.startsWith(prefix)) {
    throw new Error("Claude CLI attribution prefix changed. Request blocked.");
  }

  const entries = attributionEntries(attribution.slice(prefix.length));
  const fields = new Map(entries);

  if (fields.size !== entries.length) {
    throw new Error("Claude CLI attribution fields are duplicated. Request blocked.");
  }

  return fields;
}

export function attributionText(prefix: string, fields: ReadonlyMap<string, string>): string {
  return `${prefix}${[...fields].map(([field, value]) => ` ${field}=${value};`).join("")}`;
}
