/**
 * The nudge in a real Pi process, with a scripted model instead of a real one.
 *
 * Everything the unit tests assert is Pi's behaviour as much as this extension's: that a message queued
 * by a `turn_end` handler is drained before the next model request rather than starting a second run, that
 * the run therefore continues for exactly one more response, and that the percentage the extension reads
 * is the one Pi itself computes from what the model reported. None of that can be shown without a real
 * runtime, so this starts one.
 *
 * The window is the lever. The scripted model declares a 10 000-token context and reports 8 000 tokens of
 * usage on every response, so the session is at 80% from its first answer onward — no padding the test
 * would have to size. Auto-compaction is switched off for the run, because a window that small is below
 * Pi's own reserve and compaction would otherwise clean up the context before the extension ever sees the
 * threshold.
 *
 * The scripted model's rules turn the nudge into a second unit of work: on seeing it, it calls a tool
 * again. That is what makes the repeat behaviour observable — the context is still over the line for two
 * more turns, and the sentence must be sent exactly once.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withoutScrubbedEnv } from "../../../test/helpers/config-env.mjs";
import { makeTempDir, packageDir, repoRoot, type TempDir } from "../../../test/helpers/extension.ts";
import { waitFor } from "../../../test/helpers/wait.ts";

const NUDGE =
  "[this is an automatic notification from Pi] 75% context reached, if you have substantial work left to do, use takeover tool soon.";

const RULES = [
  // Work after the nudge is done: the run ends, and the turns since the nudge must not have repeated it.
  { when: { transcriptIncludes: "SECOND" }, respond: { text: "Work is done." } },
  // The nudge itself: an answer that keeps the run going for one more turn.
  {
    when: { lastUserIncludes: "[this is an automatic notification" },
    respond: { toolCall: { name: "bash", arguments: { command: "echo SECOND" } } },
  },
  // The turn that fills the window.
  { respond: { toolCall: { name: "bash", arguments: { command: "echo FIRST" } } } },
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
  agentDir = makeTempDir("context-nudge-agent-");
  cwd = makeTempDir("context-nudge-cwd-");
  stderr = "";

  // A 10 000-token window with the default 16 384-token reserve is always past the compaction threshold,
  // so the run has to say plainly that it does not want compaction.
  writeFileSync(join(agentDir.path, "settings.json"), `${JSON.stringify({ compaction: { enabled: false } }, null, 2)}\n`);

  child = spawn(
    piBinary(),
    [
      "--mode",
      "rpc",
      "--model",
      "fake/fake",
      "-ne",
      "-e",
      join(packageDir("pi-context-nudge"), "src", "index.ts"),
      "-e",
      join(packageDir("pi-context-nudge"), "test", "fixtures", "fake-model.ts"),
    ],
    {
      cwd: cwd.path,
      // This test owns the environment of the process it starts: the scrub list, not the shell's copy of
      // it, so neither a configured threshold nor the enclosing pi's session state reaches this run.
      env: {
        ...withoutScrubbedEnv(process.env).env,
        PI_CODING_AGENT_DIR: agentDir.path,
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
        PI_TELEMETRY: "0",
        PI_FAKE_RULES: JSON.stringify(RULES),
        PI_FAKE_LOG: join(agentDir.path, "model-calls.jsonl"),
        PI_FAKE_CONTEXT_WINDOW: "10000",
        PI_FAKE_USAGE_TOKENS: "8000",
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

  child.stdin.write(`${JSON.stringify({ id: "prompt", type: "prompt", message: "Do a unit of work." })}\n`);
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

/** A backwards scan, because the target library here has no `findLastIndex`. */
function lastWhere(entries: TranscriptEntry[], test: (entry: TranscriptEntry) => boolean): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (test(entries[i] as TranscriptEntry)) return i;
  }
  return -1;
}

function messagesOf(entries: TranscriptEntry[], role: string): string[] {
  return entries.filter((entry) => entry.type === "message" && entry.message?.role === role).map(textOf);
}

describe("a context that crosses the threshold mid-run", () => {
  it("puts the sentence in front of the model without waiting for a new prompt", async () => {
    // Three responses: the one that crosses the line, the one the nudge itself brought about, and the one
    // that ends the run. A fourth would mean the run was restarted rather than continued.
    await waitFor(() => modelCalls().length >= 3, "three model calls in one run", 60_000);
    const calls = modelCalls();

    expect(calls).toHaveLength(3);
    expect(calls[0]?.lastUser).toContain("Do a unit of work");
    expect(calls.map((entry) => entry.model)).toEqual(["fake/fake", "fake/fake", "fake/fake"]);

    // The second request is the one the nudge was written for: it is the latest user message, and the
    // session was never asked anything else.
    expect(calls[1]?.lastUser).toBe(NUDGE);
    expect(calls[1]?.users).toEqual(["Do a unit of work.", NUDGE]);

    // And the third turn is the run finishing itself, not a new run: the nudge was delivered inside it.
    expect(calls[2]?.users).toEqual(["Do a unit of work.", NUDGE]);

    // In the transcript: over the threshold on every one of those turns, and told about it exactly once.
    const entries = transcript();
    expect(messagesOf(entries, "user")).toEqual(["Do a unit of work.", NUDGE]);

    // And where it landed: after the first turn's tool result, before the run's last response. A message
    // appended after the run had finished would sit past every assistant message instead.
    const told = entries.findIndex((entry) => textOf(entry) === NUDGE);
    const firstResult = entries.findIndex((entry) => entry.type === "message" && entry.message?.role === "toolResult");
    const lastResponse = lastWhere(entries, (entry) => entry.type === "message" && entry.message?.role === "assistant");
    expect(firstResult).toBeGreaterThan(-1);
    expect(told).toBeGreaterThan(firstResult);
    expect(told).toBeLessThan(lastResponse);
  }, 90_000);
});
