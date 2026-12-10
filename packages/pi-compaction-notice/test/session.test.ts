/**
 * The notice in a real Pi process, with a scripted model instead of a real one.
 *
 * What the unit tests cannot show is exactly the part this exists for: that a compaction Pi ran on
 * its own — the between-turns threshold check, with a real summarization call in front of it — is
 * answered by a message the model reads *inside the same run*, without the session ever being asked
 * anything again. So this starts a real `pi` and lets Pi compact it.
 *
 * The window and the reserve are the levers. The scripted model declares a 10 000-token context and
 * reports 8 500 tokens on every response, so every turn is past `window − reserve` with
 * `reserveTokens: 2000`; `keepRecentTokens: 300` is small enough that the first turn's padding is
 * worth summarizing. The notice and the short answer to it together are far under that 300, which
 * is what makes the cascade converge: a compaction whose visible tail holds only a notice and an
 * answer leaves nothing to summarize, and Pi compacts no further. That gives the run one or two
 * compactions — which one depends on how Pi's own token estimate sizes the scripted turns — so the
 * assertions below are the invariants that hold either way:
 *
 *   - the sentence reaches a model request as its latest user message, sent exactly once per
 *     request — while the transcript shows the session was never prompted a second time (Pi's
 *     projection replays the summary as a user message, so "no second prompt" is only verifiable
 *     where the messages are stored, not where they are shown), and
 *   - in the transcript, every compaction is followed by exactly one notice before any next one,
 *     which is "told once per compaction, and told for every compaction" stated where the model
 *     will read it.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withoutScrubbedEnv } from "../../../test/helpers/config-env.mjs";
import { makeTempDir, packageDir, repoRoot, type TempDir } from "../../../test/helpers/extension.ts";
import { waitFor } from "../../../test/helpers/wait.ts";
import { NOTICE_MESSAGE } from "../src/index.ts";

const PROMPT = "Do one unit of work, then stop.";

/** Long enough to be worth summarizing, and the only reason the first compaction has material. */
const FILLER = "Background note for the work, deliberately unremarkable. ".repeat(48);

const RULES = [
  // The notice itself: answer it plainly, so the run is one text turn from settling.
  { when: { lastUserIncludes: "[this is an automatic notification" }, respond: { text: "Noted. The unit of work is done." } },
  // A summarization call is a lone user message ending in "checkpoint" (initial or split-turn) or
  // "summary" (an update over a previous summary); either way, play the part.
  { when: { lastUserIncludes: "checkpoint" }, respond: { text: "SUMMARY: one unit of work was done." } },
  { when: { lastUserIncludes: "summary" }, respond: { text: "SUMMARY UPDATED: still just one unit of work." } },
  // The turn that fills the window.
  { respond: { text: FILLER, toolCall: { name: "bash", arguments: { command: "echo FIRST" } } } },
];

interface ModelCall {
  call: number;
  model: string;
  userMessages: number;
  users: string[];
  lastUser: string;
}

/** Pi's own binary, pinned by the root devDependencies, so the test runs the version it types against. */
function piBinary(): string {
  const bundled = resolve(repoRoot, "node_modules", ".bin", "pi");
  return existsSync(bundled) ? bundled : (process.env.PI_BIN ?? "pi");
}

let agentDir: TempDir;
let cwd: TempDir;
let child: ChildProcessWithoutNullStreams;
let stderr = "";

beforeAll(async () => {
  agentDir = makeTempDir("compaction-notice-agent-");
  cwd = makeTempDir("compaction-notice-cwd-");
  stderr = "";

  // A window this small needs its reserve and its keep-recent cut spelled out: with the default
  // 16 384-token reserve this session would compact before anything could be kept, and with the
  // default 20 000 keep-recent there would never be a second compaction to notice.
  const settings = { compaction: { enabled: true, reserveTokens: 2000, keepRecentTokens: 300 } };
  writeFileSync(join(agentDir.path, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`);

  child = spawn(
    piBinary(),
    [
      "--mode",
      "rpc",
      "--model",
      "fake/fake",
      "-ne",
      "-e",
      join(packageDir("pi-compaction-notice"), "src", "index.ts"),
      "-e",
      join(packageDir("pi-compaction-notice"), "test", "fixtures", "fake-model.ts"),
    ],
    {
      cwd: cwd.path,
      // This test owns the environment of the process it starts: the scrub list, not the shell's copy of
      // it, so nothing about this run leaks in from the enclosing pi.
      env: {
        ...withoutScrubbedEnv(process.env).env,
        PI_CODING_AGENT_DIR: agentDir.path,
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
        PI_TELEMETRY: "0",
        PI_FAKE_RULES: JSON.stringify(RULES),
        PI_FAKE_LOG: join(agentDir.path, "model-calls.jsonl"),
        PI_FAKE_CONTEXT_WINDOW: "10000",
        PI_FAKE_USAGE_TOKENS: "8500",
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );

  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.stdout.on("data", () => {
    /* the run is driven by one prompt; nothing is read back */
  });

  // Wait for the runtime to be up, then send the one prompt this session ever gets.
  await new Promise<void>((resolveStart, rejectStart) => {
    const timer = setTimeout(() => rejectStart(new Error(`pi did not start; stderr:\n${stderr}`)), 30_000);
    child.stdout.once("data", () => {
      clearTimeout(timer);
      resolveStart();
    });
    child.once("error", rejectStart);
    child.once("close", () => {
      clearTimeout(timer);
      rejectStart(new Error(`pi exited before it started; stderr:\n${stderr}`));
    });
    child.stdin.write(`${JSON.stringify({ id: "wake", type: "get_state" })}\n`);
  });

  child.stdin.write(`${JSON.stringify({ id: "prompt", type: "prompt", message: PROMPT })}\n`);
});

afterAll(async () => {
  if (child && !child.killed) {
    child.stdin.end();
    await new Promise<void>((resolveExit) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolveExit();
      }, 5_000);
      child.once("close", () => {
        clearTimeout(timer);
        resolveExit();
      });
    });
  }
  agentDir?.dispose();
  cwd?.dispose();
});

function modelCalls(): ModelCall[] {
  const path = join(agentDir.path, "model-calls.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as ModelCall);
}

/** The calls stop when the run settles; two readings a beat apart that agree are a settled run. */
async function settledCalls(): Promise<ModelCall[]> {
  let previous = -1;
  await waitFor(
    () => {
      const now = modelCalls().length;
      const done = now >= 3 && now === previous;
      previous = now;
      return done;
    },
    "the run to settle",
    90_000,
    700,
  );
  return modelCalls();
}

interface TranscriptEntry {
  type?: string;
  message?: { role?: string; content?: unknown };
}

/** The entries of the one session file this run wrote, in the order the session wrote them. */
function transcript(): TranscriptEntry[] {
  const sessions = join(agentDir.path, "sessions");
  if (!existsSync(sessions)) return [];

  const files = readdirSync(sessions).flatMap((entry) => {
    const dir = join(sessions, entry);
    return readdirSync(dir).map((file) => join(dir, file));
  });
  expect(files, "this run is one session").toHaveLength(1);

  return readFileSync(files[0] as string, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TranscriptEntry);
}

/** The text a stored message carries, however its content is shaped. */
function textOf(entry: TranscriptEntry): string {
  const content = entry.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";

  return (content as Array<{ type?: string; text?: string }>)
    .filter((block) => block?.type === "text")
    .map((block) => block.text ?? "")
    .join("");
}

describe("a context Pi compacts on its own", () => {
  it("tells the model, inside the run, once per compaction", async () => {
    const calls = await settledCalls();

    // No runaway: the cascade converges, so the whole run is a handful of calls — the work, the
    // summarization, the answer to the notice, and one repeat of the last two at most.
    expect(calls.length, `model calls:\n${calls.map((c) => c.lastUser.slice(0, 40)).join("\n")}`).toBeLessThanOrEqual(12);

    // A summarization call is a lone user message that is neither the prompt nor the notice.
    const isSummary = (call: ModelCall) => call.userMessages === 1 && call.lastUser !== PROMPT && call.lastUser !== NOTICE_MESSAGE;
    const conversational = calls.filter((call) => !isSummary(call));
    const summarizing = calls.filter(isSummary);

    // The run really was compacted, by Pi, on the model's own usage numbers.
    expect(summarizing.length, "Pi ran at least one summarization call").toBeGreaterThanOrEqual(1);
    expect(conversational[0]?.lastUser).toContain("Do one unit of work");

    // The model read the sentence without ever being prompted again: the notice is the latest user
    // message of its own request, sent exactly once. What else is in that request's context is Pi's
    // doing — after a compaction the projection replays the summary as a user message — which is
    // why the one-prompt claim is pinned on the transcript below rather than on the call contents.
    const noticeCalls = conversational.filter((call) => call.lastUser === NOTICE_MESSAGE);
    expect(noticeCalls.length).toBeGreaterThanOrEqual(1);
    expect(noticeCalls[0]?.users.filter((text) => text === NOTICE_MESSAGE)).toEqual([NOTICE_MESSAGE]);

    // And in the transcript, where the model's next session would read it: one notice after each
    // compaction, in order, and the one prompt the run ever had.
    const entries = transcript();
    const compactions = entries.map((entry, index) => [entry.type, index] as const).filter(([type]) => type === "compaction");
    const notices = entries.map((entry, index) => [textOf(entry), index] as const).filter(([text]) => text === NOTICE_MESSAGE);
    expect(compactions.length).toBeGreaterThanOrEqual(1);
    expect(notices.length).toBe(compactions.length);
    compactions.forEach(([, compactionIndex], k) => {
      expect(notices[k]?.[1], `notice ${k} follows its compaction`).toBeGreaterThan(compactionIndex);
    });

    const users = entries.filter((entry) => entry.type === "message" && entry.message?.role === "user").map(textOf);
    expect(users.filter((text) => text === PROMPT)).toEqual([PROMPT]);
    expect(users.every((text) => text === PROMPT || text === NOTICE_MESSAGE)).toBe(true);
  }, 120_000);
});
