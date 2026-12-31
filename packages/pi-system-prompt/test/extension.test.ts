import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type LoadedExtension, loadExtension, packageDir } from "../../../test/helpers/extension.ts";
import { SYSTEM_PROMPT_ENTRY_TYPE } from "../src/index.ts";

let ext: LoadedExtension;

beforeAll(async () => {
  ext = await loadExtension({ packageDir: packageDir("pi-system-prompt") });
});

beforeEach(async () => {
  ext.appendedEntries.length = 0;
  ext.sent.length = 0;
  await ext.emit({ type: "session_start", reason: "startup" });
});

afterAll(() => {
  ext?.dispose();
});

function renderPrompt(prompt: string, width = 10_000): readonly string[] {
  const renderer = ext.entryRenderers.get(SYSTEM_PROMPT_ENTRY_TYPE);
  if (!renderer) throw new Error("system-prompt entry renderer was not registered");
  const component = renderer(
    { data: { prompt } },
    { expanded: false, keyText: () => "", keyHint: () => "" },
    { fg: (_token: string, text: string) => text },
  );
  return component.render(width);
}

describe("pi-system-prompt", () => {
  it("registers a command, a visual entry renderer, and run-scoped prompt capture", () => {
    expect(ext.tools.size).toBe(0);
    expect(ext.commands.has("system-prompt")).toBe(true);
    expect(ext.entryRenderers.has(SYSTEM_PROMPT_ENTRY_TYPE)).toBe(true);
    expect([...ext.handlers.keys()].sort()).toEqual(["agent_start", "session_shutdown", "session_start"]);
  });

  it("appends the effective prompt as a visual entry without sending a message", async () => {
    const prompt = "first line\n\n<project_context>\n# raw `text`\n</project_context>";
    await ext.runCommand("system-prompt", "", {
      mode: "tui",
      isIdle: () => true,
      getSystemPrompt: () => prompt,
      ui: { notify: () => {} },
    });

    expect(ext.appendedEntries).toEqual([{ customType: SYSTEM_PROMPT_ENTRY_TYPE, data: { prompt, source: "current" } }]);
    expect(ext.sent).toEqual([]);
  });

  it("prefers the prompt captured at agent_start after a run", async () => {
    await ext.emit({ type: "agent_start" }, ext.makeContext({ getSystemPrompt: () => "prompt with run sections" }));
    await ext.runCommand("system-prompt", "", {
      mode: "tui",
      isIdle: () => true,
      getSystemPrompt: () => "next base prompt",
      ui: { notify: () => {} },
    });

    expect(ext.appendedEntries).toEqual([
      {
        customType: SYSTEM_PROMPT_ENTRY_TYPE,
        data: { prompt: "prompt with run sections", source: "last-run" },
      },
    ]);
  });

  it("uses the active run prompt and resets captured state at a session boundary", async () => {
    await ext.emit({ type: "agent_start" }, ext.makeContext({ getSystemPrompt: () => "previous run" }));
    await ext.runCommand("system-prompt", "", {
      mode: "tui",
      isIdle: () => false,
      getSystemPrompt: () => "active run prompt",
      ui: { notify: () => {} },
    });
    expect(ext.appendedEntries[0]?.data).toEqual({ prompt: "active run prompt", source: "active" });

    await ext.emit({ type: "session_start", reason: "new" });
    await ext.runCommand("system-prompt", "", {
      mode: "tui",
      isIdle: () => true,
      getSystemPrompt: () => "new session prompt",
      ui: { notify: () => {} },
    });
    expect(ext.appendedEntries[1]?.data).toEqual({ prompt: "new session prompt", source: "current" });
  });

  it("renders the complete prompt as raw text, including whitespace and prompt syntax", () => {
    const prompt = [
      "You are a coding assistant.",
      "",
      '<project_instructions path="/tmp/AGENTS.md">',
      "# Keep `backticks` and <tags> literal",
      "\tkeep	this spacing  ",
      "</project_instructions>",
    ].join("\n");

    const lines = renderPrompt(prompt);

    // The first line is the extension's label, not part of the prompt snapshot.
    expect(lines.slice(1)).toEqual(prompt.split("\n"));
  });

  it("wraps long lines without truncating the prompt", () => {
    const lines = renderPrompt("one two three four", 7);

    expect(lines.slice(1).join(" ")).toContain("one");
    expect(lines.slice(1).join(" ")).toContain("four");
    expect(lines.length).toBeGreaterThan(2);
  });

  it("does not append anything outside interactive TUI mode", async () => {
    const notifications: unknown[][] = [];
    await ext.runCommand("system-prompt", "", {
      mode: "print",
      getSystemPrompt: () => {
        throw new Error("the prompt should not be read in print mode");
      },
      ui: { notify: (...args: unknown[]) => notifications.push(args) },
    });

    expect(ext.appendedEntries).toEqual([]);
    expect(notifications).toEqual([["/system-prompt requires interactive TUI mode", "error"]]);
  });
});
