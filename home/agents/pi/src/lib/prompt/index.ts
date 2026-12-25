/**
 * Ghostty moves the cursor on click only at a prompt marked with OSC 133. Pi's regular mode sends no
 * marks, so this marks the editor rows after each frame.
 */

import type { TUI } from "@earendil-works/pi-tui";

import { multiplexer } from "../agents/multiplexer.ts";

type Terminal = TUI["terminal"];

export interface Prompt {
  rows: number;
  cursorRow: number;
}

/** Zero-based position from the first editor row. */
export interface Click {
  column: number;
  row: number;
}

const BEGIN_FRAME = "\x1b[?2026h";
const END_FRAME = "\x1b[?2026l";

const SAVE_CURSOR = "\x1b7";
const RESTORE_CURSOR = "\x1b8";
const NEXT_ROW = "\x1b[1B";

// With click_events=2, clicks arrive as mouse presses whose row counts from this mark.
const PROMPT = "\x1b]133;A;click_events=2\x1b\\";
const CONTINUATION = "\x1b]133;P;k=c\x1b\\";

// In column 1 this also clears the row's mark.
const OUTPUT = "\x1b]133;C\x1b\\";

const ESCAPE = "\x1b";
const CLICK = /^\[<0;(\d+);(\d+)M$/;

const supportsClicks = process.env.TERM_PROGRAM === "ghostty" && multiplexer === undefined;

const wrapped = new WeakMap<Terminal, Terminal["write"]>();

function atFirstRow({ cursorRow }: Prompt, sequence: string): string {
  const up = cursorRow > 0 ? `\x1b[${cursorRow}A` : "";

  return `${SAVE_CURSOR}${up}\r${sequence}${RESTORE_CURSOR}`;
}

function mark(prompt: Prompt): string {
  const rows = PROMPT + `${NEXT_ROW}${CONTINUATION}`.repeat(prompt.rows - 1);

  // Column 2, so OUTPUT keeps the mark.
  return atFirstRow(prompt, `${rows}\x1b[2G${OUTPUT}`);
}

// Marks stay on the row when pi draws over it.
function unmark(prompt: Prompt): string {
  return atFirstRow(prompt, Array(prompt.rows).fill(OUTPUT).join(NEXT_ROW));
}

export function parseClick(data: string): Click | undefined {
  const match = data.startsWith(ESCAPE) ? CLICK.exec(data.slice(ESCAPE.length)) : null;

  return match === null ? undefined : { column: Number(match[1]) - 1, row: Number(match[2]) - 1 };
}

export function wrapFrames(terminal: Terminal, drawnPrompt: () => Prompt | undefined): void {
  if (Object.hasOwn(terminal, "write")) {
    return;
  }

  const write = terminal.write.bind(terminal);

  let marked: Prompt | undefined;
  let next: Prompt | undefined;

  const wrapper = (data: string) => {
    const drawn = supportsClicks ? drawnPrompt() : undefined;

    let output = data;

    if (marked !== undefined && data.startsWith(BEGIN_FRAME)) {
      output = `${BEGIN_FRAME}${unmark(marked)}${data.slice(BEGIN_FRAME.length)}`;
      marked = undefined;
    } else if (marked !== undefined && drawn !== undefined) {
      // Pi skips the frame when only the cursor moved.
      marked = { ...marked, cursorRow: drawn.cursorRow };
    }

    if (!output.endsWith(END_FRAME)) {
      write(output);

      return;
    }

    write(output.slice(0, -END_FRAME.length));
    next = drawn;

    // Pi ends the frame before it moves the cursor back to the editor, so the cursor flickers.
    queueMicrotask(() => {
      write(`${next === undefined ? "" : mark(next)}${END_FRAME}`);
      marked = next;
    });
  };

  terminal.write = wrapper;
  wrapped.set(terminal, wrapper);
}

/** The terminal outlives /reload. */
export function releaseFrames(terminal: Terminal): void {
  if (terminal.write === wrapped.get(terminal)) {
    Reflect.deleteProperty(terminal, "write");
  }
}
