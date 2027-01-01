import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withEnv } from "../../../test/helpers/env.ts";
import { type LoadedExtension, loadExtension, makeTempDir, packageDir, withPiArgv } from "../../../test/helpers/extension.ts";
import { isAlive, waitFor } from "../../../test/helpers/wait.ts";

const fakePi = new URL("./fixtures/fake-pi.mjs", import.meta.url).pathname;
const SUBAGENT_PROMPT_PREFIX = "You are a subagent spawned by another agent. Your final response will be returned to the parent agent.\n\n";

let ext: LoadedExtension;

beforeAll(async () => {
  ext = await loadExtension({ packageDir: packageDir("pi-subagent") });
});

afterAll(() => {
  ext?.dispose();
});

interface StubRun {
  result: any;
  invocation: { argv: string[]; depth: string | null; cwd: string; prompt: string } | null;
  signal: { signal: string } | null;
  worker: { pid: number } | null;
}

/** Run the subagent tool against the fake `pi`, returning the tool result plus what the child recorded. */
async function runStub(
  prompt: string,
  stubEnv: Record<string, string | undefined>,
  options: { signal?: AbortSignal; context?: Record<string, unknown>; extension?: LoadedExtension; onUpdate?: (partial: any) => void } = {},
): Promise<StubRun> {
  const records = makeTempDir("fake-pi-records-");
  try {
    const target = options.extension ?? ext;
    const result = await withEnv({ FAKE_PI_DIR: records.path, ...stubEnv }, () =>
      withPiArgv(fakePi, () => target.callTool("subagent", { prompt }, options)),
    );

    const read = (name: string) => {
      const path = join(records.path, name);
      return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as any) : null;
    };
    return { result, invocation: read("invocation.json"), signal: read("signal.json"), worker: read("worker.json") };
  } finally {
    records.dispose();
  }
}

function text(result: any): string {
  return result.content.map((part: any) => part.text).join("");
}

describe("running a subagent", () => {
  it("returns the subagent's final answer", async () => {
    const { result } = await runStub("Summarise this repo", { FAKE_PI_ANSWER: "It is a monorepo." });

    expect(text(result)).toBe("It is a monorepo.");
    expect(result.isError).toBeUndefined();
    expect(result.details.stopReason).toBe("stop");
    expect(result.details.exitCode).toBe(0);
    expect(result.details.model).toBe("fake/model");
  });

  it("streams partial results as the nested messages arrive", async () => {
    const updates: any[] = [];
    const turns = JSON.stringify([
      { text: "checking", toolCall: "read", usage: { input: 10, output: 2, totalTokens: 12 } },
      { text: "done", usage: { input: 20, output: 3, totalTokens: 23 } },
    ]);

    const { result } = await runStub(
      "work",
      { FAKE_PI_TURNS: turns, FAKE_PI_EVENT_DELAY_MS: "25" },
      { onUpdate: (partial) => updates.push(partial) },
    );

    expect(updates.length).toBeGreaterThanOrEqual(5);
    expect(updates[0].details).toMatchObject({ status: "running", exitCode: null, messages: [] });

    const toolCallUpdate = updates.find((update) =>
      update.details.messages.some(
        (message: any) =>
          message.role === "assistant" && message.content.some((part: any) => part.type === "toolCall" && part.name === "read"),
      ),
    );
    expect(toolCallUpdate).toBeDefined();
    expect(toolCallUpdate.details.status).toBe("running");
    expect(toolCallUpdate.details.exitCode).toBeNull();

    // Each callback gets a snapshot, rather than a live array that later events mutate.
    expect(updates[0].details.messages).toHaveLength(0);
    expect(toolCallUpdate.details.messages).toHaveLength(2);
    expect(result.details.messages).toHaveLength(4);
    expect(result.details.status).toBeUndefined();
    expect(result.details.exitCode).toBe(0);
  });

  it("hands the prefixed prompt to the nested pi with the session's model and thinking level", async () => {
    const { result, invocation } = await runStub(
      "  do the thing \n",
      {},
      {
        context: { model: { provider: "prov", id: "model-x" }, thinkingLevel: "high", cwd: ext.cwd },
      },
    );

    expect(invocation?.argv).toEqual(["--mode", "json", "-p", "--model", "prov/model-x", "--thinking", "high"]);
    expect(invocation?.prompt).toBe(`${SUBAGENT_PROMPT_PREFIX}  do the thing \n`);
    expect(result.details.prompt).toBe("  do the thing \n");
    expect(invocation?.cwd).toBe(ext.cwd);
    // The child is told it is one level deeper, which is what stops nested delegation.
    expect(invocation?.depth).toBe("1");
  });

  it("inherits explicit extension and tool flags without forwarding prompt arguments", async () => {
    const savedArgv = process.argv;
    process.argv = [
      savedArgv[0] ?? process.execPath,
      fakePi,
      "-p",
      "parent prompt",
      "-ne",
      "-e",
      "./fake.ts",
      "--tools",
      "read,bash",
      "--",
      "--no-tools",
    ];

    try {
      const { invocation } = await runStub("work", {});

      expect(invocation?.argv).toEqual(["-ne", "-e", resolve(process.cwd(), "fake.ts"), "--tools", "read,bash", "--mode", "json", "-p"]);
    } finally {
      process.argv = savedArgv;
    }
  });

  it("reports the subagent's tokens and cost as the tool result usage", async () => {
    const turns = JSON.stringify([
      {
        text: "looking into it",
        toolCall: "bash",
        usage: {
          input: 100,
          output: 20,
          cacheRead: 50,
          cacheWrite: 10,
          totalTokens: 180,
          cost: { input: 0.001, output: 0.002, cacheRead: 0.0005, cacheWrite: 0.0001, total: 0.0036 },
        },
      },
      {
        text: "done",
        usage: { input: 30, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 210, cost: 0.01, reasoning: 7, cacheWrite1h: 4 },
      },
    ]);

    const { result } = await runStub("work", { FAKE_PI_TURNS: turns });

    expect(result.usage).toMatchObject({ input: 130, output: 25, cacheRead: 50, cacheWrite: 10, totalTokens: 390 });
    expect(result.usage.cost.total).toBeCloseTo(0.0136, 10);
    expect(result.usage.cost.input).toBeCloseTo(0.001, 10);
    expect(result.usage.cost.totalFromProvider).toBeUndefined();
    expect(result.usage.reasoning).toBe(7);
    expect(result.usage.cacheWrite1h).toBe(4);

    expect(result.details.usage.turns).toBe(2);
    // Context size is the largest single response, not the sum of all of them.
    expect(result.details.usage.contextTokens).toBe(210);
  });

  it("records model-attributed usage without double counting the tool result", async () => {
    const accounting = await loadExtension({ packageDir: packageDir("pi-subagent"), appendUsage: true });

    try {
      const cost = (total: number) => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total });
      const turns = JSON.stringify([
        {
          text: "first",
          provider: "fake",
          model: "model",
          usage: { input: 100, output: 20, cacheRead: 50, cacheWrite: 10, totalTokens: 180, cost: cost(0.0036) },
        },
        {
          text: "second",
          provider: "fake",
          model: "model",
          usage: { input: 30, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 210, cost: cost(0.01) },
        },
        {
          text: "third",
          provider: "other",
          model: "other-model",
          usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: cost(0.001) },
        },
      ]);
      const { result } = await runStub("work", { FAKE_PI_TURNS: turns }, { extension: accounting });

      expect(result.usage).toBeUndefined();
      expect(accounting.usageRecords).toHaveLength(2);
      const fake = accounting.usageRecords.find((record) => record.provider === "fake" && record.model === "model");
      const other = accounting.usageRecords.find((record) => record.provider === "other" && record.model === "other-model");
      expect(fake?.kind).toBe("subagent");
      expect(fake?.usage).toMatchObject({ input: 130, output: 25, cacheRead: 50, cacheWrite: 10, totalTokens: 390 });
      expect(fake?.usage.cost.total).toBeCloseTo(0.0136, 10);
      expect(other?.usage).toMatchObject({ input: 7, output: 3, totalTokens: 10 });
      expect(result.details.usage.totalTokens).toBe(400);
    } finally {
      accounting.dispose();
    }
  });

  it("does not charge a replacement session for an old subagent", async () => {
    const accounting = await loadExtension({ packageDir: packageDir("pi-subagent"), appendUsage: true });
    let currentSession = "before";
    let timer: NodeJS.Timeout | undefined;

    try {
      const pending = runStub(
        "work",
        { FAKE_PI_SLEEP_MS: "200", FAKE_PI_ANSWER: "done" },
        { extension: accounting, context: { sessionManager: { getSessionId: () => currentSession } } },
      );
      timer = setTimeout(() => {
        currentSession = "after";
      }, 50);
      const { result } = await pending;

      expect(accounting.usageRecords).toHaveLength(0);
      expect(result.usage).toBeDefined();
    } finally {
      if (timer) clearTimeout(timer);
      accounting.dispose();
    }
  });

  it("preserves optional usage splits and derives a missing total from its components", async () => {
    const turns = JSON.stringify([
      {
        text: "done",
        usage: {
          input: 10,
          output: 20,
          cacheRead: 3,
          cacheWrite: 2,
          totalTokens: 0,
          imageOutput: 4,
          cost: { input: 0.1, output: 0.2, cacheRead: 0.03, cacheWrite: 0.02, total: 0.35, totalFromProvider: true },
        },
      },
    ]);

    const { result } = await runStub("work", { FAKE_PI_TURNS: turns });

    expect(result.usage.totalTokens).toBe(35);
    expect(result.usage.imageOutput).toBe(4);
    expect(result.usage.cost.totalFromProvider).toBe(true);
  });

  it("does not claim provider cost when a response omits cost metadata", async () => {
    const turns = JSON.stringify([
      {
        text: "first",
        usage: {
          input: 1,
          output: 1,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.1, totalFromProvider: true },
        },
      },
      { text: "second", usage: { input: 1, output: 1, totalTokens: 2 } },
    ]);

    const { result } = await runStub("work", { FAKE_PI_TURNS: turns });

    expect(result.usage.cost.totalFromProvider).toBeUndefined();
  });

  it("picks the last assistant message that has text", async () => {
    const turns = JSON.stringify([
      { text: "first draft", toolCall: "read" },
      { text: "   ", stopReason: "stop" },
    ]);

    const { result } = await runStub("work", { FAKE_PI_TURNS: turns });
    expect(text(result)).toBe("first draft");
    expect(result.details.messages.length).toBe(4);
  });

  it("warns when the subagent stopped at its length limit", async () => {
    const turns = JSON.stringify([{ text: "a long answer", stopReason: "length" }]);
    const { result } = await runStub("work", { FAKE_PI_TURNS: turns });

    expect(text(result)).toContain("a long answer");
    expect(text(result)).toContain("stopped at its output length limit");
    expect(result.isError).toBeUndefined();
  });

  it("ignores non-JSON and unrelated lines on stdout", async () => {
    const { result } = await runStub("work", { FAKE_PI_JUNK: "1", FAKE_PI_ANSWER: "still parsed" });

    expect(text(result)).toBe("still parsed");
    expect(result.isError).toBeUndefined();
  });

  it("ignores valid JSON values that are not event objects", async () => {
    const { result } = await runStub("work", { FAKE_PI_NULL: "1", FAKE_PI_ANSWER: "still parsed" });

    expect(text(result)).toBe("still parsed");
    expect(result.isError).toBeUndefined();
  });

  it("reassembles events that arrive in pieces", async () => {
    const { result } = await runStub("work", { FAKE_PI_SPLIT: "1", FAKE_PI_ANSWER: "reassembled" });

    expect(text(result)).toBe("reassembled");
  });

  it("marks a non-zero exit as an error and keeps the details", async () => {
    const { result } = await runStub("work", { FAKE_PI_EXIT: "2", FAKE_PI_ANSWER: "partial work" });

    expect(result.isError).toBe(true);
    expect(result.details.exitCode).toBe(2);
    expect(text(result)).toContain("Subagent failed (exit code 2)");
    expect(text(result)).toContain("partial work");
    expect(result.details.prompt).toBe("work");
  });

  it("labels a non-zero exit after a tool-use turn as a process failure", async () => {
    const turns = JSON.stringify([{ text: "partial", toolCall: "bash", stopReason: "toolUse" }]);
    const { result } = await runStub("work", { FAKE_PI_TURNS: turns, FAKE_PI_EXIT: "2" });

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Subagent failed (exit code 2)");
    expect(text(result)).not.toContain("Subagent toolUse:");
  });

  it("honours an aborted agent settlement when the nested process exits zero", async () => {
    const { result } = await runStub("work", { FAKE_PI_TURNS: "[]", FAKE_PI_SETTLED_ABORTED: "1" });

    expect(result.isError).toBe(true);
    expect(result.details.stopReason).toBe("aborted");
  });

  it("treats a signal-killed nested process as a failure", async () => {
    const { result } = await runStub("work", { FAKE_PI_SELF_KILL: "1" });

    expect(result.isError).toBe(true);
    expect(result.details.exitCode).not.toBe(0);
  });

  it("does not let an earlier retry error hide the final process error", async () => {
    const turns = JSON.stringify([
      { text: "", stopReason: "error", errorMessage: "first attempt failed" },
      { text: "partial", toolCall: "bash", stopReason: "toolUse" },
    ]);
    const { result } = await runStub("work", { FAKE_PI_TURNS: turns, FAKE_PI_EXIT: "2", FAKE_PI_STDERR: "final process error" });

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("final process error");
    expect(text(result)).not.toContain("first attempt failed");
  });

  it("surfaces the subagent's own error message", async () => {
    const turns = JSON.stringify([{ text: "", stopReason: "error", errorMessage: "upstream model exploded" }]);
    const { result } = await runStub("work", { FAKE_PI_TURNS: turns });

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("upstream model exploded");
    expect(result.details.stopReason).toBe("error");
  });

  it("keeps only the tail of a flood of stderr", async () => {
    const noise = `${"x".repeat(20_000)}TAILMARKER`;
    const { result } = await runStub("work", { FAKE_PI_EXIT: "1", FAKE_PI_STDERR: noise });

    expect(result.details.stderr.length).toBeLessThanOrEqual(64_000);
    expect(result.details.stderr.endsWith("TAILMARKER")).toBe(true);
    expect(text(result)).toContain("TAILMARKER");
  });

  it("returns model-facing output without a character cap", async () => {
    const answer = "x".repeat(70_000);
    const { result } = await runStub("work", { FAKE_PI_ANSWER: answer });

    expect(text(result)).toBe(answer);
    expect(result.details.messages.at(-1).content[0].text).toBe(answer);
  });

  it("keeps the length-limit warning without truncating a long answer", async () => {
    const answer = "x".repeat(70_000);
    const turns = JSON.stringify([{ text: answer, stopReason: "length" }]);
    const { result } = await runStub("work", { FAKE_PI_TURNS: turns });

    expect(text(result)).toBe(`${answer}\n\n[subagent stopped at its output length limit; the answer may be cut off]`);
    expect(text(result)).toContain("stopped at its output length limit");
  });

  it("kills the nested pi when the tool call is aborted", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);

    const { result, signal } = await runStub("work", { FAKE_PI_SLEEP_MS: "8000" }, { signal: controller.signal });

    expect(result.isError).toBe(true);
    expect(result.details.stopReason).toBe("aborted");
    expect(signal?.signal).toBe("SIGTERM");
  });

  it("escalates to SIGKILL when the nested pi ignores SIGTERM", async () => {
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 100);
    const started = Date.now();
    let workerPid: number | undefined;

    try {
      const { result, signal, worker } = await runStub(
        "work",
        { FAKE_PI_SLEEP_MS: "7000", FAKE_PI_IGNORE_SIGTERM: "1", FAKE_PI_WORKER: "1" },
        { signal: controller.signal },
      );

      workerPid = worker?.pid;
      expect(signal?.signal).toBe("SIGTERM");
      expect(result.details.signal).toBe("SIGKILL");
      expect(result.isError).toBe(true);
      expect(Date.now() - started).toBeLessThan(6500);
      expect(worker?.pid).toBeTypeOf("number");
      await waitFor(() => !isAlive(worker?.pid), "the nested process group to be stopped");
    } finally {
      clearTimeout(abortTimer);
      if (workerPid && isAlive(workerPid)) {
        try {
          process.kill(workerPid, "SIGKILL");
        } catch {
          // The group cleanup already reaped it.
        }
      }
    }
  }, 10_000);

  it("stops descendants after the nested leader exits on SIGTERM", async () => {
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 100);
    let workerPid: number | undefined;

    try {
      const { result, worker } = await runStub("work", { FAKE_PI_SLEEP_MS: "7000", FAKE_PI_WORKER: "1" }, { signal: controller.signal });
      workerPid = worker?.pid;

      expect(result.isError).toBe(true);
      expect(result.details.stopReason).toBe("aborted");
      await waitFor(() => !isAlive(workerPid), "the descendant to be stopped after leader exit", 7000);
    } finally {
      clearTimeout(abortTimer);
      if (workerPid && isAlive(workerPid)) {
        try {
          process.kill(workerPid, "SIGKILL");
        } catch {
          // The group cleanup already reaped it.
        }
      }
    }
  }, 10_000);

  it("reports a nested pi that cannot be started", async () => {
    const missing = await withEnv({ PATH: "/nonexistent-pi-path" }, () =>
      withPiArgv("/nonexistent/pi-entry", () => ext.callTool("subagent", { prompt: "work" })),
    );

    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain("Failed to start subagent");
    expect(missing.details.usage.input).toBe(0);
  });

  it("refuses an empty prompt without spawning a process", async () => {
    for (const prompt of ["", "   ", "\n\n"]) {
      const { result, invocation } = await runStub(prompt, {});
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("needs a non-empty prompt");
      expect(invocation).toBeNull();
    }
  });
});
