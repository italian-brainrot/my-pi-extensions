import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { withoutScrubbedEnv } from "../../../test/helpers/config-env.mjs";
import { makeTempDir, repoRoot } from "../../../test/helpers/extension.ts";
import { waitFor } from "../../../test/helpers/wait.ts";

const INITIAL_RULES = [
  { when: { transcriptIncludes: '"verb":"Updated"' }, respond: { text: "Planned." } },
  {
    respond: {
      toolCall: { name: "todo", arguments: { action: "write", todos: [{ id: "1", content: "Persist me" }] } },
    },
  },
];

const RESUME_RULES = [
  { when: { transcriptIncludes: '"verb":"Retrieved"' }, respond: { text: "Resumed." } },
  { when: { lastUserIncludes: "Resume" }, respond: { toolCall: { name: "todo", arguments: { action: "read" } } } },
  { respond: { text: "Unexpected turn." } },
];

function piBinary(): string {
  const bundled = resolve(repoRoot, "node_modules", ".bin", "pi");
  return existsSync(bundled) ? bundled : (process.env.PI_BIN ?? "pi");
}

function sessionFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sessionFiles(path);
    return entry.isFile() && entry.name.endsWith(".jsonl") ? [path] : [];
  });
}

function entries(file: string): any[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** Run one bounded RPC session with the scripted provider, then close it cleanly. */
async function runPi(options: {
  agentDir: string;
  cwd: string;
  rules: unknown[];
  log: string;
  prompt: string;
  resume?: string;
}): Promise<string> {
  const args = ["--mode", "rpc", "--model", "fake/fake"];
  if (options.resume) args.push("--session", options.resume);
  args.push(
    "-ne",
    "-e",
    join(repoRoot, "packages/pi-todo/src/index.ts"),
    "-e",
    join(repoRoot, "packages/pi-todo/test/fixtures/fake-model.ts"),
  );

  const child: ChildProcessWithoutNullStreams = spawn(piBinary(), args, {
    cwd: options.cwd,
    env: {
      ...withoutScrubbedEnv(process.env).env,
      PI_CODING_AGENT_DIR: options.agentDir,
      PI_OFFLINE: "1",
      PI_SKIP_VERSION_CHECK: "1",
      PI_TELEMETRY: "0",
      PI_FAKE_RULES: JSON.stringify(options.rules),
      PI_FAKE_LOG: options.log,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  let buffer = "";
  let finalSeen = false;
  child.stdout.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    stdout += text;
    buffer += text;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (record.type === "message_end" && record.message?.role === "assistant" && record.message?.stopReason === "stop") {
          finalSeen = true;
        }
      } catch {
        // A partial/diagnostic line is not a protocol event; the final-response wait will time out.
      }
    }
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  const closed = new Promise<void>((resolveClosed) => child.once("close", () => resolveClosed()));
  try {
    await new Promise<void>((resolveStarted, rejectStarted) => {
      const timer = setTimeout(() => {
        cleanup();
        rejectStarted(new Error(`Pi did not start; stderr:\n${stderr}`));
      }, 15_000);
      const cleanup = () => {
        clearTimeout(timer);
        child.stdout.off("data", started);
        child.off("error", failed);
        child.off("close", exited);
      };
      const started = () => {
        cleanup();
        resolveStarted();
      };
      const failed = (error: Error) => {
        cleanup();
        rejectStarted(error);
      };
      const exited = () => {
        cleanup();
        rejectStarted(new Error(`Pi exited before startup; stderr:\n${stderr}`));
      };
      child.stdout.once("data", started);
      child.once("error", failed);
      child.once("close", exited);
      // RPC is quiet until it receives a command; get_state is the readiness probe used by the other sessions.
      child.stdin.write(`${JSON.stringify({ id: "ready", type: "get_state" })}\n`);
    });

    child.stdin.write(`${JSON.stringify({ id: "prompt", type: "prompt", message: options.prompt })}\n`);
    await waitFor(() => finalSeen, `final assistant response; stderr:\n${stderr}\nstdout:\n${stdout}`, 20_000);
    child.stdin.end();
    await Promise.race([
      closed,
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error(`Pi did not exit; stderr:\n${stderr}`)), 5_000);
        timer.unref();
      }),
    ]);
    return stdout;
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nstderr:\n${stderr}\nstdout:\n${stdout}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

describe("todo in a real Pi session", () => {
  it("recovers the saved list when the session is resumed in a new process", async () => {
    const agentDir = makeTempDir("pi-todo-session-agent-");
    const cwd = makeTempDir("pi-todo-session-cwd-");

    try {
      await runPi({
        agentDir: agentDir.path,
        cwd: cwd.path,
        rules: INITIAL_RULES,
        log: join(agentDir.path, "initial-calls.jsonl"),
        prompt: "Track this task.",
      });

      const files = sessionFiles(join(agentDir.path, "sessions"));
      expect(files).toHaveLength(1);
      const initialEntries = entries(files[0]!);
      expect(initialEntries.filter((entry) => entry.customType === "pi-todo")).toHaveLength(1);

      const resumedStdout = await runPi({
        agentDir: agentDir.path,
        cwd: cwd.path,
        rules: RESUME_RULES,
        log: join(agentDir.path, "resume-calls.jsonl"),
        prompt: "Resume the task.",
        resume: files[0]!,
      });
      expect(resumedStdout).toContain("Resumed.");

      const resumedEntries = entries(files[0]!);
      const read = resumedEntries.find(
        (entry) =>
          entry.type === "message" &&
          entry.message?.role === "toolResult" &&
          entry.message?.toolName === "todo" &&
          entry.message?.content?.some((part: any) => part.text?.includes('"verb":"Retrieved"')),
      );
      expect(read).toBeDefined();
      const result = JSON.parse(read.message.content.find((part: any) => part.type === "text").text);
      expect(result.todos).toEqual([{ id: "1", content: "Persist me", status: "pending", priority: "medium" }]);
      expect(resumedEntries.filter((entry) => entry.customType === "pi-todo")).toHaveLength(1);

      const calls = readFileSync(join(agentDir.path, "resume-calls.jsonl"), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      expect(calls).toHaveLength(2);
      expect(calls.every((call) => call.lastUser === "Resume the task.")).toBe(true);
    } finally {
      agentDir.dispose();
      cwd.dispose();
    }
  }, 60_000);
});
