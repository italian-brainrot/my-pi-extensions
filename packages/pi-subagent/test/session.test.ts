import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { withoutScrubbedEnv } from "../../../test/helpers/config-env.mjs";
import { makeTempDir, repoRoot } from "../../../test/helpers/extension.ts";

const SUBAGENT_PROMPT_PREFIX = "You are a subagent spawned by another agent. Your final response will be returned to the parent agent.\n\n";

const RULES = [
  { when: { lastUserIncludes: "child task" }, respond: { text: "child answer" } },
  { when: { usedTool: "subagent" }, respond: { text: "parent done" } },
  { respond: { toolCall: { name: "subagent", arguments: { prompt: "child task" } } } },
];

function piBinary(): string {
  const bundled = resolve(repoRoot, "node_modules", ".bin", "pi");
  return existsSync(bundled) ? bundled : (process.env.PI_BIN ?? "pi");
}

function findSessionFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return findSessionFiles(path);
    return entry.isFile() && entry.name.endsWith(".jsonl") ? [path] : [];
  });
}

/** Run one shot Pi with a scripted provider, without using the caller's session or credentials. */
async function runPi(cwd: string, agentDir: string): Promise<{ stdout: string; stderr: string }> {
  const child = spawn(
    piBinary(),
    [
      "--mode",
      "json",
      "-p",
      "--no-session",
      "--model",
      "fake/fake",
      "-ne",
      "-e",
      join(repoRoot, "packages/pi-subagent/src/index.ts"),
      "-e",
      join(repoRoot, "packages/pi-takeover/test/fixtures/fake-model.ts"),
    ],
    {
      cwd,
      env: {
        ...withoutScrubbedEnv(process.env).env,
        PI_CODING_AGENT_DIR: agentDir,
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
        PI_TELEMETRY: "0",
        PI_FAKE_RULES: JSON.stringify(RULES),
        PI_FAKE_LOG: join(agentDir, "model-calls.jsonl"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, 30_000);

  try {
    const exitCode = await new Promise<number | null>((resolveExit, reject) => {
      child.once("error", reject);
      child.once("close", resolveExit);
      child.stdin.end("parent prompt");
    });
    if (timedOut) throw new Error(`Pi did not finish; stderr:\n${stderr}`);
    expect(exitCode, stderr).toBe(0);
    return { stdout, stderr };
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

describe("a subagent in a real Pi process", () => {
  it("keeps explicitly loaded providers and extensions in the nested process and saves its session", async () => {
    const agentDir = makeTempDir("subagent-agent-");
    const cwd = makeTempDir("subagent-cwd-");

    try {
      const { stdout } = await runPi(cwd.path, agentDir.path);
      const events = stdout
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as any);
      const tool = events.find((event) => event.type === "tool_execution_end" && event.toolName === "subagent");

      expect(tool?.isError).toBe(false);
      expect(tool?.result?.content?.[0]?.text).toBe("child answer");
      expect(tool?.result?.usage).toBeUndefined();

      const partialUpdates = events.filter((event) => event.type === "tool_execution_update" && event.toolName === "subagent");
      expect(partialUpdates.length).toBeGreaterThan(0);
      expect(partialUpdates.every((event) => event.partialResult?.details?.status === "running")).toBe(true);
      expect(partialUpdates.at(-1)?.partialResult?.details?.messages?.at(-1)?.content?.[0]?.text).toBe("child answer");

      const usageEntries = events.filter((event) => event.type === "entry_appended" && event.entry?.type === "usage");
      expect(usageEntries).toHaveLength(1);
      expect(usageEntries[0]?.entry).toMatchObject({ kind: "subagent", provider: "fake", model: "fake" });
      expect(usageEntries[0]?.entry?.usage).toMatchObject({ input: 1, output: 1, totalTokens: 2 });
      const finalAssistant = events.filter((event) => event.type === "message_end" && event.message?.role === "assistant").at(-1);
      expect(finalAssistant?.message?.content?.[0]?.text).toBe("parent done");

      const calls = readFileSync(join(agentDir.path, "model-calls.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as any);
      // The child has its own fake-model extension instance, so its first call is also call 0.
      expect(calls.map((call) => call.call)).toEqual([0, 0, 1]);
      expect(calls.map((call) => call.lastUser)).toEqual(["parent prompt", `${SUBAGENT_PROMPT_PREFIX}child task`, "parent prompt"]);
      expect(calls.every((call) => call.model === "fake/fake")).toBe(true);

      // The parent is deliberately ephemeral, so the one saved session is the child's. Its
      // transcript must contain only the child's fresh conversation, not the parent's context.
      const sessionFiles = findSessionFiles(join(agentDir.path, "sessions"));
      expect(sessionFiles).toHaveLength(1);
      const savedEntries = readFileSync(sessionFiles[0]!, "utf8")
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as any);
      expect(savedEntries[0]).toMatchObject({ type: "session", cwd: cwd.path });
      const savedMessages = savedEntries.filter((entry) => entry.type === "message").map((entry) => entry.message);
      const savedUsers = savedMessages.filter((message) => message.role === "user");
      const savedAssistants = savedMessages.filter((message) => message.role === "assistant");
      expect(savedUsers).toHaveLength(1);
      expect(savedUsers[0].content).toEqual([{ type: "text", text: `${SUBAGENT_PROMPT_PREFIX}child task` }]);
      expect(savedAssistants).toHaveLength(1);
      expect(savedAssistants[0].content[0]).toMatchObject({ type: "text", text: "child answer" });
      expect(JSON.stringify(savedEntries)).not.toContain("parent prompt");
    } finally {
      agentDir.dispose();
      cwd.dispose();
    }
  }, 40_000);
});
