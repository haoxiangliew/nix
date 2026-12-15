import { errorMessage } from "../core/index.ts";

const MIN_SPLIT_COLUMNS = 100;

const MIN_SPLIT_ROWS = 15;

export function splitSide(
  columns: number,
  rows: number,
  tools: string,
  pane = "Your pane",
): "right" | "down" {
  if (columns / 2 >= MIN_SPLIT_COLUMNS) {
    return "right";
  }

  if (rows / 2 >= MIN_SPLIT_ROWS) {
    return "down";
  }

  throw new Error(
    `${pane} is ${columns}x${rows}, too small to split again. Use \`placement: "tab"\`, or close a pane you started with ${tools}_close.`,
  );
}

export async function orCleanUp<T>(
  task: () => Promise<T>,
  cleanUp: () => Promise<void>,
  what: string,
): Promise<T> {
  try {
    return await task();
  } catch (error) {
    await cleanUp().catch((cause: unknown) => {
      throw new AggregateError(
        [error, cause],
        `${errorMessage(error)}. ${what} failed too: ${errorMessage(cause)}`,
        { cause: error },
      );
    });

    throw error;
  }
}
