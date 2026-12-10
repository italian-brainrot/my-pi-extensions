/**
 * `PI_COMPACTION_NOTICE_DEBUG`, which is read once when the module loads.
 *
 * Debug output is how a human tells "the scan said this branch was already announced" apart from
 * "the event never reached the extension", so the lines have to appear for the spellings the
 * variable's documentation accepts and stay out of the way otherwise. Each test loads its own
 * instance after `vi.resetModules()`, because the flag is decided as the module is evaluated.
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

async function load(debug: string | undefined): Promise<LoadedExtension> {
  ext?.dispose();
  vi.resetModules();
  ext = await loadExtension({
    packageDir: packageDir("pi-compaction-notice"),
    env: { PI_COMPACTION_NOTICE_DEBUG: debug },
  });
  return ext;
}

/** One `before_agent_start` over a branch with nothing on it — a decision that says nothing to anyone. */
async function quietRun(current: LoadedExtension): Promise<void> {
  await current.emit(
    { type: "before_agent_start", messageType: "user", prompt: "hi", systemPrompt: "", systemPromptOptions: {} },
    current.makeContext({ sessionManager: { getSessionId: () => "s-1", getBranch: () => [] } }),
  );
}

describe("PI_COMPACTION_NOTICE_DEBUG", () => {
  it("writes the quiet decisions when it is on", async () => {
    const current = await load("1");
    await quietRun(current);

    expect(stderr).toContain("pi-compaction-notice:");
    expect(stderr).toContain("quiet");
  });

  it("accepts the other spellings of on", async () => {
    for (const value of ["true", "TRUE", "yes", "on"]) {
      stderr = "";
      await quietRun(await load(value));
      expect(stderr, value).toContain("quiet");
    }
  });

  it("keeps quiet when it is unset, empty, or anything else", async () => {
    for (const value of [undefined, "", "0", "no", "perhaps"]) {
      stderr = "";
      await quietRun(await load(value));
      expect(stderr, String(value)).toBe("");
    }
  });

  it("says which reason it told about, and which one it deferred", async () => {
    const current = await load("1");
    const event = (reason: string) =>
      current.emit(
        {
          type: "session_compact",
          compactionEntry: { type: "compaction", summary: "s", tokensBefore: 1 },
          fromExtension: false,
          reason,
          willRetry: false,
        },
        current.makeContext({ sessionManager: { getSessionId: () => "s-1", getBranch: () => [] } }),
      );

    await event("threshold");
    expect(stderr).toContain("told the agent about the threshold compaction");

    await event("manual");
    expect(stderr).toContain("manual compaction: the notice waits for the next run");
  });
});
