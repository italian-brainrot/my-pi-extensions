/**
 * `/compaction-notice` — the way to tell "nothing to report" apart from "not yet reported".
 *
 * The command reads the same branch the handlers do and adds only the counts a human wants: how
 * many compactions the session has, roughly how big the latest one was, and whether the model has
 * been told about it — including the in-between answer, a notice queued but not yet delivered,
 * which the branch alone cannot show.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type LoadedExtension, loadExtension, packageDir } from "../../../test/helpers/extension.ts";
import { NOTICE_MESSAGE } from "../src/index.ts";

let ext: LoadedExtension | undefined;

beforeEach(() => {
  ext = undefined;
});

afterEach(() => {
  ext?.dispose();
});

/** Run the command against a given branch and return the line it told the human. */
async function report(branch: unknown[], sessionId = "s-1"): Promise<string[]> {
  const current = ext as LoadedExtension;
  const notices: string[] = [];
  await current.runCommand("compaction-notice", "", {
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => branch,
    },
    ui: { notify: (message: string) => notices.push(message) },
  });
  return notices;
}

const told = { type: "message", message: { role: "user", content: [{ type: "text", text: NOTICE_MESSAGE }] } };
const compactedEntry = (tokensBefore?: number) => ({
  type: "compaction",
  summary: "a summary",
  ...(tokensBefore === undefined ? {} : { tokensBefore }),
});

describe("/compaction-notice", () => {
  beforeEach(async () => {
    // The queued-notice test leaves the in-flight marker set, and the module is shared until the
    // next reset; the marker-sensitive assertion below would otherwise be reading the previous test.
    vi.resetModules();
    ext = await loadExtension({ packageDir: packageDir("pi-compaction-notice") });
  });

  it("says so plainly when the branch has never been compacted", async () => {
    expect(await report([])).toEqual(["No compaction on this branch, so nothing to tell."]);
  });

  it("counts the compactions and sizes the latest one", async () => {
    const lines = await report([compactedEntry(60_000), told, compactedEntry(143_400)]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("2 compactions on this branch");
    expect(lines[0]).toContain("~143k tokens");
    expect(lines[0]).toContain("has not been told");
  });

  it("leaves the size out when the entry does not carry one", async () => {
    const lines = await report([compactedEntry()]);
    expect(lines[0]).not.toMatch(/tokens/);
    expect(lines[0]).toContain("1 compaction on this branch");
  });

  it("says told only when a notice sits after the compaction", async () => {
    expect((await report([compactedEntry(), told]))[0]).toMatch(/has been told/);
    expect((await report([told, compactedEntry()]))[0]).toMatch(/has not been told/);
  });

  it("admits a notice is in the queue rather than on the branch", async () => {
    // A queued message is invisible to the scan until the run drains it; the marker is the only
    // thing that knows it exists, and the command is where that state is worth showing.
    await ext!.emit(
      {
        type: "session_compact",
        compactionEntry: { type: "compaction", summary: "s", tokensBefore: 120_000 },
        fromExtension: false,
        reason: "threshold",
        willRetry: false,
      },
      ext!.makeContext({ sessionManager: { getSessionId: () => "s-1", getBranch: () => [compactedEntry(120_000)] } }),
    );

    expect((await report([compactedEntry(120_000)]))[0]).toMatch(/notice is already queued/);
    // A different session's in-flight notice does not lend this one a queued message.
    expect((await report([compactedEntry(120_000)], "s-2"))[0]).toMatch(/has not been told/);
  });

  it("says when it cannot read the branch", async () => {
    const notices: string[] = [];
    await ext!.runCommand("compaction-notice", "", {
      sessionManager: {
        getSessionId: () => "s-1",
        getBranch: () => {
          throw new Error("This context has been replaced.");
        },
      },
      ui: { notify: (message: string) => notices.push(message) },
    });
    expect(notices[0]).toMatch(/no branch to read/);
  });
});
