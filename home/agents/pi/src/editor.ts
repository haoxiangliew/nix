import type {
  ExtensionAPI,
  ExtensionContext,
  KeybindingsManager,
} from "@earendil-works/pi-coding-agent";

import { contentText } from "@earendil-works/pi-ai";
import { CustomEditor, sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";
import { isKeyRepeat, truncateToWidth, wrapTextWithAnsi, type TUI } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { interjectHint, interjector, type Interjector } from "./lib/interject/index.ts";

// Keeps prompt history across /reload.
declare global {
  var piPromptHistory: string[] | undefined;
}

const MAX_HISTORY = 100;

const history = (globalThis.piPromptHistory ??= []);

function remember(text: string): void {
  const prompt = text.trim();

  if (prompt === "") {
    return;
  }

  const existing = history.indexOf(prompt);

  if (existing !== -1) {
    history.splice(existing, 1);
  }

  history.push(prompt);
  history.splice(0, history.length - MAX_HISTORY);
}

function sessionPrompts(ctx: ExtensionContext): string[] {
  return ctx.sessionManager
    .buildContextEntries()
    .flatMap(sessionEntryToContextMessages)
    .flatMap((message) => (message.role === "user" ? [contentText(message.content, "")] : []));
}

class PromptEditor extends CustomEditor {
  private suggestion = "";
  private readonly keys: KeybindingsManager;
  private readonly dim: (text: string) => string;
  private readonly ctx: ExtensionContext;
  private readonly interjector: Interjector;
  private readonly showHint: (tui: TUI) => void;
  private returnedQueue: string | undefined;

  constructor(
    dim: (text: string) => string,
    ctx: ExtensionContext,
    interjections: Interjector,
    showHint: (tui: TUI) => void,
    ...[tui, theme, keys, options]: ConstructorParameters<typeof CustomEditor>
  ) {
    super(tui, theme, keys, options);
    this.dim = dim;
    this.ctx = ctx;
    this.interjector = interjections;
    this.showHint = showHint;
    this.keys = keys;
  }

  suggest(text: string): void {
    if (text !== this.suggestion) {
      this.suggestion = text;
      this.tui.requestRender();
    }
  }

  override handleInput(data: string): void {
    if (this.showsSuggestion() && this.handleSuggestionKey(data)) {
      return;
    }

    if (this.isEmptySubmit(data) && this.interjector.interject(this.ctx, () => this.abort())) {
      return;
    }

    super.handleInput(data);

    if (this.keys.matches(data, "app.message.dequeue")) {
      this.interjector.forgetQueue();
    }
  }

  override setText(text: string): void {
    if (this.returnedQueue === undefined) {
      super.setText(text);
    } else {
      this.returnedQueue = text;
    }
  }

  override addToHistory(text: string): void {
    super.addToHistory(text);
    remember(text);
  }

  restoreHistory(): void {
    for (const text of history) {
      super.addToHistory(text);
    }
  }

  override render(width: number): string[] {
    if (this.interjector.hasSteer()) {
      this.showHint(this.tui);
    }

    return this.withSuggestion(super.render(width), width);
  }

  private isEmptySubmit(data: string): boolean {
    return (
      this.keys.matches(data, "tui.input.submit") &&
      !isKeyRepeat(data) &&
      this.getText().trim() === "" &&
      !this.isShowingAutocomplete()
    );
  }

  // Pi puts queued messages in the editor when it aborts.
  private abort(): string {
    this.returnedQueue = "";

    try {
      this.ctx.abort();

      return this.returnedQueue;
    } finally {
      this.returnedQueue = undefined;
    }
  }

  private showsSuggestion(): boolean {
    return this.suggestion !== "" && this.getText() === "" && !this.isShowingAutocomplete();
  }

  private handleSuggestionKey(data: string): boolean {
    const accepted =
      this.keys.matches(data, "tui.input.tab") || this.keys.matches(data, "tui.editor.cursorRight");

    // While pi is busy, Escape cancels its work.
    const dismissed = this.keys.matches(data, "app.interrupt") && this.ctx.isIdle();

    if (!accepted && !dismissed) {
      return false;
    }

    const text = this.suggestion;

    this.suggest("");

    if (accepted) {
      this.insertTextAtCursor(text);
    }

    return true;
  }

  // An empty editor renders its top border, the cursor row and its bottom border.
  private withSuggestion(lines: string[], width: number): string[] {
    const [top, cursorRow, ...rest] = lines;

    if (!this.showsSuggestion() || top === undefined || cursorRow === undefined) {
      return lines;
    }

    const padding = Math.min(this.getPaddingX(), Math.max(0, Math.floor((width - 1) / 2)));
    const textWidth = width - 2 * padding - 1;

    if (textWidth < 1) {
      return lines;
    }

    const cursor = truncateToWidth(cursorRow, padding + 1, "");
    const indent = " ".repeat(padding + 1);

    const rows = wrapTextWithAnsi(this.suggestion, textWidth).map(
      (row, index) => `${index === 0 ? cursor : indent}${this.dim(row)}`,
    );

    return [top, ...rows, ...rest];
  }
}

export default function (pi: ExtensionAPI) {
  let editor: PromptEditor | undefined;

  const interjections = interjector(pi);
  const hint = interjectHint(() => interjections.hasSteer());

  pi.events.on("prompt-suggestion:show", (text) => {
    Value.Assert(Type.String(), text);
    editor?.suggest(text);
  });

  pi.on("session_start", async (event, ctx) => {
    if (ctx.ui.getEditorComponent() !== undefined) {
      return;
    }

    // On /resume, pi gives the session's prompts to the built-in editor before this event.
    if (event.reason !== "reload" || history.length === 0) {
      sessionPrompts(ctx).forEach(remember);
    }

    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      editor = new PromptEditor(
        (text) => ctx.ui.theme.fg("dim", text),
        ctx,
        interjections,
        (instance) => hint.attach(instance),
        tui,
        theme,
        keybindings,
        { embedWorkingStatus: true },
      );
      editor.restoreHistory();

      return editor;
    });
  });

  pi.on("session_shutdown", async () => {
    hint.detach();
  });
}
