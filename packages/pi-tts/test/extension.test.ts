import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type LoadedExtension, loadExtension, makeTempDir, packageDir, type TempDir } from "../../../test/helpers/extension.ts";
import { isAlive, waitFor } from "../../../test/helpers/wait.ts";

const fakeTts = fileURLToPath(new URL("./fixtures/fake-tts.mjs", import.meta.url));

let ext: LoadedExtension | undefined;
let temp: TempDir;
let log: string;

beforeEach(() => {
  temp = makeTempDir("pi-tts-test-");
  log = join(temp.path, "tts.jsonl");
});

afterEach(async () => {
  if (ext) {
    await ext.emit({ type: "session_shutdown", reason: "quit" });
    ext.dispose();
    ext = undefined;
  }
  temp?.dispose();
});

async function load(env: Record<string, string | undefined> = {}): Promise<LoadedExtension> {
  ext = await loadExtension({
    packageDir: packageDir("pi-tts"),
    env: { PI_TTS_COMMAND: fakeTts, FAKE_TTS_LOG: log, ...env },
  });
  return ext;
}

function assistant(stopReason: string, content: unknown[]) {
  return { type: "message_end", message: { role: "assistant", stopReason, content } };
}

function records(): Array<{ event: string; text: string; count: number; pid: number }> {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function starts() {
  return records().filter((record) => record.event === "start");
}

async function waitForStarts(count: number): Promise<void> {
  await waitFor(() => starts().length >= count, `${count} TTS invocation(s)`, 5000);
}

function pause(ms = 100): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe.skipIf(process.platform === "win32")("pi-tts", () => {
  it("speaks intermediate and final assistant text, but not other content or roles", async () => {
    const loaded = await load();
    expect([...loaded.handlers.keys()].sort()).toEqual(["message_end", "session_shutdown"]);
    expect(loaded.tools.size).toBe(0);

    await loaded.emit({ type: "message_end", message: { role: "user", content: "not assistant speech" } });
    await loaded.emit(
      assistant("toolUse", [
        { type: "text", text: "I will check that." },
        { type: "thinking", thinking: "do not speak this" },
        { type: "toolCall", name: "bash", arguments: { command: "echo do-not-speak-this" } },
      ]),
    );
    await loaded.emit(assistant("stop", [{ type: "text", text: "All done." }]));

    await waitForStarts(2);
    expect(starts().map((record) => record.text)).toEqual(["I will check that.", "All done."]);
    expect(
      records()
        .map((record) => record.text)
        .join(" "),
    ).not.toContain("do not speak this");
  });

  it("can disable final messages while keeping intermediate messages", async () => {
    const loaded = await load({ PI_TTS_FINAL_MESSAGES: "false" });
    await loaded.emit(assistant("toolUse", [{ type: "text", text: "short update" }]));
    await loaded.emit(assistant("stop", [{ type: "text", text: "long final answer" }]));

    await waitForStarts(1);
    await pause();
    expect(starts().map((record) => record.text)).toEqual(["short update"]);
  });

  it("can disable intermediate messages while keeping final messages", async () => {
    const loaded = await load({ PI_TTS_MID_MESSAGES: "0" });
    await loaded.emit(assistant("toolUse", [{ type: "text", text: "short update" }]));
    await loaded.emit(assistant("stop", [{ type: "text", text: "final answer" }]));

    await waitForStarts(1);
    await pause();
    expect(starts().map((record) => record.text)).toEqual(["final answer"]);
  });

  it("can disable both categories", async () => {
    const loaded = await load({ PI_TTS_MID_MESSAGES: "off", PI_TTS_FINAL_MESSAGES: "no" });
    await loaded.emit(assistant("toolUse", [{ type: "text", text: "short update" }]));
    await loaded.emit(assistant("stop", [{ type: "text", text: "final answer" }]));

    await pause();
    expect(starts()).toEqual([]);
  });

  it("ignores empty, non-speech, and unsuccessful assistant messages", async () => {
    const loaded = await load();
    await loaded.emit(assistant("toolUse", [{ type: "thinking", thinking: "private" }]));
    await loaded.emit(assistant("stop", [{ type: "text", text: "  \n" }]));
    await loaded.emit(assistant("error", [{ type: "text", text: "an error is not an answer" }]));
    await loaded.emit(assistant("aborted", [{ type: "text", text: "partial aborted answer" }]));

    await pause();
    expect(starts()).toEqual([]);
  });

  it("serializes messages instead of letting TTS processes overlap", async () => {
    const countFile = join(temp.path, "count");
    const gate = join(temp.path, "release-first");
    const loaded = await load({ FAKE_TTS_COUNT_FILE: countFile, FAKE_TTS_GATE: gate });

    await loaded.emit(assistant("toolUse", [{ type: "text", text: "first" }]));
    await waitForStarts(1);
    await loaded.emit(assistant("stop", [{ type: "text", text: "second" }]));
    await pause();
    expect(starts().map((record) => record.text)).toEqual(["first"]);

    writeFileSync(gate, "release");
    await waitForStarts(2);
    expect(starts().map((record) => record.text)).toEqual(["first", "second"]);
  });

  it("stops queued and active speech on session shutdown", async () => {
    const countFile = join(temp.path, "count");
    const gate = join(temp.path, "release-first");
    const loaded = await load({ FAKE_TTS_COUNT_FILE: countFile, FAKE_TTS_GATE: gate });

    await loaded.emit(assistant("toolUse", [{ type: "text", text: "first" }]));
    await waitForStarts(1);
    const pid = starts()[0]!.pid;
    await loaded.emit(assistant("stop", [{ type: "text", text: "second" }]));
    await loaded.emit({ type: "session_shutdown", reason: "quit" });
    writeFileSync(gate, "release");

    await waitFor(() => !isAlive(pid), "the active TTS process to stop");
    await pause();
    expect(starts().map((record) => record.text)).toEqual(["first"]);
  });

  it("reports a missing TTS executable through the TUI instead of stderr", async () => {
    const notifications: string[] = [];
    const stderr: string[] = [];
    const writeSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    });

    try {
      const missing = join(temp.path, "missing-tts");
      const loaded = await load({ PI_TTS_COMMAND: missing });
      const context = loaded.makeContext({
        mode: "tui",
        ui: { notify: (message: string) => notifications.push(message) },
      });
      await loaded.emit(assistant("stop", [{ type: "text", text: "hello" }]), context);

      await waitFor(() => notifications.length > 0, "the missing-command notification", 5000);
      expect(notifications.join(" ")).toContain(missing);
      expect(stderr.join("")).not.toContain("pi-tts:");
    } finally {
      writeSpy.mockRestore();
    }
  });

  it("passes model text as one argument without invoking a shell", async () => {
    const loaded = await load();
    const text = "hello; $(touch should-not-exist) `echo nope`";
    await loaded.emit(assistant("stop", [{ type: "text", text }]));

    await waitForStarts(1);
    expect(starts()[0]?.text).toBe(text);
    expect(existsSync(join(temp.path, "should-not-exist"))).toBe(false);
  });
});
