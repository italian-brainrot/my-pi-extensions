import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type LoadedExtension, loadExtension, makeTempDir, packageDir, type TempDir } from "../../../test/helpers/extension.ts";
import { isAlive, waitFor } from "../../../test/helpers/wait.ts";

const fakeNotifier = fileURLToPath(new URL("./fixtures/fake-notifier.mjs", import.meta.url));

let ext: LoadedExtension | undefined;
let temp: TempDir;
let log: string;

beforeEach(() => {
  temp = makeTempDir("pi-notify-test-");
  log = join(temp.path, "notifications.jsonl");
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
    packageDir: packageDir("pi-notify"),
    env: { PI_NOTIFY_COMMAND: fakeNotifier, FAKE_NOTIFY_LOG: log, ...env },
  });
  return ext;
}

function assistant(stopReason: string, content: unknown[]) {
  return { type: "message_end", message: { role: "assistant", stopReason, content } };
}

function records(): Array<{
  event: string;
  title: string;
  text: string;
  args: string[];
  pid: number;
  dbusAddress: string | null;
}> {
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
  await waitFor(() => starts().length >= count, `${count} notification(s)`, 5000);
}

function pause(ms = 100): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe.skipIf(process.platform === "win32")("pi-notify", () => {
  it("shows intermediate and final assistant text, but not other content or roles", async () => {
    const loaded = await load();
    expect([...loaded.handlers.keys()].sort()).toEqual(["message_end", "session_shutdown"]);
    expect(loaded.tools.size).toBe(0);
    expect(loaded.commands.size).toBe(0);

    await loaded.emit({ type: "message_end", message: { role: "user", content: "not an assistant message" } });
    await loaded.emit(
      assistant("toolUse", [
        { type: "text", text: "I will check that." },
        { type: "thinking", thinking: "do not show this" },
        { type: "toolCall", name: "bash", arguments: { command: "echo do-not-show-this" } },
      ]),
    );
    await loaded.emit(
      assistant("stop", [
        { type: "text", text: "All done." },
        { type: "text", text: "The work is complete." },
      ]),
    );

    await waitForStarts(2);
    expect(starts()).toHaveLength(2);
    expect(starts()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: "Pi: intermediate", text: "I will check that." }),
        expect.objectContaining({ title: "Pi: final", text: "All done.\nThe work is complete." }),
      ]),
    );
    expect(
      records()
        .map((record) => record.text)
        .join(" "),
    ).not.toContain("do not show this");
    expect(
      records()
        .map((record) => record.text)
        .join(" "),
    ).not.toContain("do-not-show-this");
  });

  it("can disable final messages while keeping intermediate messages", async () => {
    const loaded = await load({ PI_NOTIFY_FINAL_MESSAGES: "false" });
    await loaded.emit(assistant("toolUse", [{ type: "text", text: "short update" }]));
    await loaded.emit(assistant("stop", [{ type: "text", text: "long final answer" }]));

    await waitForStarts(1);
    await pause();
    expect(starts().map((record) => record.text)).toEqual(["short update"]);
  });

  it("can disable intermediate messages while keeping final messages", async () => {
    const loaded = await load({ PI_NOTIFY_MID_MESSAGES: "0" });
    await loaded.emit(assistant("toolUse", [{ type: "text", text: "short update" }]));
    await loaded.emit(assistant("stop", [{ type: "text", text: "final answer" }]));

    await waitForStarts(1);
    await pause();
    expect(starts().map((record) => record.text)).toEqual(["final answer"]);
  });

  it("can disable both categories", async () => {
    const loaded = await load({ PI_NOTIFY_MID_MESSAGES: "off", PI_NOTIFY_FINAL_MESSAGES: "no" });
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

  it("passes model text as arguments without invoking a shell", async () => {
    const loaded = await load();
    const text = "hello; $(touch should-not-exist) `echo nope`";
    await loaded.emit(assistant("stop", [{ type: "text", text }]));

    await waitForStarts(1);
    expect(starts()[0]?.text).toBe(text);
    expect(existsSync(join(temp.path, "should-not-exist"))).toBe(false);
  });

  it("reports a missing notification command through the TUI", async () => {
    const notifications: string[] = [];
    const stderr: string[] = [];
    const writeSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    });

    try {
      const missing = join(temp.path, "missing-notifier");
      const loaded = await load({ PI_NOTIFY_COMMAND: missing });
      const context = loaded.makeContext({
        mode: "tui",
        ui: { notify: (message: string) => notifications.push(message) },
      });
      await loaded.emit(assistant("stop", [{ type: "text", text: "hello" }]), context);

      await waitFor(() => notifications.length > 0, "the missing-command notification", 5000);
      expect(notifications.join(" ")).toContain(missing);
      expect(stderr.join("")).not.toContain("pi-notify:");
    } finally {
      writeSpy.mockRestore();
    }
  });

  it("includes the notification command's stderr in diagnostics", async () => {
    const notifications: string[] = [];
    const loaded = await load({
      FAKE_NOTIFY_EXIT_CODE: "1",
      FAKE_NOTIFY_STDERR: "Failed to show notification: org.freedesktop.DBus.Error.ServiceUnknown",
    });
    const context = loaded.makeContext({
      mode: "tui",
      ui: { notify: (message: string) => notifications.push(message) },
    });
    await loaded.emit(assistant("stop", [{ type: "text", text: "hello" }]), context);

    await waitFor(() => notifications.length > 0, "the command diagnostic", 5000);
    expect(notifications.join(" ")).toContain("exited with code 1");
    expect(notifications.join(" ")).toContain("ServiceUnknown");
  });

  it("stops an active notification command on session shutdown", async () => {
    const gate = join(temp.path, "release-notifier");
    const loaded = await load({ FAKE_NOTIFY_GATE: gate });
    await loaded.emit(assistant("stop", [{ type: "text", text: "hello" }]));
    await waitForStarts(1);
    const pid = starts()[0]!.pid;

    try {
      await loaded.emit({ type: "session_shutdown", reason: "quit" });
      await waitFor(() => !isAlive(pid), "the active notification process to stop");
      expect(records().filter((record) => record.event === "end")).toEqual([]);
    } finally {
      // Let a broken cleanup finish rather than leaving the fake waiting during teardown.
      writeFileSync(gate, "release");
    }
  });

  it.skipIf(process.platform !== "linux")("uses notify-send by default on Linux", async () => {
    symlinkSync(fakeNotifier, join(temp.path, "notify-send"));
    const loaded = await load({
      PI_NOTIFY_COMMAND: undefined,
      PATH: `${temp.path}:${process.env.PATH ?? ""}`,
    });
    await loaded.emit(assistant("stop", [{ type: "text", text: "native notification" }]));

    await waitForStarts(1);
    expect(starts()[0]).toEqual(expect.objectContaining({ title: "Pi: final", text: "native notification" }));
    expect(starts()[0]?.args[0]).toBe("--");

    const currentAddress = process.env.DBUS_SESSION_BUS_ADDRESS;
    const match = currentAddress?.match(/^unix:path=(\/run\/user\/[^;]+)$/);
    const hostPath = match ? `/run/host${match[1]}` : undefined;
    const expectedAddress = hostPath && existsSync(hostPath) ? `unix:path=${hostPath}` : (currentAddress ?? null);
    expect(starts()[0]?.dbusAddress).toBe(expectedAddress);
  });
});
