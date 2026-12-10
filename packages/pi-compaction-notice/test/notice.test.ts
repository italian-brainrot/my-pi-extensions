/**
 * What the extension says after a compaction, and how often — driven through the three events it
 * watches, with the branch it reads supplied by the test.
 *
 * There is no tool here and no state on disk: a notice is a user message, so every situation is one
 * question asked twice. Did the sentence reach the session, queued for the model's next request? And
 * does the branch the session carries answer "told" when it should — a notice nearer the leaf than
 * the compaction — and "not yet" when a compaction is the newer of the two, when there is a summary
 * but no compaction, or when the branch is empty?
 *
 * The in-flight marker gets its own tests because it is the one piece of state here, and its window
 * is one run wide: a compaction during a run's preparation queues the notice before the same run's
 * `before_agent_start` scan can see it, and the marker is what keeps that from being two messages.
 * The window closes at `agent_settled`, after which the branch alone decides — including deciding
 * that an interrupted run never delivered its queue and the next one has to say it again.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type LoadedExtension, loadExtension, packageDir, type SentMessage } from "../../../test/helpers/extension.ts";
import { NOTICE_MESSAGE } from "../src/index.ts";

let ext: LoadedExtension | undefined;

beforeEach(() => {
  ext = undefined;
});

afterEach(() => {
  ext?.dispose();
});

/**
 * Load with a fresh module, because the in-flight marker is module state.
 *
 * Vitest caches imports per test file, so without the reset every test in this file would share one
 * marker — a test that queues a notice would silently silence the scan in every later one, which is
 * exactly the leak the `in-flight window` tests here exist to make visible.
 */
async function freshLoad(): Promise<LoadedExtension> {
  vi.resetModules();
  ext = await loadExtension({ packageDir: packageDir("pi-compaction-notice") });
  return ext;
}

/** The context a handler runs in: the branch it can read, the session it belongs to, the UI it talks to. */
function context(current: LoadedExtension, options: { branch?: unknown[]; sessionId?: string; notices?: string[] }) {
  return current.makeContext({
    sessionManager: {
      getSessionId: () => options.sessionId ?? "s-1",
      getSessionFile: () => "/tmp/s-1.jsonl",
      getBranch: () => options.branch ?? [],
    },
    ui: { notify: (message: string) => (options.notices ?? []).push(message) },
  });
}

/** Fire `session_compact` the way Pi does, and report what the extension did about it. */
async function compacted(
  options: { reason?: string; branch?: unknown[]; sessionId?: string } = {},
): Promise<{ sent: SentMessage[]; notices: string[] }> {
  const current = ext as LoadedExtension;
  const notices: string[] = [];
  const before = current.sent.length;

  await current.emit(
    {
      type: "session_compact",
      compactionEntry: { type: "compaction", summary: "a summary of everything before it", tokensBefore: 143_000 },
      fromExtension: false,
      reason: options.reason ?? "threshold",
      willRetry: false,
    },
    context(current, { ...options, notices }),
  );

  return { sent: current.sent.slice(before), notices };
}

/** Fire `before_agent_start`, the boundary where a late notice still lands before the first request. */
async function startRun(options: { branch?: unknown[]; sessionId?: string } = {}): Promise<{ sent: SentMessage[]; notices: string[] }> {
  const current = ext as LoadedExtension;
  const notices: string[] = [];
  const before = current.sent.length;

  await current.emit(
    {
      type: "before_agent_start",
      messageType: "user",
      prompt: "keep going",
      systemPrompt: "",
      systemPromptOptions: {},
    },
    context(current, { ...options, notices }),
  );

  return { sent: current.sent.slice(before), notices };
}

/** Fire `agent_settled`: the run is over and whatever it queued has either landed or gone. */
async function settled(sessionId = "s-1"): Promise<void> {
  await (ext as LoadedExtension).emit({ type: "agent_settled", aborted: false }, context(ext as LoadedExtension, { sessionId }));
}

const told = (text = NOTICE_MESSAGE) => ({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
const compactedEntry = (tokensBefore = 140_000) => ({ type: "compaction", summary: "a summary", tokensBefore });
const user = (text: string) => ({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
const assistant = (text: string) => ({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } });

describe("the notice", () => {
  it("is the one this extension exists to send", () => {
    expect(NOTICE_MESSAGE).toBe(
      "[this is an automatic notification from Pi] your context was compacted: turns before the summary are no longer visible to you. " +
        "Re-read from the files whatever your next steps depend on, and if you have substantial work left to do, use takeover tool soon.",
    );
  });

  it("reaches the live run queued for the model's next request", async () => {
    ext = await freshLoad();

    const { sent } = await compacted({ reason: "threshold" });
    expect(sent).toEqual([{ content: NOTICE_MESSAGE, options: { deliverAs: "steer" } }]);
  });

  it("comes after an overflow compaction just the same", async () => {
    ext = await freshLoad();

    // The retried turn is sent from the compacted context; the model may as well know it.
    expect((await compacted({ reason: "overflow" })).sent).toHaveLength(1);
  });

  it("is never sent into the manual compaction that cannot accept it", async () => {
    ext = await freshLoad();

    // Pi refuses prompts while a compaction is in progress, and `/compact` has already ended the
    // run; sending here would be an extension error and nothing else.
    const { sent, notices } = await compacted({ reason: "manual" });
    expect(sent).toEqual([]);
    expect(notices[0]).toMatch(/next prompt/);
  });
});

describe("the scan at a run's start", () => {
  it("tells the model about a compaction the branch has not announced", async () => {
    ext = await freshLoad();

    // The manual `/compact` path: the event could not send, and the next run's start still lands
    // the notice before that run's first request.
    const { sent, notices } = await startRun({ branch: [user("do the thing"), assistant("done"), compactedEntry()] });
    expect(sent).toEqual([{ content: NOTICE_MESSAGE, options: { deliverAs: "steer" } }]);
    expect(notices[0]).toMatch(/went in with this run/);
  });

  it("says nothing when the branch holds no compaction", async () => {
    ext = await freshLoad();

    expect((await startRun({ branch: [] })).sent).toEqual([]);
    expect((await startRun({ branch: [user("hi"), assistant("hello")] })).sent).toEqual([]);

    // A branch summary replaces context too, but this extension is about compactions, and the
    // sentence it carries speaks of a summary that is not there.
    expect((await startRun({ branch: [user("hi"), { type: "branch_summary", summary: "of a branch" }] })).sent).toEqual([]);
  });

  it("says nothing when the model was told after the compaction", async () => {
    ext = await freshLoad();

    const branch = [compactedEntry(), told(), user("and now"), assistant("continuing")];
    expect((await startRun({ branch })).sent).toEqual([]);
  });

  it("tells again when a newer compaction sits past the last telling", async () => {
    ext = await freshLoad();

    const branch = [compactedEntry(), told(), user("more work"), assistant("more done"), compactedEntry()];
    expect((await startRun({ branch })).sent).toHaveLength(1);
  });

  it("knows its own sentence and no other", async () => {
    ext = await freshLoad();

    // Each of these sends, so each is followed by a settle: a queued-but-unsent notice from one
    // assertion would otherwise silence the scan in the next, by design.
    const nearly = `${NOTICE_MESSAGE} — and one more thing.`;
    expect((await startRun({ branch: [compactedEntry(), told(nearly)] })).sent).toHaveLength(1);
    await settled();
    expect((await startRun({ branch: [compactedEntry(), user(NOTICE_MESSAGE.toUpperCase())] })).sent).toHaveLength(1);
    await settled();
    expect(
      (await startRun({ branch: [compactedEntry(), { ...told(), message: { role: "assistant", content: NOTICE_MESSAGE } }] })).sent,
    ).toHaveLength(1);

    // Whitespace around a stored message is not a reason to say it twice.
    expect((await startRun({ branch: [compactedEntry(), told(`\n ${NOTICE_MESSAGE} \n`)] })).sent).toEqual([]);
  });

  it("shrugs at entries that are not messages it could read", async () => {
    ext = await freshLoad();

    const odd = [
      null,
      { type: "message" },
      { type: "message", message: { role: "user" } },
      { type: "message", message: { role: "user", content: [] } },
      { type: "message", message: { role: "user", content: [{ type: "image" }] } },
      { type: "custom", customType: "something-else" },
      compactedEntry(),
    ];

    expect((await startRun({ branch: odd })).sent).toHaveLength(1);
  });

  it("survives a branch it cannot read", async () => {
    ext = await freshLoad();

    // A context belongs to a session that can be replaced underneath it; its getters then throw.
    const current = ext;
    await expect(
      current.emit(
        { type: "before_agent_start", messageType: "user", prompt: "x", systemPrompt: "", systemPromptOptions: {} },
        current.makeContext({
          sessionManager: {
            getSessionId: () => "s-1",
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

describe("the in-flight window", () => {
  it("keeps one queued notice from becoming two when the run's own start asks again", async () => {
    ext = await freshLoad();

    // The race this exists for: `_prepareRun` compacts before `before_agent_start` fires, so the
    // notice is queued while the branch cannot show it yet.
    expect((await compacted({ reason: "threshold" })).sent).toHaveLength(1);
    expect((await startRun({ branch: [compactedEntry()] })).sent).toEqual([]);
    expect(ext.sent).toHaveLength(1);
  });

  it("closes when the run settles, and tells again when the queue was thrown away", async () => {
    ext = await freshLoad();

    // An interrupted run drains nothing, so nothing reached the branch. The next run reads that
    // same branch and says the sentence after all.
    await compacted({ reason: "threshold" });
    await settled();
    expect((await startRun({ branch: [compactedEntry()] })).sent).toHaveLength(1);
    expect(ext.sent).toHaveLength(2);
  });

  it("trusts the branch once the notice has landed on it", async () => {
    ext = await freshLoad();

    await compacted({ reason: "threshold" });
    await settled();
    expect((await startRun({ branch: [compactedEntry(), told()] })).sent).toEqual([]);
    expect(ext.sent).toHaveLength(1);
  });

  it("is keyed to one session, not to the process", async () => {
    ext = await freshLoad();

    // Module state outlives a session replacement; a notice in flight in one session says nothing
    // about another one's unannounced compaction.
    await compacted({ reason: "threshold", sessionId: "s-1" });
    expect((await startRun({ branch: [compactedEntry()], sessionId: "s-2" })).sent).toHaveLength(1);
  });

  it("does not hold back the notice for a newer compaction in the same run", async () => {
    ext = await freshLoad();

    // Between-turns compaction, then overflow recovery, all inside one run: each compaction gets
    // its own sentence, because each one moved what the model can see.
    expect((await compacted({ reason: "threshold" })).sent).toHaveLength(1);
    expect((await compacted({ reason: "overflow" })).sent).toHaveLength(1);
  });

  it("lets a manual compaction's deferred notice through the scan", async () => {
    ext = await freshLoad();

    // The manual event sends nothing and marks nothing; the next run's scan is the delivery.
    await compacted({ reason: "manual" });
    expect((await startRun({ branch: [compactedEntry()] })).sent).toHaveLength(1);
  });
});

describe("the human's half", () => {
  it("names the reason the model was not given", async () => {
    ext = await freshLoad();

    const { notices } = await compacted({ reason: "overflow" });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("overflow");
    expect(notices[0]).toMatch(/was told/);
  });

  it("says nothing to the human when it says nothing to the model", async () => {
    ext = await freshLoad();

    expect((await startRun({ branch: [] })).notices).toEqual([]);
    expect((await startRun({ branch: [compactedEntry(), told()] })).notices).toEqual([]);
    await settled();
    expect((ext as LoadedExtension).sent).toHaveLength(0);
  });

  it("is not a thing a UI can break", async () => {
    ext = await freshLoad();

    const current = ext;
    await expect(
      current.emit(
        {
          type: "session_compact",
          compactionEntry: { type: "compaction", summary: "s", tokensBefore: 1 },
          fromExtension: false,
          reason: "threshold",
          willRetry: false,
        },
        current.makeContext({
          sessionManager: { getSessionId: () => "s-1", getBranch: () => [] },
          ui: {
            notify: () => {
              throw new Error("no UI here");
            },
          },
        }),
      ),
    ).resolves.toEqual([undefined]);
    expect(current.sent).toHaveLength(1);
  });
});
