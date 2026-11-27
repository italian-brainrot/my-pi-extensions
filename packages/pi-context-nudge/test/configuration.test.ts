/**
 * `PI_CONTEXT_NUDGE_AT`, which is read once when the module loads.
 *
 * Each test loads its own instance with the value named in `env`, after `vi.resetModules()`, so no two of
 * them share a module that already decided on a different threshold. The stderr line for a value that is
 * not a percentage is part of the behaviour: a typo in this variable either silences the extension or
 * makes it talk too early, and both are worth saying out loud.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type LoadedExtension, loadExtension, packageDir } from "../../../test/helpers/extension.ts";

let ext: LoadedExtension | undefined;
let stderr: string;
let write: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  stderr = "";
  write = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(() => {
  ext?.dispose();
  ext = undefined;
  write.mockRestore();
});

/**
 * Load the extension with one value of `PI_CONTEXT_NUDGE_AT`.
 *
 * The reset is here rather than in `beforeEach` because the threshold is read as the module is evaluated:
 * one reset per test would give a test that loads twice — or a loop over values — the first load's
 * threshold for every one of them, quietly.
 */
async function load(at: string | undefined): Promise<LoadedExtension> {
  ext?.dispose();
  vi.resetModules();
  ext = await loadExtension({
    packageDir: packageDir("pi-context-nudge"),
    env: { PI_CONTEXT_NUDGE_AT: at },
  });
  return ext;
}

/** One `turn_end` at a given percentage, in a session with nothing on its branch. */
async function turnAt(current: LoadedExtension, percent: number): Promise<string[]> {
  await current.emit(
    { type: "turn_end", message: { role: "assistant", stopReason: "toolUse", content: [] }, toolResults: [] },
    current.makeContext({
      signal: new AbortController().signal,
      getContextUsage: () => ({ tokens: Math.round(percent * 1_000), contextWindow: 100_000, percent }),
      sessionManager: { getBranch: () => [] },
    }),
  );

  return current.sent.map((entry) => String(entry.content ?? ""));
}

describe("PI_CONTEXT_NUDGE_AT", () => {
  it("moves the line, and the number the model is told", async () => {
    const current = await load("90");

    expect(await turnAt(current, 88)).toEqual([]);

    const [sentence] = await turnAt(current, 92);
    expect(sentence).toContain("90% context reached");
    expect(sentence).toContain("[this is an automatic notification from Pi]");
  });

  it("treats 100 as a line worth drawing", async () => {
    const current = await load("100");

    expect(await turnAt(current, 99.4)).toEqual([]);
    expect(await turnAt(current, 100)).toHaveLength(1);
  });

  it("says nothing at all when it is 0", async () => {
    const current = await load("0");

    expect(await turnAt(current, 99.9)).toEqual([]);

    const notices: string[] = [];
    await current.runCommand("context-nudge", "", { ui: { notify: (message: string) => notices.push(message) } });
    expect(notices.join(" ")).toMatch(/off/i);
  });

  it("uses the default, and says so, for anything that is not a whole percentage", async () => {
    for (const value of ["75.5", "0x50", "1_000", "eighty", "101", "-25", " 8 0 "]) {
      stderr = "";
      const current = await load(value);

      expect(await turnAt(current, 76), value).toHaveLength(1);
      expect(stderr, value).toContain("ignoring PI_CONTEXT_NUDGE_AT");
      expect(stderr, value).toContain("75");
    }
  });

  it("reads a padded value as the number it spells, and an empty one as unset", async () => {
    const padded = await load(" 80 ");
    expect(await turnAt(padded, 76)).toEqual([]);
    expect(await turnAt(padded, 82)).toHaveLength(1);

    stderr = "";
    const unset = await load("");
    expect(stderr).toBe("");
    expect(await turnAt(unset, 76)).toHaveLength(1);
  });
});
