/**
 * pi-system-prompt — show Pi's effective system prompt without adding it to the conversation.
 *
 * The command stores the current or run-scoped effective prompt in a custom entry. Custom entries
 * are TUI-only: unlike custom messages, they are not sent to the model. The renderer uses raw text
 * rather than Markdown so XML, backticks, and other prompt syntax remain visible verbatim.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Text, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export const SYSTEM_PROMPT_ENTRY_TYPE = "system-prompt";

interface SystemPromptEntryData {
  prompt: string;
  source: "current" | "last-run" | "active";
}

/**
 * A small raw-text component. `Text` is convenient for ordinary messages, but it replaces tabs
 * and adds padding. This component keeps the prompt's lines intact and only wraps at the terminal
 * width, using Pi's own ANSI-aware wrapping utility.
 */
class PromptText implements Component {
  private cachedWidth = -1;
  private cachedLines: readonly string[] = [];

  constructor(private readonly prompt: string) {}

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    if (this.cachedWidth !== safeWidth) {
      this.cachedLines = wrapTextWithAnsi(this.prompt, safeWidth);
      this.cachedWidth = safeWidth;
    }
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedWidth = -1;
  }
}

export default function (pi: ExtensionAPI): void {
  // `ctx.getSystemPrompt()` at command time can describe the next base prompt after a run has
  // finished. Keep the prompt from the run itself, after all before_agent_start handlers have run.
  let lastRunPrompt: string | undefined;

  pi.on("agent_start", (_event, ctx) => {
    lastRunPrompt = ctx.getSystemPrompt();
  });
  pi.on("session_start", () => {
    lastRunPrompt = undefined;
  });
  pi.on("session_shutdown", () => {
    lastRunPrompt = undefined;
  });

  pi.registerEntryRenderer<SystemPromptEntryData>(SYSTEM_PROMPT_ENTRY_TYPE, (entry, _options, theme) => {
    const prompt = typeof entry.data?.prompt === "string" ? entry.data.prompt : "";
    const source = entry.data?.source;
    const sourceLabel = source === "last-run" ? "last run" : source === "active" ? "active run" : "current";
    const container = new Container();
    container.addChild(new Text(theme.fg("accent", `[system-prompt · ${sourceLabel} · visual only]`), 0, 0));
    container.addChild(new PromptText(prompt));
    return container;
  });

  pi.registerCommand("system-prompt", {
    description: "Show the full effective system prompt as a read-only visual entry",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/system-prompt requires interactive TUI mode", "error");
        return;
      }

      const active = !ctx.isIdle();
      const lastPrompt = lastRunPrompt;
      const useLastRun = !active && lastPrompt !== undefined;
      const prompt = useLastRun ? lastPrompt : ctx.getSystemPrompt();
      const source = active ? "active" : useLastRun ? "last-run" : "current";

      // Do not use sendMessage()/sendUserMessage(): this is deliberately display-only.
      pi.appendEntry<SystemPromptEntryData>(SYSTEM_PROMPT_ENTRY_TYPE, { prompt, source });
    },
  });
}
