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
 * Configuration is read when the extension factory runs (environment variables), or on the first
 * spoken message (the `tts` object in Pi settings). Pi does not allow `getSettings()` during the
 * factory, so settings are deliberately deferred until the runtime is bound.
 *   PI_TTS_MID_MESSAGES=0       disable intermediate (toolUse) messages
 *   PI_TTS_FINAL_MESSAGES=0     disable final (stop) messages
 *   PI_TTS_COMMAND=/path/to/tts use an executable instead of the platform default; it gets the text
 *                               as its only argument
 *   PI_TTS_PIPER_MODEL=/path/model.onnx
 *                               use Piper, rendering WAV through the configured audio player
 *   PI_TTS_PLAYER=/path/ffplay  audio player used in Piper mode (default: ffplay)
 *   PI_TTS_VOLUME=0.5           audio amplitude multiplier (default: 1)
 *   PI_TTS_TEMPO=1.5            playback tempo multiplier, without pitch change (default: 1)
 *   PI_TTS_DEBUG=1              write diagnostics to stderr
 */

import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface SpeechCommand {
  executable: string;
  args(text: string, outputFile?: string): string[];
  /** Some platform commands read the message from stdin instead of argv. */
  input?(text: string): string;
  /** Render a WAV file for the audio player instead of playing audio directly. */
  renderToFile?: boolean;
}

interface TtsConfig {
  command?: string;
  piperModel?: string;
  player: string;
  volume: number;
  tempo: number;
}

interface QueuedMessage {
  text: string;
  /** Auto-detection tries the next command when an executable is absent. */
  commandIndex: number;
}

interface ActiveSpeech {
  child?: ChildProcess;
  tempDir?: string;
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

function stringSetting(name: string, value: unknown, fallback: string | undefined): string | undefined {
  if (value === undefined) return fallback;
  if (typeof value !== "string") {
    process.stderr.write(`pi-tts: ignoring ${name}; expected a string. Using the previous value.\n`);
    return fallback;
  }
  return value.trim() || undefined;
}

function numberSetting(name: string, value: unknown, fallback: number, minimum: number, maximum = Number.POSITIVE_INFINITY): number {
  if (value === undefined || (typeof value === "string" && value.trim() === "")) return fallback;
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed < minimum || parsed > maximum) {
    const range = Number.isFinite(maximum) ? `between ${minimum} and ${maximum}` : `at least ${minimum}`;
    process.stderr.write(`pi-tts: ignoring ${name}=${JSON.stringify(value)}; expected a number ${range}. Using ${fallback}.\n`);
    return fallback;
  }
  return parsed;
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

/** The OS commands used when neither an override nor a Piper model is configured. */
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

function commandsFor(config: TtsConfig): SpeechCommand[] {
  if (config.piperModel) {
    const model = config.piperModel;
    return [
      {
        executable: config.command ?? "piper",
        args: (_text, outputFile) => ["--model", model, "--output_file", outputFile ?? "-", "--quiet"],
        input: (text) => text,
        renderToFile: true,
      },
    ];
  }
  return config.command ? [argumentCommand(config.command)] : platformCommands(process.platform);
}

function playerFor(config: TtsConfig): SpeechCommand {
  const filters = [...(config.volume === 1 ? [] : [`volume=${config.volume}`]), ...(config.tempo === 1 ? [] : [`atempo=${config.tempo}`])];
  return {
    executable: config.player,
    args: (_text, outputFile) => [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nodisp",
      "-autoexit",
      ...(filters.length > 0 ? ["-af", filters.join(",")] : []),
      "-i",
      outputFile ?? "pipe:0",
    ],
  };
}

export default function (pi: ExtensionAPI): void {
  const speakMid = booleanSetting("PI_TTS_MID_MESSAGES", process.env.PI_TTS_MID_MESSAGES, true);
  const speakFinal = booleanSetting("PI_TTS_FINAL_MESSAGES", process.env.PI_TTS_FINAL_MESSAGES, true);
  const debugEnabled = isTrue(process.env.PI_TTS_DEBUG);
  let config: TtsConfig = {
    command: process.env.PI_TTS_COMMAND?.trim() || undefined,
    piperModel: process.env.PI_TTS_PIPER_MODEL?.trim() || undefined,
    player: process.env.PI_TTS_PLAYER?.trim() || "ffplay",
    volume: numberSetting("PI_TTS_VOLUME", process.env.PI_TTS_VOLUME, 1, 0),
    tempo: numberSetting("PI_TTS_TEMPO", process.env.PI_TTS_TEMPO, 1, 0.5, 100),
  };
  let commands = commandsFor(config);
  let playerCommand = playerFor(config);
  let settingsRead = false;

  let generation = 0;
  let pending: QueuedMessage[] = [];
  let active: ActiveSpeech | undefined;
  let pumping = false;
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

  /** Pi settings are unavailable while the factory is loading; read them once the runtime is bound. */
  function readPiSettings(): void {
    if (settingsRead) return;
    let settings: Record<string, unknown> | undefined;
    try {
      settings = pi.getSettings() as unknown as Record<string, unknown>;
    } catch (error) {
      // An early restored-message event can precede runtime binding. Retry on a later message.
      debug(`could not read Pi settings; using environment configuration: ${errorMessage(error)}`);
      return;
    }
    settingsRead = true;
    if (!settings || typeof settings !== "object") return;
    const tts = settings.tts;
    if (!tts || typeof tts !== "object" || Array.isArray(tts)) return;
    const values = tts as Record<string, unknown>;
    config = {
      command: stringSetting("tts.command", values.command, config.command),
      piperModel: stringSetting("tts.piperModel", values.piperModel, config.piperModel),
      player: stringSetting("tts.player", values.player, config.player) ?? "ffplay",
      volume: numberSetting("tts.volume", values.volume, config.volume, 0),
      tempo: numberSetting("tts.tempo", values.tempo, config.tempo, 0.5, 100),
    };
    commands = commandsFor(config);
    playerCommand = playerFor(config);
  }

  function pump(): void {
    if (active || pumping) return;
    pumping = true;
    try {
      while (!active && pending.length > 0) {
        const message = pending[0]!;
        const command = commands[message.commandIndex];
        if (!command) {
          pending.shift();
          continue;
        }

        const currentGeneration = generation;
        let tempDir: string | undefined;
        let outputFile: string | undefined;
        if (command.renderToFile) {
          try {
            tempDir = mkdtempSync(join(tmpdir(), "pi-tts-"));
            outputFile = join(tempDir, "speech.wav");
          } catch (error) {
            warn(command.executable, `could not create a temporary WAV file: ${errorMessage(error)}`);
            pending.shift();
            continue;
          }
        }

        const operation: ActiveSpeech = { tempDir };
        active = operation;
        let settled = false;
        const cleanup = (): void => {
          if (tempDir) rmSync(tempDir, { recursive: true, force: true });
        };

        const finish = (error?: unknown, exitCode?: number | null, failedCommand: SpeechCommand = command): void => {
          if (settled) return;
          settled = true;
          if (active === operation) active = undefined;
          cleanup();
          if (currentGeneration !== generation) return;

          const missing = errorCode(error) === "ENOENT" || errorCode(error) === "EACCES";
          const canTryNext = error && missing && failedCommand === command && message.commandIndex + 1 < commands.length;
          if (canTryNext) {
            message.commandIndex++;
          } else {
            if (error && missing && failedCommand === command && commands.length > 1) warnMissingCommand();
            else if (error) warn(failedCommand.executable, `TTS ${failedCommand.executable} failed: ${errorMessage(error)}`);
            else if (exitCode !== 0) warn(failedCommand.executable, `TTS ${failedCommand.executable} exited with code ${exitCode}.`);
            pending.shift();
          }
          debug(`finished ${failedCommand.executable} (${message.text.length} characters)`);
          if (!pumping) pump();
        };

        const startPlayer = (): void => {
          if (currentGeneration !== generation) {
            settled = true;
            cleanup();
            return;
          }
          let player: ChildProcess;
          try {
            player = spawn(playerCommand.executable, playerCommand.args("", outputFile), {
              shell: false,
              // In RPC mode stdout is a protocol channel; player output must never share it.
              stdio: ["ignore", "ignore", "ignore"],
            });
          } catch (error) {
            finish(error, undefined, playerCommand);
            return;
          }
          operation.child = player;
          player.once("error", (error) => finish(error, undefined, playerCommand));
          player.once("close", (exitCode) => finish(undefined, exitCode, playerCommand));
          debug(`started ${playerCommand.executable} (${message.text.length} characters)`);
        };

        let child: ChildProcess;
        try {
          child = spawn(command.executable, command.args(message.text, outputFile), {
            shell: false,
            // Piper writes its WAV to outputFile; other commands retain their native audio behavior.
            stdio: ["pipe", "ignore", "ignore"],
          });
        } catch (error) {
          finish(error);
          continue;
        }
        operation.child = child;
        child.once("error", (error) => finish(error));
        child.once("close", (exitCode) => {
          if (settled) return;
          if (currentGeneration !== generation) {
            settled = true;
            if (active === operation) active = undefined;
            cleanup();
            return;
          }
          if (exitCode !== 0 || !command.renderToFile) {
            finish(undefined, exitCode);
            return;
          }
          startPlayer();
        });
        // A TTS command can exit before consuming stdin (notably PowerShell). That is a child exit,
        // not an unhandled EPIPE in the Pi process.
        child.stdin?.on("error", () => {});
        child.stdin?.end(command.input?.(message.text));
        debug(`started ${command.executable} (${message.text.length} characters)`);
      }
    } finally {
      pumping = false;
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
    readPiSettings();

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
      if (current.tempDir) rmSync(current.tempDir, { recursive: true, force: true });
      try {
        // TTS has no useful graceful shutdown protocol; kill it rather than leaving audio or a
        // child holding the Pi process open after the session is gone.
        current.child?.kill("SIGKILL");
      } catch {
        // The child may have exited between the close event and this handler.
      }
    }
  });
}
