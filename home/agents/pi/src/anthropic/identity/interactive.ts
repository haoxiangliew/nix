// Values come from the compiled CLI. This file does not name them.
export interface InteractiveIdentity {
  readonly entrypoint: string;
  readonly turnOrigin: string;
  readonly entrypointField: string;
  readonly turnOriginField: string;
  readonly userAgentPrefix: string;
}

export interface BetaInsert {
  readonly beta: string;
  readonly anchor: string;
  readonly placement: "before" | "after";
}

export function interactiveUserAgent(identity: InteractiveIdentity): string {
  return `${identity.userAgentPrefix}${identity.entrypoint})`;
}

export function interactiveAttribution(
  fields: ReadonlyMap<string, string>,
  identity: InteractiveIdentity,
): Map<string, string> {
  const printed = fields.get(identity.entrypointField);
  const origin = fields.get(identity.turnOriginField);

  if (
    printed === undefined ||
    printed === identity.entrypoint ||
    origin === undefined ||
    origin === identity.turnOrigin
  ) {
    throw new Error("Claude CLI print identity changed. Request blocked.");
  }

  const updated = new Map(fields);
  updated.set(identity.entrypointField, identity.entrypoint);
  updated.set(identity.turnOriginField, identity.turnOrigin);

  return updated;
}

export function withInteractiveBetas(
  betas: readonly string[],
  inserts: readonly BetaInsert[],
): string[] {
  const values = [...betas];

  for (const { beta, anchor, placement } of inserts) {
    if (values.includes(beta)) {
      continue;
    }

    const index = values.indexOf(anchor);

    if (index === -1) {
      throw new Error("Claude CLI beta order changed. Request blocked.");
    }

    values.splice(placement === "after" ? index + 1 : index, 0, beta);
  }

  return values;
}
