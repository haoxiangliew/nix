import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { contentText } from "@earendil-works/pi-ai";
import { CustomEditor, sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";
import {
  Container,
  isViewportTUI,
  type Component,
  type OverlayHandle,
  type OverlayOptions,
} from "@earendil-works/pi-tui";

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
class MenuOverlayEditor extends CustomEditor {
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
    const lines = super.render(width);
    const end = lines.lastIndexOf(this.bottomBorder) + 1;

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
    return component instanceof MenuOverlayEditor && component.placement === this.placement;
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
  let editor: MenuOverlayEditor | undefined;

  pi.on("session_start", async (event, ctx) => {
    if (ctx.ui.getEditorComponent() !== undefined) {
      return;
    }

    // On /resume, pi gives the session's prompts to the built-in editor before this event.
    if (event.reason !== "reload" || history.length === 0) {
      sessionPrompts(ctx).forEach(remember);
    }

    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      editor?.hideMenu();
      editor = new MenuOverlayEditor(tui, theme, keybindings, { embedWorkingStatus: true });
      editor.restoreHistory();

      return editor;
    });
  });

  pi.on("session_shutdown", async () => {
    editor?.hideMenu();
  });
}
