/**
 * pi-tts — speak assistant messages with the operating system's text-to-speech.
 *
 * Pi emits `message_end` after each assistant response is complete. A response with a tool call
 * (`stopReason: "toolUse"`) is an intermediate message; a response that ends normally
 * (`stopReason: "stop"`) is the final message. Only text blocks are spoken, and the two categories
 * have independent switches.
 *
 * Speech is deliberately not awaited by the event handler: a slow TTS process must not hold up the
 * agent. Messages are queued so two responses cannot talk over one another. The queue and the active
 * child belong to this extension runtime and are cleared when Pi shuts the session down.
 *
 * Configuration is read when the extension factory runs:
 *   PI_TTS_MID_MESSAGES=0       disable intermediate (toolUse) messages
 *   PI_TTS_FINAL_MESSAGES=0     disable final (stop) messages
 *   PI_TTS_COMMAND=/path/to/tts use an executable instead of the platform default; it gets the text
 *                               as its only argument
 *   PI_TTS_DEBUG=1              write diagnostics to stderr
 */

import { type ChildProcess, spawn } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface SpeechCommand {
  executable: string;
  args(text: string): string[];
  /** Some platform commands read the message from stdin instead of argv. */
  input?(text: string): string;
}

interface QueuedMessage {
  text: string;
  /** Auto-detection tries the next command when an executable is absent. */
  commandIndex: number;
}

function isTrue(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(value?.trim() ?? "");
}

function isFalse(value: string | undefined): boolean {
  return /^(0|false|no|off)$/i.test(value?.trim() ?? "");
}

function booleanSetting(name: string, value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  if (isTrue(value)) return true;
  if (isFalse(value)) return false;
  process.stderr.write(`pi-tts: ignoring ${name}="${value}"; use a boolean value. Using ${fallback}.\n`);
  return fallback;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Join only the user-visible text blocks; thinking and tool-call payloads are not speech. */
function speechText(message: unknown): string | undefined {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return undefined;

  const parts = content
    .filter((part): part is { type: "text"; text?: unknown } => (part as { type?: unknown } | undefined)?.type === "text")
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .filter((text) => text.trim().length > 0);
  if (parts.length === 0) return undefined;
  return parts.join("\n").trim();
}

function argumentCommand(executable: string, terminateOptions = false): SpeechCommand {
  return { executable, args: (text) => (terminateOptions ? ["--", text] : [text]) };
}

function stdinCommand(executable: string, args: string[] = []): SpeechCommand {
  return { executable, args: () => [...args], input: (text) => text };
}

/** The OS commands used when PI_TTS_COMMAND is not set. */
function platformCommands(platform: NodeJS.Platform): SpeechCommand[] {
  // say -f - reads stdin, keeping long answers out of argv and leading dashes out of its option parser.
  if (platform === "darwin") return [stdinCommand("say", ["-f", "-"])];

  if (platform === "win32") {
    const script =
      "Add-Type -AssemblyName System.Speech; " +
      "$speaker = New-Object System.Speech.Synthesis.SpeechSynthesizer; " +
      "$speaker.Speak([Console]::In.ReadToEnd()); " +
      "$speaker.Dispose()";
    return [
      {
        executable: "powershell.exe",
        args: () => ["-NoProfile", "-NonInteractive", "-Command", script],
        input: (text) => text,
      },
    ];
  }

  // Linux has no single built-in TTS command. Try the commonly installed ones in order; an
  // explicit PI_TTS_COMMAND can select any other wrapper instead.
  return [stdinCommand("espeak-ng", ["--stdin"]), stdinCommand("espeak", ["--stdin"]), argumentCommand("spd-say", true)];
}

export default function (pi: ExtensionAPI): void {
  const speakMid = booleanSetting("PI_TTS_MID_MESSAGES", process.env.PI_TTS_MID_MESSAGES, true);
  const speakFinal = booleanSetting("PI_TTS_FINAL_MESSAGES", process.env.PI_TTS_FINAL_MESSAGES, true);
  const debugEnabled = isTrue(process.env.PI_TTS_DEBUG);
  const override = process.env.PI_TTS_COMMAND?.trim();
  const commands = override ? [argumentCommand(override)] : platformCommands(process.platform);

  let generation = 0;
  let pending: QueuedMessage[] = [];
  let active: { child: ChildProcess; generation: number } | undefined;
  let report: ((message: string, level: "info" | "warning" | "error") => void) | undefined;
  const warned = new Set<string>();

  function debug(message: string): void {
    if (debugEnabled) process.stderr.write(`pi-tts: ${message}\n`);
  }

  /** A missing optional Linux command is not an error worth repeating for every response. */
  function warn(key: string, message: string): void {
    if (warned.has(key)) return;
    warned.add(key);
    report?.(message, "warning");
  }

  function warnMissingCommand(): void {
    const names = commands.map((command) => command.executable).join(", ");
    warn(`missing:${names}`, `no TTS command found (tried ${names}). Install one or set PI_TTS_COMMAND to an executable.`);
  }

  function pump(): void {
    if (active) return;

    while (!active && pending.length > 0) {
      const message = pending[0]!;
      const command = commands[message.commandIndex];
      if (!command) {
        pending.shift();
        continue;
      }

      const currentGeneration = generation;
      let child: ChildProcess;
      try {
        child = spawn(command.executable, command.args(message.text), {
          shell: false,
          // In RPC mode stdout is a protocol channel; TTS output must never share it.
          stdio: ["pipe", "ignore", "ignore"],
        });
      } catch (error) {
        const missing = errorCode(error) === "ENOENT" || errorCode(error) === "EACCES";
        if (!missing || message.commandIndex + 1 >= commands.length) {
          if (missing && commands.length > 1) warnMissingCommand();
          else warn(command.executable, `could not start ${command.executable}: ${errorMessage(error)}`);
        } else {
          debug(`trying the next TTS command after ${command.executable}: ${errorMessage(error)}`);
        }
        message.commandIndex++;
        continue;
      }

      active = { child, generation: currentGeneration };
      let settled = false;

      const finish = (error?: unknown, exitCode?: number | null): void => {
        if (settled) return;
        settled = true;
        if (active?.child === child) active = undefined;
        // A shutdown invalidated this child. Its close event must not start the next queued message
        // or clear an active child belonging to the replacement session.
        if (currentGeneration !== generation) return;

        const missing = errorCode(error) === "ENOENT" || errorCode(error) === "EACCES";
        if (error && missing && message.commandIndex + 1 < commands.length) {
          message.commandIndex++;
        } else {
          if (error && missing && commands.length > 1) warnMissingCommand();
          else if (error) warn(command.executable, `TTS ${command.executable} failed: ${errorMessage(error)}`);
          else if (exitCode !== 0) warn(command.executable, `TTS ${command.executable} exited with code ${exitCode}.`);
          pending.shift();
        }
        debug(`finished ${command.executable} (${message.text.length} characters)`);
        pump();
      };

      child.once("error", (error) => finish(error));
      child.once("close", (exitCode) => finish(undefined, exitCode));
      // A TTS command can exit before consuming stdin (notably PowerShell). That is a child exit,
      // not an unhandled EPIPE in the Pi process.
      child.stdin?.on("error", () => {});
      child.stdin?.end(command.input?.(message.text));
      debug(`started ${command.executable} (${message.text.length} characters)`);
    }
  }

  pi.on("message_end", (event, ctx) => {
    // Capture the UI values, not the context: async child events can outlive a session replacement.
    // A direct stderr write is especially disruptive in the TUI, where it can flash in the editor.
    const mode = ctx.mode;
    const ui = ctx.ui;
    report = (message, level) => {
      if (mode === "tui") {
        try {
          ui?.notify(message, level);
        } catch {
          // A replaced or closing UI must not turn a TTS diagnostic into an extension error.
        }
      } else {
        process.stderr.write(`pi-tts: ${message}\n`);
      }
    };

    const message = event.message;
    if (message.role !== "assistant") return;

    const isFinal = message.stopReason === "stop";
    const isMid = message.stopReason === "toolUse";
    if ((isFinal && !speakFinal) || (isMid && !speakMid) || (!isFinal && !isMid)) return;

    const text = speechText(message);
    if (!text) return;
    pending.push({ text, commandIndex: 0 });
    debug(`queued ${isFinal ? "final" : "intermediate"} message (${text.length} characters)`);
    pump();
  });

  pi.on("session_shutdown", () => {
    generation++;
    pending = [];
    report = undefined;
    const current = active;
    active = undefined;
    if (current) {
      debug("stopping active speech on session shutdown");
      try {
        // TTS has no useful graceful shutdown protocol; kill it rather than leaving audio or a
        // child holding the Pi process open after the session is gone.
        current.child.kill("SIGKILL");
      } catch {
        // The child may have exited between the close event and this handler.
      }
    }
  });
}
