/**
 * Consecutive takeovers in the one-shot mode used by pi-subagent.
 *
 * `--mode json -p` awaits the replacement run before the outer apply returns. That is different
 * from RPC: the incoming session can settle and request its own takeover while the first apply is
 * still on the stack. This test keeps that shape with the scripted provider and no network.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withoutScrubbedEnv } from "../../../test/helpers/config-env.mjs";
import { makeTempDir, repoRoot, type TempDir } from "../../../test/helpers/extension.ts";

const ORIGINAL = "Implement the change, then hand it to a reviewer.";
const REVIEW = "REVIEW: check the change and report what is still blocking.";
const MERGE = "MERGE: nothing is blocking, merge it and report the merge commit.";

const RULES = [
  { when: { usedTool: "takeover" }, respond: { text: "My part is done." } },
  { when: { lastUserIncludes: "MERGE:" }, respond: { text: "Merged." } },
  {
    when: { lastUserIncludes: "REVIEW:" },
    respond: { toolCall: { name: "takeover", arguments: { prompt: MERGE } } },
  },
  { respond: { toolCall: { name: "takeover", arguments: { prompt: REVIEW } } } },
];

let agentDir: TempDir | undefined;
let cwd: TempDir | undefined;
let child: ChildProcessWithoutNullStreams | undefined;

afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await new Promise<void>((resolveExit) => child!.once("close", () => resolveExit()));
  }
  child = undefined;
  agentDir?.dispose();
  cwd?.dispose();
  agentDir = undefined;
  cwd = undefined;
});

function piBinary(): string {
  const bundled = resolve(repoRoot, "node_modules", ".bin", "pi");
  return existsSync(bundled) ? bundled : (process.env.PI_BIN ?? "pi");
}

function sessionFiles(): string[] {
  const sessions = join(agentDir!.path, "sessions");
  if (!existsSync(sessions)) return [];
  return readdirSync(sessions).flatMap((dir) => readdirSync(join(sessions, dir)).map((file) => join(sessions, dir, file)));
}

describe("consecutive takeovers in print mode", () => {
  it("runs the whole chain instead of returning the second handoff message", async () => {
    agentDir = makeTempDir("takeover-print-agent-");
    cwd = makeTempDir("takeover-print-cwd-");
    const modelLog = join(agentDir.path, "model-calls.jsonl");

    child = spawn(
      piBinary(),
      [
        "--mode",
        "json",
        "-p",
        "--model",
        "fake/fake",
        "-ne",
        "-e",
        join(repoRoot, "packages/pi-takeover/src/index.ts"),
        "-e",
        join(repoRoot, "packages/pi-takeover/test/fixtures/fake-model.ts"),
      ],
      {
        cwd: cwd.path,
        env: {
          ...withoutScrubbedEnv(process.env).env,
          PI_CODING_AGENT_DIR: agentDir.path,
          PI_OFFLINE: "1",
          PI_SKIP_VERSION_CHECK: "1",
          PI_TELEMETRY: "0",
          PI_TAKEOVER_MAX_CHAIN: "100",
          PI_FAKE_RULES: JSON.stringify(RULES),
          PI_FAKE_LOG: modelLog,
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

    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit, reject) => {
      const timer = setTimeout(() => {
        child!.kill("SIGKILL");
        reject(new Error(`print-mode pi did not finish; stderr:\n${stderr}`));
      }, 30_000);
      child!.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child!.once("close", (code, signal) => {
        clearTimeout(timer);
        resolveExit({ code, signal });
      });
      child!.stdin.end(`${ORIGINAL}\n`);
    });

    expect(exit, stderr).toMatchObject({ code: 0, signal: null });
    expect(stdout).toContain("Merged.");

    const calls = existsSync(modelLog)
      ? readFileSync(modelLog, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { lastUser: string })
      : [];
    expect(calls.some((call) => call.lastUser === REVIEW)).toBe(true);
    expect(calls.some((call) => call.lastUser === MERGE)).toBe(true);

    expect(sessionFiles()).toHaveLength(3);
    const stateDir = join(agentDir.path, "takeover");
    expect(existsSync(join(stateDir, "pending.json"))).toBe(false);
    expect(readdirSync(stateDir).filter((name) => name.startsWith("discarded-"))).toEqual([]);
    expect(JSON.parse(readFileSync(join(stateDir, "chain.json"), "utf8")).count).toBe(2);
  }, 45_000);
});
