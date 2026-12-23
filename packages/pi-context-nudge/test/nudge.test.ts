/**
 * What the extension says, when, and how often — driven through `turn_end`, the one event it watches.
 *
 * There is no tool here and no state on disk: a nudge is a user message, so these tests ask two
 * questions of every situation. Did the sentence reach the session, queued for the model's next request?
 * And does the branch the session carries answer "already told" when it should, and "not yet" when a
 * compaction has put the earlier telling out of the model's reach?
 *
 * The percentage is supplied by `getContextUsage`, the same call the footer and auto-compaction read, so
 * a test decides the context state directly rather than by filling a window with text. The wording comes
 * from the extension except where it is deliberately pinned: the sentence is the product here, and
 * rewording it should fail something.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type LoadedExtension, loadExtension, packageDir, type SentMessage } from "../../../test/helpers/extension.ts";
import { NUDGE_MESSAGE } from "../src/index.ts";

let ext: LoadedExtension | undefined;

beforeEach(() => {
  ext = undefined;
});

afterEach(() => {
  ext?.dispose();
});

/** The context state Pi reports for a window of 100k at the given percentage. */
function usage(percent: number): { tokens: number; contextWindow: number; percent: number } {
  return { tokens: Math.round(percent * 1_000), contextWindow: 100_000, percent };
}

interface Turn {
  /** The percentage to report; null reports a reading with no percentage, and omitting it reports nothing. */
  at?: number | null;
  /** The assistant message's stop reason. */
  stopReason?: string;
  /** Entries on the branch, in order from the start of the session. */
  branch?: unknown[];
  /** An already-interrupted run, which is a run whose queue is on its way out. */
  aborting?: boolean;
}

/**
 * Fire `turn_end` the way a live run does, and report what the extension did about it.
 *
 * The signal is a live one unless the test says otherwise: the harness context is built with an aborted
 * signal, because most of what the suite exercises is a tool call obeying an Escape that already happened.
 */
async function turnEnd(options: Turn = {}): Promise<{ sent: SentMessage[]; notices: string[] }> {
  const current = ext as LoadedExtension;
  const notices: string[] = [];
  const before = current.sent.length;

  // `at` omitted is Pi having nothing to say about the context; `at: null` is a reading whose percentage
  // is not known. Both mean there is nothing to compare against the threshold.
  const reported =
    options.at === null
      ? { tokens: null, contextWindow: 100_000, percent: null }
      : options.at === undefined
        ? undefined
        : usage(options.at);

  await current.emit(
    {
      type: "turn_end",
      turnIndex: 0,
      message: { role: "assistant", stopReason: options.stopReason ?? "toolUse", content: [] },
      toolResults: [],
    },
    current.makeContext({
      ...(options.aborting ? { signal: AbortSignal.abort() } : { signal: new AbortController().signal }),
      getContextUsage: () => reported,
      ui: { notify: (message: string) => notices.push(message) },
      sessionManager: {
        getSessionId: () => "s-1",
        getSessionFile: () => "/tmp/s-1.jsonl",
        getBranch: () => options.branch ?? [],
      },
    }),
  );

  return { sent: current.sent.slice(before), notices };
}

const told = (text = NUDGE_MESSAGE) => ({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
const compacted = { type: "compaction", summary: "a summary of everything before it" };
const summarized = { type: "branch_summary", summary: "a summary of the branch it left" };

describe("the sentence", () => {
  it("is the one this extension exists to send", () => {
    expect(NUDGE_MESSAGE).toBe(
      "[this is an automatic notification from Pi] 75% context reached, if you have substantial work left to do, use takeover tool soon.",
    );
  });

  it("reaches the session queued for the model's next request", async () => {
    ext = await loadExtension({ packageDir: packageDir("pi-context-nudge") });

    const { sent } = await turnEnd({ at: 76 });
    expect(sent).toEqual([{ content: NUDGE_MESSAGE, options: { deliverAs: "steer" } }]);
  });

  it("goes off at the threshold and not one percent before it", async () => {
    ext = await loadExtension({ packageDir: packageDir("pi-context-nudge") });

    expect((await turnEnd({ at: 74.9 })).sent).toEqual([]);
    expect((await turnEnd({ at: 75 })).sent).toHaveLength(1);
  });

  it("is said once, and the telling is what keeps it to one", async () => {
    ext = await loadExtension({ packageDir: packageDir("pi-context-nudge") });

    // Three turns further up the same window. Only the first has a branch with no nudge on it, which is
    // the whole of the repeat prevention: nothing is counted, and nothing is missed when a message goes
    // undelivered, because then there is no message on the branch to find.
    expect((await turnEnd({ at: 76 })).sent).toHaveLength(1);
    expect((await turnEnd({ at: 80, branch: [told()] })).sent).toEqual([]);
    expect((await turnEnd({ at: 95, branch: [told(), { type: "message", message: { role: "assistant", content: [] } }] })).sent).toEqual(
      [],
    );
  });
});

describe("what counts as already told", () => {
  it("reads the transcript rather than a memory of it", async () => {
    ext = await loadExtension({ packageDir: packageDir("pi-context-nudge") });

    // A `/reload`, a resume, or a session replacement hands over a module that has never seen this
    // session, and the branch is enough to know what the model was already told.
    expect((await turnEnd({ at: 80, branch: [told()] })).sent).toEqual([]);
    expect((await turnEnd({ at: 80, branch: [] })).sent).toHaveLength(1);
  });

  it("says it again once a compaction has taken the first telling out of the model's view", async () => {
    ext = await loadExtension({ packageDir: packageDir("pi-context-nudge") });

    // The transcript still holds the sentence; the context does not, because everything before the
    // compaction reaches the model as a summary. Filling the window again deserves a second telling.
    expect((await turnEnd({ at: 80, branch: [told(), compacted] })).sent).toHaveLength(1);

    // The other order is a session that was told after its last reset, and is standing on that telling.
    expect((await turnEnd({ at: 80, branch: [compacted, told()] })).sent).toEqual([]);
  });

  it("treats a branch summary the same way", async () => {
    ext = await loadExtension({ packageDir: packageDir("pi-context-nudge") });

    expect((await turnEnd({ at: 80, branch: [told(), summarized] })).sent).toHaveLength(1);
    expect((await turnEnd({ at: 80, branch: [summarized, told()] })).sent).toEqual([]);
  });

  it("knows its own sentence and no other", async () => {
    ext = await loadExtension({ packageDir: packageDir("pi-context-nudge") });

    const nearly = `${NUDGE_MESSAGE} — and it is getting late.`;
    expect((await turnEnd({ at: 80, branch: [told(nearly)] })).sent).toHaveLength(1);
    expect((await turnEnd({ at: 80, branch: [{ ...told(), message: { role: "assistant", content: NUDGE_MESSAGE } }] })).sent).toHaveLength(
      1,
    );
    // Whitespace around a stored message is not a reason to say it twice.
    expect((await turnEnd({ at: 80, branch: [told(` ${NUDGE_MESSAGE}\n`)] })).sent).toEqual([]);
  });

  it("shrugs at entries that are not messages it could read", async () => {
    ext = await loadExtension({ packageDir: packageDir("pi-context-nudge") });

    const odd = [
      null,
      { type: "message" },
      { type: "message", message: { role: "user" } },
      { type: "message", message: { role: "user", content: [] } },
      { type: "message", message: { role: "user", content: [{ type: "image" }] } },
      { type: "custom", customType: "something-else" },
    ];

    expect((await turnEnd({ at: 80, branch: odd })).sent).toHaveLength(1);
  });
});

describe("when it keeps quiet", () => {
  it("says nothing while Pi cannot tell how full the context is", async () => {
    ext = await loadExtension({ packageDir: packageDir("pi-context-nudge") });

    // Right after a compaction, and before the first response, `percent` is null or the whole reading is
    // unavailable. There is no threshold to compare against, and guessing would be a worse message.
    expect((await turnEnd({ at: null })).sent).toEqual([]);
    expect((await turnEnd()).sent).toEqual([]);
  });

  it("does not send after a final stop response", async () => {
    ext = await loadExtension({ packageDir: packageDir("pi-context-nudge") });

    // A steer queued here would be appended after the final assistant message and start another turn.
    const result = await turnEnd({ at: 90, stopReason: "stop" });
    expect(result.sent).toEqual([]);
    expect(result.notices).toEqual([]);
  });

  it("skips a turn that ended aborted or errored", async () => {
    ext = await loadExtension({ packageDir: packageDir("pi-context-nudge") });

    // Pi leaves the run after those turns without draining the queue, so the sentence would sit there.
    expect((await turnEnd({ at: 90, stopReason: "aborted" })).sent).toEqual([]);
    expect((await turnEnd({ at: 90, stopReason: "error" })).sent).toEqual([]);

    // A truncated response is the opposite case: the context is the reason, and the run continues.
    expect((await turnEnd({ at: 90, stopReason: "length" })).sent).toHaveLength(1);
  });

  it("skips a run that is already being interrupted", async () => {
    ext = await loadExtension({ packageDir: packageDir("pi-context-nudge") });

    expect((await turnEnd({ at: 90, aborting: true })).sent).toEqual([]);
  });

  it("survives a context that has been replaced underneath it", async () => {
    ext = await loadExtension({ packageDir: packageDir("pi-context-nudge") });

    // Pi marks a stale context's getters to throw, including inside a handler mid-run.
    const current = ext;
    await expect(
      current.emit(
        { type: "turn_end", message: { role: "assistant", stopReason: "toolUse", content: [] }, toolResults: [] },
        current.makeContext({
          signal: new AbortController().signal,
          getContextUsage: () => {
            throw new Error("This context has been replaced.");
          },
          sessionManager: { getBranch: () => [] },
        }),
      ),
    ).resolves.toEqual([undefined]);
    expect(current.sent).toEqual([]);

    // A branch that cannot be read is the same story in the other half of the check: no message, because
    // nothing can be said about what this session has heard.
    await expect(
      current.emit(
        { type: "turn_end", message: { role: "assistant", stopReason: "toolUse", content: [] }, toolResults: [] },
        current.makeContext({
          signal: new AbortController().signal,
          getContextUsage: () => usage(90),
          sessionManager: {
            getBranch: () => {
              throw new Error("This context has been replaced.");
            },
          },
        }),
      ),
    ).resolves.toEqual([undefined]);
    expect(current.sent).toEqual([]);
  });
});

describe("the human's half", () => {
  it("reports the measured figure once, beside the threshold it crossed", async () => {
    ext = await loadExtension({ packageDir: packageDir("pi-context-nudge") });

    const notices = (await turnEnd({ at: 82.4 })).notices;
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("82%");
    expect(notices[0]).toContain("75%");
  });

  it("says nothing to the human when it says nothing to the model", async () => {
    ext = await loadExtension({ packageDir: packageDir("pi-context-nudge") });

    expect((await turnEnd({ at: 12 })).notices).toEqual([]);
    expect((await turnEnd({ at: 80, branch: [told()] })).notices).toEqual([]);
  });

  it("is not a thing a UI can break", async () => {
    ext = await loadExtension({ packageDir: packageDir("pi-context-nudge") });

    const current = ext;
    await expect(
      current.emit(
        { type: "turn_end", message: { role: "assistant", stopReason: "toolUse", content: [] }, toolResults: [] },
        current.makeContext({
          signal: new AbortController().signal,
          getContextUsage: () => usage(80),
          ui: {
            notify: () => {
              throw new Error("no UI here");
            },
          },
          sessionManager: { getBranch: () => [] },
        }),
      ),
    ).resolves.toEqual([undefined]);
    expect(current.sent).toHaveLength(1);
  });
});
