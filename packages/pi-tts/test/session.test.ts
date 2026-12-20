import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withoutScrubbedEnv } from "../../../test/helpers/config-env.mjs";
import { makeTempDir, packageDir, repoRoot, type TempDir } from "../../../test/helpers/extension.ts";
import { waitFor } from "../../../test/helpers/wait.ts";

const fakeTts = fileURLToPath(new URL("./fixtures/fake-tts.mjs", import.meta.url));
const RULES = [
  { when: { usedTool: "bash" }, respond: { text: "Final answer." } },
  {
    respond: {
      text: "Intermediate update.",
      toolCall: { name: "bash", arguments: { command: "echo done" } },
    },
  },
];

let agentDir: TempDir;
let cwd: TempDir;
let child: ChildProcessWithoutNullStreams;
let ttsLog: string;
let stderr = "";

function piBinary(): string {
  const bundled = resolve(repoRoot, "node_modules", ".bin", "pi");
  return existsSync(bundled) ? bundled : (process.env.PI_BIN ?? "pi");
}

function ttsRecords(): Array<{ event: string; text: string }> {
  if (!existsSync(ttsLog)) return [];
  return readFileSync(ttsLog, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

beforeAll(async () => {
  agentDir = makeTempDir("pi-tts-agent-");
  cwd = makeTempDir("pi-tts-cwd-");
  ttsLog = join(agentDir.path, "tts.jsonl");
  stderr = "";

  child = spawn(
    piBinary(),
    [
      "--mode",
      "rpc",
      "--model",
      "fake/fake",
      "-ne",
      "-e",
      join(packageDir("pi-tts"), "src", "index.ts"),
      "-e",
      join(packageDir("pi-tts"), "test", "fixtures", "fake-model.ts"),
    ],
    {
      cwd: cwd.path,
      env: {
        ...withoutScrubbedEnv(process.env).env,
        PI_CODING_AGENT_DIR: agentDir.path,
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
        PI_TELEMETRY: "0",
        PI_FAKE_RULES: JSON.stringify(RULES),
        PI_FAKE_LOG: join(agentDir.path, "model-calls.jsonl"),
        PI_TTS_COMMAND: fakeTts,
        FAKE_TTS_LOG: ttsLog,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );

  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.stdout.on("data", () => {
    // RPC output is not needed for this assertion; draining it keeps the pipe from filling.
  });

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
      }, 5000);
      child.once("close", () => {
        clearTimeout(timer);
        resolveExit();
      });
    });
  }
  agentDir?.dispose();
  cwd?.dispose();
});

describe.skipIf(process.platform === "win32")("pi-tts in a real Pi runtime", () => {
  it("speaks the tool-use message and then the final stop message", async () => {
    await waitFor(
      () => ttsRecords().filter((record) => record.event === "end").length >= 2,
      "both assistant messages to reach TTS",
      60_000,
    );

    expect(
      ttsRecords()
        .filter((record) => record.event === "start")
        .map((record) => record.text),
    ).toEqual(["Intermediate update.", "Final answer."]);
  }, 90_000);
});
