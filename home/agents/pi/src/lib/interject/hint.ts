import type { TUI } from "@earendil-works/pi-tui";

import { keyText } from "@earendil-works/pi-coding-agent";
import { Container, TruncatedText, truncateToWidth } from "@earendil-works/pi-tui";

const ARROW = "↳ ";

const PI_HINT = "to edit all queued messages";

const SEARCH_WIDTH = 200;

function withHint(lines: readonly string[], width: number): readonly string[] {
  const index = lines.findLastIndex((line) => line.includes(ARROW) && line.includes(PI_HINT));
  const line = lines[index];

  if (line === undefined) {
    return lines;
  }

  const key = keyText("tui.input.submit").replace(/^./, (letter) => letter.toUpperCase());
  const hint = line.replace(ARROW, `${ARROW}${key} again to send now · `);

  return lines.with(index, truncateToWidth(hint, width, ""));
}

// Pi has no API for its list of queued messages.
export function interjectHint(hasSteer: () => boolean) {
  let list: Container | undefined;

  return {
    attach(tui: TUI): void {
      if (list !== undefined) {
        return;
      }

      const found = tui.children.find(
        (child) =>
          child instanceof Container &&
          child.children.some(
            (row) =>
              row instanceof TruncatedText &&
              row.render(SEARCH_WIDTH).some((line) => line.includes(PI_HINT)),
          ),
      );

      if (!(found instanceof Container)) {
        return;
      }

      const render = found.render.bind(found);

      found.render = (width) => (hasSteer() ? withHint(render(width), width) : render(width));
      list = found;
      tui.requestRender();
    },
    // The list outlives /reload.
    detach(): void {
      if (list !== undefined) {
        Reflect.deleteProperty(list, "render");
        list = undefined;
      }
    },
  };
}
