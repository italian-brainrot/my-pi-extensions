import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type LoadedExtension, loadExtension, packageDir } from "../../../test/helpers/extension.ts";

let ext: LoadedExtension;

beforeAll(async () => {
  ext = await loadExtension({ packageDir: packageDir("pi-subagent") });
});

afterAll(() => {
  ext?.dispose();
});

describe("registration", () => {
  it("adds one subagent tool", () => {
    expect([...ext.tools.keys()]).toEqual(["subagent"]);
  });

  it("requires a non-empty prompt and renders its own call and result", () => {
    const tool = ext.tools.get("subagent")!;
    const properties = (tool.parameters as any).properties;

    expect(properties.prompt.minLength).toBeGreaterThan(0);
    expect(typeof tool.execute).toBe("function");
    expect(typeof tool.renderCall).toBe("function");
    expect(typeof tool.renderResult).toBe("function");
    expect(tool.description).toContain("subagent");
    expect(tool.executionMode).toBe("sequential");
  });

  it("renders partial results as running and includes their tool calls", () => {
    const tool = ext.tools.get("subagent")!;
    const component = tool.renderResult!(
      {
        content: [{ type: "text", text: "Subagent is running..." }],
        details: {
          prompt: "work",
          exitCode: null,
          status: "running",
          messages: [
            {
              role: "assistant",
              content: [{ type: "toolCall", name: "bash", arguments: { command: "pwd" } }],
            },
          ],
          stderr: "",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
        },
      },
      { expanded: false, isPartial: true },
      { fg: (_token: string, text: string) => text, bold: (text: string) => text } as any,
      {} as any,
    ) as any;

    expect(component.text).toContain("[running]");
    expect(component.text).toContain("$ pwd");
    expect(component.text).not.toContain("✓");
  });

  it("does not hand the tool to a subagent, so delegation does not cascade", async () => {
    // The depth guard is read at module load, so each env variant needs its own module instance.
    vi.resetModules();
    const nested = await loadExtension({ packageDir: packageDir("pi-subagent"), env: { PI_SUBAGENT_DEPTH: "1" } });
    expect([...nested.tools.keys()]).toEqual([]);
    nested.dispose();
  });

  it("stops delegation entirely when the maximum depth is zero", async () => {
    vi.resetModules();
    const none = await loadExtension({ packageDir: packageDir("pi-subagent"), env: { PI_SUBAGENT_MAX_DEPTH: "0" } });
    expect([...none.tools.keys()]).toEqual([]);
    none.dispose();
  });

  it("allows deeper delegation when PI_SUBAGENT_MAX_DEPTH is raised", async () => {
    vi.resetModules();
    const deeper = await loadExtension({
      packageDir: packageDir("pi-subagent"),
      env: { PI_SUBAGENT_DEPTH: "1", PI_SUBAGENT_MAX_DEPTH: "2" },
    });
    expect([...deeper.tools.keys()]).toEqual(["subagent"]);
    deeper.dispose();
  });

  it("falls back to the default depth for unusable environment values", async () => {
    for (const value of ["", "abc", "-2", "NaN", "Infinity", "0junk", "1.5"]) {
      vi.resetModules();
      const loaded = await loadExtension({ packageDir: packageDir("pi-subagent"), env: { PI_SUBAGENT_MAX_DEPTH: value } });
      expect([...loaded.tools.keys()], `PI_SUBAGENT_MAX_DEPTH=${JSON.stringify(value)}`).toEqual(["subagent"]);
      loaded.dispose();
    }
  });

  it("does not parse a partially numeric depth as a real nesting level", async () => {
    for (const value of ["1junk", "1.5"]) {
      vi.resetModules();
      const loaded = await loadExtension({ packageDir: packageDir("pi-subagent"), env: { PI_SUBAGENT_DEPTH: value } });
      expect([...loaded.tools.keys()], `PI_SUBAGENT_DEPTH=${JSON.stringify(value)}`).toEqual(["subagent"]);
      loaded.dispose();
    }
  });
});
