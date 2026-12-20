# pi-tts

Reads assistant messages aloud with the operating system's text-to-speech. It listens to Pi's finalized
`message_end` events, not individual streaming tokens:

- an assistant response ending in `stopReason: "toolUse"` is an **intermediate** message;
- an assistant response ending in `stopReason: "stop"` is a **final** message.

Only text blocks are spoken. Thinking blocks, tool-call arguments, empty messages, and responses ending
in an error or abort are ignored. Intermediate and final messages have independent switches, and speech
is queued so two responses do not talk over each other.

## Install

From this repository (loads every extension in it):

```bash
pi install .
```

Only this package:

```bash
pi install ./packages/pi-tts
```

Try it without adding it to your settings:

```bash
pi -e ./packages/pi-tts/src/index.ts
```

## Usage

No tool or slash command is registered. Once loaded, Pi speaks the selected assistant messages as they
are finalized. For example, to keep the short intermediate updates but disable the final answer:

```bash
export PI_TTS_MID_MESSAGES=1
export PI_TTS_FINAL_MESSAGES=0
pi -e ./packages/pi-tts/src/index.ts
```

## Operating-system commands

| Platform             | Command used by default                                        |
| -------------------- | -------------------------------------------------------------- |
| macOS                | `say`                                                          |
| Windows              | `powershell.exe` with the built-in `System.Speech` synthesizer |
| Linux and other Unix | `espeak-ng`, then `espeak`, then `spd-say`                     |

Linux does not have one universal built-in TTS command. Install one of the listed commands, or set
`PI_TTS_COMMAND` to your own executable. For example, on Debian/Ubuntu (including an Ubuntu distrobox):

```bash
sudo apt install espeak-ng
```

On Fedora, use `sudo dnf install espeak-ng`. The override is an executable path, not a shell command:
Pi passes the message as one argument without invoking a shell. Use a small wrapper script if your TTS
program needs additional flags.

## Configuration

| Setting                 | Default          | Effect                                                                                 |
| ----------------------- | ---------------- | -------------------------------------------------------------------------------------- |
| `PI_TTS_MID_MESSAGES`   | `1`              | Speak intermediate (`toolUse`) assistant messages.                                     |
| `PI_TTS_FINAL_MESSAGES` | `1`              | Speak final (`stop`) assistant messages.                                               |
| `PI_TTS_COMMAND`        | platform command | Executable to run instead of auto-detection; receives the text as its only argument.   |
| `PI_TTS_DEBUG`          | unset            | Write queue and process diagnostics to stderr when set to `1`, `true`, `yes`, or `on`. |

The two message switches accept `1`/`0`, `true`/`false`, `yes`/`no`, and `on`/`off` (case-insensitive).
An invalid value is ignored with a warning and the default is used. Configuration is read when the
extension is loaded; reload Pi after changing it.

Missing-command and process warnings are sent through Pi's UI in TUI mode, where they remain readable
in the chat; other modes use stderr. Active and queued speech is stopped on session shutdown. TTS stdout
and stderr are not shared with Pi's RPC output channel.

## Development

```bash
npm run dev -- --only pi-tts   # run Pi with this extension loaded from source
npx vitest --run packages/pi-tts
npm run check                  # repository-wide checks
```

The tests use a fake TTS executable, so they do not require audio hardware or network access.
