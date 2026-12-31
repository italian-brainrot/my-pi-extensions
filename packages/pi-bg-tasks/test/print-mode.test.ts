import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeTempDir, packageDir } from "../../../test/helpers/extension.ts";
import { waitFor } from "../../../test/helpers/wait.ts";

const fixture = new URL("./fixtures/print-stop.mjs", import.meta.url).pathname;
const extensionEntry = join(packageDir("pi-bg-tasks"), "src", "index.ts");
const MARKER = "183";

function pidsRunningFor(seconds: string): number[] {
  const wanted = new RegExp(`^sleep ${seconds}$`);
  const found: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const command = readFileSync(`/proc/${entry}/cmdline`, "utf8").replace(/\0+$/, "").replaceAll("\0", " ");
      if (wanted.test(command.trim())) found.push(Number(entry));
    } catch {
      // Exited between the listing and the read.
    }
  }
  return found;
}

function killAll(seconds: string): void {
  for (const pid of pidsRunningFor(seconds)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

async function runFixture(
  agentDir: string,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [fixture, extensionEntry, MARKER], {
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  try {
    return await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
    });
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

describe.skipIf(process.platform !== "linux")("a print-mode stop", () => {
  it("keeps the process alive until bg_stop returns and the leftover worker is gone", async () => {
    const agentDir = makeTempDir("pi-bg-print-stop-");
    let shellPid: number | undefined;

    try {
      const result = await runFixture(agentDir.path);
      const events = result.stdout
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as any);
      shellPid = events.find((event) => event.event === "started")?.pid;

      expect(result.code, result.stderr).toBe(0);
      expect(events.map((event) => event.event)).toEqual(["started", "waited", "stopping", "stopped"]);
      expect(events.at(-1)?.result?.details?.id).toBe(events[0]?.id);
      await waitFor(() => pidsRunningFor(MARKER).length === 0, "the SIGTERM-immune worker to be killed");
    } finally {
      if (shellPid) {
        try {
          process.kill(-shellPid, "SIGKILL");
        } catch {
          // The group is already gone.
        }
      }
      killAll(MARKER);
      agentDir.dispose();
    }
  }, 20_000);
});
