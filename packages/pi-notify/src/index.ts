/**
 * pi-notify — show assistant messages as operating-system notifications.
 *
 * Pi's `message_end` event is emitted after a complete assistant response. A response ending in
 * `toolUse` is an intermediate update; one ending in `stop` is the final answer. Only text blocks
 * are shown, and the two categories have independent switches.
 *
 * Notification commands are fire-and-forget. Their output is kept away from Pi's RPC protocol
 * channel, and active commands are stopped when the session shuts down.
 *
 *   PI_NOTIFY_MID_MESSAGES=0     disable intermediate (toolUse) notifications
 *   PI_NOTIFY_FINAL_MESSAGES=0   disable final (stop) notifications
 *   PI_NOTIFY_COMMAND=/path/cmd  use an executable instead of the platform default; it receives
 *                                the title and message as its two arguments
 */

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface NotificationCommand {
  executable: string;
  args(title: string, text: string): string[];
  /** Windows PowerShell receives the two values as JSON on stdin, avoiding argument escaping. */
  input?(title: string, text: string): string;
  /** Environment overrides for commands that need a different D-Bus session. */
  env?: NodeJS.ProcessEnv;
}

const WINDOWS_TOAST_SCRIPT = [
  "Add-Type -AssemblyName System.Runtime.WindowsRuntime",
  "$values = [Console]::In.ReadToEnd() | ConvertFrom-Json",
  "$title = $values[0]",
  "$body = $values[1]",
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
  "[Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
  "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime] | Out-Null",
  "$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
  '$nodes = $xml.GetElementsByTagName("text")',
  "$nodes.Item(0).InnerText = $title",
  "$nodes.Item(1).InnerText = $body",
  "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
  '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("Pi").Show($toast)',
].join("; ");

function booleanSetting(name: string, value: string | undefined, fallback: boolean): boolean {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return fallback;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  process.stderr.write(`pi-notify: ignoring ${name}="${value}"; use a boolean value. Using ${fallback}.\n`);
  return fallback;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Join visible text blocks only; thinking and tool-call payloads are not notification text. */
function assistantText(message: unknown): string | undefined {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return content.trim() || undefined;
  if (!Array.isArray(content)) return undefined;

  const parts = content.flatMap((block: unknown) => {
    if (!block || typeof block !== "object") return [];
    const part = block as { type?: unknown; text?: unknown };
    return part.type === "text" && typeof part.text === "string" && part.text.trim() ? [part.text] : [];
  });
  if (parts.length === 0) return undefined;
  return parts.join("\n").trim();
}

/**
 * Distrobox creates a private session bus which usually has no notification service. The host bus
 * is mounted beside it; use that bus for notify-send when the current address has a host counterpart.
 */
function distroboxBusEnv(): NodeJS.ProcessEnv | undefined {
  const address = process.env.DBUS_SESSION_BUS_ADDRESS;
  const match = address?.match(/^unix:path=(\/run\/user\/[^;]+)$/);
  if (!match) return undefined;
  const hostPath = `/run/host${match[1]}`;
  if (!existsSync(hostPath)) return undefined;
  return { DBUS_SESSION_BUS_ADDRESS: `unix:path=${hostPath}` };
}

function platformCommand(platform: NodeJS.Platform, override?: string): NotificationCommand {
  if (override) return { executable: override, args: (title, text) => [title, text] };

  if (platform === "darwin") {
    return {
      executable: "osascript",
      args: (title, text) => [
        "-e",
        "on run argv",
        "-e",
        "display notification (item 2 of argv) with title (item 1 of argv)",
        "-e",
        "end run",
        "--",
        title,
        text,
      ],
    };
  }

  if (platform === "win32") {
    return {
      executable: "powershell.exe",
      args: () => ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_TOAST_SCRIPT],
      input: (title, text) => JSON.stringify([title, text]),
    };
  }

  return { executable: "notify-send", args: (title, text) => ["--", title, text], env: distroboxBusEnv() };
}

export default function (pi: ExtensionAPI): void {
  const notifyMid = booleanSetting("PI_NOTIFY_MID_MESSAGES", process.env.PI_NOTIFY_MID_MESSAGES, true);
  const notifyFinal = booleanSetting("PI_NOTIFY_FINAL_MESSAGES", process.env.PI_NOTIFY_FINAL_MESSAGES, true);
  const command = platformCommand(process.platform, process.env.PI_NOTIFY_COMMAND?.trim() || undefined);
  const active = new Set<ChildProcess>();
  let report: ((message: string, level: "warning" | "error") => void) | undefined;

  function warn(message: string): void {
    if (report) report(message, "warning");
    else process.stderr.write(`pi-notify: ${message}\n`);
  }

  function show(title: string, text: string): void {
    let child: ChildProcess;
    try {
      child = spawn(command.executable, command.args(title, text), {
        shell: false,
        env: command.env ? { ...process.env, ...command.env } : process.env,
        // In RPC mode stdout is a protocol channel; notification output must never share it.
        stdio: ["pipe", "ignore", "pipe"],
      });
    } catch (error) {
      warn(`could not start ${command.executable}: ${errorMessage(error)}`);
      return;
    }

    active.add(child);
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      // Drain stderr, but keep a bounded diagnostic if a command is unusually verbose.
      stderr = `${stderr}${chunk.toString("utf8")}`.slice(-8192);
    });
    let settled = false;
    const finish = (error?: unknown, exitCode?: number | null): void => {
      if (settled) return;
      settled = true;
      // Shutdown clears the set; a late close/error from an old child is not a new diagnostic.
      if (!active.delete(child)) return;
      const detail = stderr.trim().replace(/\s+/g, " ").slice(0, 1000);
      if (error) warn(`notification command ${command.executable} failed: ${errorMessage(error)}`);
      else if (exitCode !== 0) {
        warn(`notification command ${command.executable} exited with code ${exitCode}${detail ? `: ${detail}` : "."}`);
      }
    };

    child.once("error", (error) => finish(error));
    child.once("close", (exitCode) => finish(undefined, exitCode));
    // A notification command may exit without reading stdin; do not turn that into an EPIPE.
    child.stdin?.on("error", () => {});
    child.stdin?.end(command.input?.(title, text));
  }

  pi.on("message_end", (event, ctx) => {
    const message = event.message;
    if (message?.role !== "assistant") return;

    const isFinal = message.stopReason === "stop";
    const isMid = message.stopReason === "toolUse";
    if ((!isFinal && !isMid) || (isFinal && !notifyFinal) || (isMid && !notifyMid)) return;

    const text = assistantText(message);
    if (!text) return;

    // Capture UI values, not the context: child events can outlive a session replacement.
    const mode = ctx.mode;
    const ui = ctx.ui;
    report = (message, level) => {
      if (mode === "tui") {
        try {
          ui?.notify(message, level);
        } catch {
          // A closing UI must not turn a notification diagnostic into an extension error.
        }
      } else {
        process.stderr.write(`pi-notify: ${message}\n`);
      }
    };

    show(isFinal ? "Pi: final" : "Pi: intermediate", text);
  });

  pi.on("session_shutdown", () => {
    report = undefined;
    for (const child of active) {
      try {
        child.kill("SIGKILL");
      } catch {
        // The child may have exited between the event and this handler.
      }
    }
    active.clear();
  });
}
