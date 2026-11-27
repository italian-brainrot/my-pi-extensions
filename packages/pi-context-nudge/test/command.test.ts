/**
 * `/context-nudge`, which is how a human checks what this extension is looking at.
 *
 * The extension speaks once per context climb and then holds its silence, so the difference between
 * "nothing to report" and "already reported" is invisible from outside unless something says it. These are
 * the sentences it says about itself: the measured percentage, the threshold it is standing relative to,
 * and whether the agent has been told in this context.
 */

import { afterEach, describe, expect, it } from "vitest";
import { type LoadedExtension, loadExtension, packageDir } from "../../../test/helpers/extension.ts";
import { NUDGE_MESSAGE } from "../src/index.ts";

let ext: LoadedExtension | undefined;

afterEach(() => {
  ext?.dispose();
  ext = undefined;
});

async function load(): Promise<LoadedExtension> {
  ext = await loadExtension({ packageDir: packageDir("pi-context-nudge") });
  return ext;
}

/** Run the command against a session at `percent` with `branch` behind it. */
async function report(percent: number | undefined, branch: unknown[] = []): Promise<string> {
  const current = ext as LoadedExtension;
  const notices: string[] = [];

  await current.runCommand("context-nudge", "", {
    ui: { notify: (message: string, level?: string) => notices.push(`${level ?? "info"}: ${message}`) },
    ...(percent === undefined
      ? { getContextUsage: () => undefined }
      : { getContextUsage: () => ({ tokens: Math.round(percent * 1_000), contextWindow: 100_000, percent }) }),
    sessionManager: { getBranch: () => branch },
  });

  return notices.join("\n");
}

const told = (text = NUDGE_MESSAGE) => ({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
const compacted = { type: "compaction", summary: "everything before it, in short" };

describe("/context-nudge", () => {
  it("is the only thing this extension adds besides the one message", async () => {
    const current = await load();

    expect([...current.tools.keys()]).toEqual([]);
    expect([...current.commands.keys()]).toEqual(["context-nudge"]);
    expect([...current.handlers.keys()].sort()).toEqual(["turn_end"]);
  });

  it("reports a session still below the line", async () => {
    await load();

    const text = await report(41);
    expect(text).toContain("41%");
    expect(text).toContain("below the 75% threshold");
    expect(text).toContain("not been told yet");
  });

  it("reports one above the line that it has already told", async () => {
    await load();

    expect(await report(81, [told()])).toContain("has been told");
    expect(await report(81, [])).toContain("at or above the 75% threshold");
    expect(await report(81, [])).toContain("not been told yet");
  });

  it("credits a compaction with taking the last telling away", async () => {
    await load();

    expect(await report(81, [told(), compacted])).toContain("not been told yet");
  });

  it("says when there is nothing to compare against", async () => {
    await load();

    expect(await report(undefined)).toMatch(/not known/i);
    expect(await report(undefined)).toContain("75%");
  });

  it("is a report and not a second voice into the session", async () => {
    const current = await load();

    await report(81);
    expect(current.sent).toEqual([]);
  });

  it("keeps working when the context cannot be read at all", async () => {
    const current = await load();

    await expect(
      current.runCommand("context-nudge", "", {
        ui: { notify: () => {} },
        getContextUsage: () => {
          throw new Error("This context has been replaced.");
        },
        sessionManager: {
          getBranch: () => {
            throw new Error("This context has been replaced.");
          },
        },
      }),
    ).resolves.toBeUndefined();
  });
});
