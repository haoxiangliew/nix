import type {
  ExtensionAPI,
  ExtensionContext,
  KeybindingsManager,
} from "@earendil-works/pi-coding-agent";

import { contentText } from "@earendil-works/pi-ai";
import { CustomEditor, sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";
import {
  Container,
  CURSOR_MARKER,
  isKeyRepeat,
  isViewportTUI,
  truncateToWidth,
  wrapTextWithAnsi,
  type Component,
  type OverlayHandle,
  type OverlayOptions,
  type TUI,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { interjectHint, interjector, type Interjector } from "./lib/interject/index.ts";
import {
  parseClick,
  releaseFrames,
  wrapFrames,
  type Click,
  type Prompt,
} from "./lib/prompt/index.ts";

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

// Pi leaves blank rows below the footer when an inline menu shrinks.
class PromptEditor extends CustomEditor {
  private bottomBorder = "";
  private menu: string[] = [];
  private handle: OverlayHandle | undefined;
  private measuring = false;
  private readonly placement = {
    anchor: "bottom-left",
    width: "100%",
    margin: { bottom: 0 },
    nonCapturing: true,
  } satisfies OverlayOptions;
  private suggestion = "";
  private readonly keys: KeybindingsManager;
  private readonly dim: (text: string) => string;
  private readonly ctx: ExtensionContext;
  private readonly interjector: Interjector;
  private readonly showHint: (tui: TUI) => void;
  private returnedQueue: string | undefined;
  private prompt: Prompt | undefined;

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

  // Set only until the render that drew it has written its output.
  drawnPrompt(): Prompt | undefined {
    return this.prompt;
  }

  override handleInput(data: string): void {
    const click = parseClick(data);

    if (click !== undefined) {
      this.moveCursorTo(click);

      return;
    }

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

  protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
    this.bottomBorder = super.renderBottomBorder(width, hiddenLineCount);

    return this.bottomBorder;
  }

  override render(width: number): string[] {
    if (this.interjector.hasSteer()) {
      this.showHint(this.tui);
    }

    const lines = this.withSuggestion(super.render(width), width);
    const end = lines.lastIndexOf(this.bottomBorder) + 1;

    this.notePrompt(lines, end);

    // The background task list renders the editor, so measuring it here would recurse.
    if (this.measuring) {
      return lines.slice(0, end);
    }

    const menu = [this.borderColor("─".repeat(width)), ...lines.slice(end)];

    const below = this.isShowingAutocomplete()
      ? this.rowsBelow(width, end, menu.length)
      : undefined;

    if (below === undefined || end === lines.length) {
      this.hideMenu();

      return lines;
    }

    this.menu = menu;
    this.placement.margin.bottom = below + end;
    this.handle ??= this.tui.showOverlay(
      { render: () => this.renderMenu(), invalidate() {} },
      this.placement,
    );

    return lines.slice(0, end);
  }

  hideMenu(): void {
    this.handle?.hide();
    this.handle = undefined;
  }

  private notePrompt(lines: string[], end: number): void {
    const cursor = lines.findIndex((line) => line.includes(CURSOR_MARKER)) - 1;

    this.prompt =
      cursor < 0 || isViewportTUI(this.tui) ? undefined : { rows: end - 2, cursorRow: cursor };

    queueMicrotask(() => {
      this.prompt = undefined;
    });
  }

  private moveCursorTo({ column, row }: Click): void {
    // Row 0 is the top border.
    const y = row + 1;

    this.handleMouse({
      type: "click",
      button: "left",
      x: column,
      y,
      screenX: column,
      screenY: y,
      width: this.tui.terminal.columns,
      height: this.tui.terminal.rows,
      shift: false,
      alt: false,
      ctrl: false,
      clickCount: 1,
    });
    this.tui.requestRender();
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

  private renderMenu(): string[] {
    if (this.slot() !== -1) {
      return this.menu;
    }

    // A dialog replaced the editor, so render() can't hide the menu.
    queueMicrotask(() => this.hideMenu());

    return [];
  }

  private slot(): number {
    return this.tui.children.findIndex(
      (child) =>
        this.isSameEditor(child) ||
        (child instanceof Container && child.children.some((nested) => this.isSameEditor(nested))),
    );
  }

  // pi-better-background-tasks mounts a Proxy around the editor, so `===` fails.
  private isSameEditor(component: Component): boolean {
    return component instanceof PromptEditor && component.placement === this.placement;
  }

  private rowsBelow(width: number, editorRows: number, menuRows: number): number | undefined {
    const slot = this.slot();

    if (slot === -1 || isViewportTUI(this.tui)) {
      return undefined;
    }

    const rows = (children: Component[]) =>
      children.reduce((total, child) => total + child.render(width).length, 0);

    this.measuring = true;

    try {
      const below = rows(this.tui.children.slice(slot + 1));
      const above = rows(this.tui.children.slice(0, slot));

      const fillsScreen = above + editorRows + below >= this.tui.terminal.rows;
      const menuFits = menuRows + editorRows + below <= this.tui.terminal.rows;

      return fillsScreen && menuFits ? below : undefined;
    } finally {
      this.measuring = false;
    }
  }
}

export default function (pi: ExtensionAPI) {
  let editor: PromptEditor | undefined;
  let terminal: TUI["terminal"] | undefined;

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
      terminal = tui.terminal;
      wrapFrames(terminal, () => editor?.drawnPrompt());
      editor?.hideMenu();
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
    editor?.hideMenu();
    hint.detach();

    if (terminal !== undefined) {
      releaseFrames(terminal);
    }
  });
}
