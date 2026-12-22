import { errorMessage } from "./settings.ts";

export interface RefreshEntry<T> {
  readonly startedAt: number;
  refreshAt: number;
  failed: boolean;
  // The running refresh.
  pending: RefreshEntry<T> | undefined;
  refreshError: unknown;
  readonly value: Promise<T>;
}

export interface RefreshPolicy<T> {
  // For errors, such as "The openai-codex model catalog".
  readonly name: string;
  // Older values refresh in the background while callers keep using them.
  readonly ttlMs: number;
  // Wait after a failure, or after a provisional value.
  readonly retryMs: number;
  // A value this old fails once its refreshes keep failing.
  readonly maxAgeMs: number;
  // Returns why a value isn't final. A refresh with such a value keeps the earlier one.
  readonly provisional?: (value: T) => string | undefined;
}

function start<T>(policy: RefreshPolicy<T>, load: () => Promise<T>): RefreshEntry<T> {
  const startedAt = Date.now();

  const entry: RefreshEntry<T> = {
    startedAt,
    refreshAt: startedAt + policy.ttlMs,
    failed: false,
    pending: undefined,
    refreshError: undefined,
    value: load(),
  };

  // Callers get the error from value.
  entry.value.then(
    (value) => {
      if (policy.provisional?.(value) !== undefined) {
        entry.refreshAt = startedAt + policy.retryMs;
      }
    },
    () => {
      entry.failed = true;
      entry.refreshAt = startedAt + policy.retryMs;
    },
  );

  return entry;
}

function keep<T>(entry: RefreshEntry<T>, policy: RefreshPolicy<T>, cause: unknown): void {
  entry.pending = undefined;
  entry.refreshAt = Date.now() + policy.retryMs;
  entry.refreshError = cause;
}

function refresh<T>(
  cache: Map<string, RefreshEntry<T>>,
  key: string,
  entry: RefreshEntry<T>,
  policy: RefreshPolicy<T>,
  load: () => Promise<T>,
): void {
  const next = start(policy, load);

  entry.pending = next;
  void next.value.then(
    (value) => {
      const reason = policy.provisional?.(value);

      if (reason === undefined) {
        cache.set(key, next);
      } else {
        keep(entry, policy, new Error(reason));
      }
    },
    (cause: unknown) => keep(entry, policy, cause),
  );
}

// Without a running refresh, the last one failed and the next waits for retryMs.
function current<T>(entry: RefreshEntry<T>, policy: RefreshPolicy<T>): Promise<T> {
  const age = Date.now() - entry.startedAt;

  if (age <= policy.maxAgeMs) {
    return entry.value;
  }

  if (entry.pending !== undefined) {
    return entry.pending.value;
  }

  throw new Error(
    `${policy.name} is ${Math.round(age / 60_000)} minutes old and couldn't be refreshed: ${errorMessage(entry.refreshError)}`,
    { cause: entry.refreshError },
  );
}

// Shares one load per key. Only a key's first load, or one after a failure, makes callers wait.
export async function refreshingValue<T>(
  cache: Map<string, RefreshEntry<T>>,
  key: string,
  policy: RefreshPolicy<T>,
  load: () => Promise<T>,
): Promise<T> {
  const entry = cache.get(key);

  if (entry === undefined || (entry.failed && Date.now() >= entry.refreshAt)) {
    const first = start(policy, load);

    cache.set(key, first);

    return first.value;
  }

  if (!entry.failed && entry.pending === undefined && Date.now() >= entry.refreshAt) {
    refresh(cache, key, entry, policy, load);
  }

  return current(entry, policy);
}
