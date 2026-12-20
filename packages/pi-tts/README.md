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

## Piper

Piper is supported as a native mode rather than requiring a wrapper. Install the official Linux binary
and a voice model, and make sure `ffplay` (from FFmpeg) is installed for playback. For example:

```bash
mkdir -p "$HOME/Apps/piper" "$HOME/.local/share/piper/voices"
curl -fL https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_linux_x86_64.tar.gz \
  | tar -xzf - -C "$HOME/Apps/piper" --strip-components=1
curl -fL https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/en_US-lessac-medium.onnx \
  -o "$HOME/.local/share/piper/voices/en_US-lessac-medium.onnx"
curl -fL https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/en_US-lessac-medium.onnx.json \
  -o "$HOME/.local/share/piper/voices/en_US-lessac-medium.onnx.json"
```

Then add this object to `settings.json` (absolute paths are recommended because the extension spawns
processes directly):

```json
{
  "tts": {
    "command": "/home/you/Apps/piper/piper",
    "piperModel": "/home/you/.local/share/piper/voices/en_US-lessac-medium.onnx",
    "player": "/usr/bin/ffplay",
    "volume": 0.5,
    "tempo": 1.5
  }
}
```

`command` defaults to `piper` on `PATH` when it is omitted. Piper renders a temporary WAV file, and the
player applies the filters before playing it. `volume` is an amplitude multiplier: `0.5` is half the
original amplitude (about -6 dB). `tempo` is a playback-speed multiplier without a pitch shift: `1.5`
is 50% faster. Tempo accepts the ffplay `atempo` range of `0.5` through `100`; volume accepts `0` or
above.

The equivalent environment variables are `PI_TTS_COMMAND`, `PI_TTS_PIPER_MODEL`, `PI_TTS_PLAYER`,
`PI_TTS_VOLUME`, and `PI_TTS_TEMPO`. Environment configuration is read when the extension loads. Pi
settings are read on the first spoken message because Pi does not permit `getSettings()` during the
extension factory; run `/reload` after editing settings.

## Configuration

| Setting                                 | Default          | Effect                                                                                               |
| --------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------- |
| `PI_TTS_MID_MESSAGES`                   | `1`              | Speak intermediate (`toolUse`) assistant messages.                                                   |
| `PI_TTS_FINAL_MESSAGES`                 | `1`              | Speak final (`stop`) assistant messages.                                                             |
| `tts.command` / `PI_TTS_COMMAND`        | platform command | Executable to run instead of auto-detection; in ordinary mode it receives text as its only argument. |
| `tts.piperModel` / `PI_TTS_PIPER_MODEL` | unset            | Enable Piper using this ONNX model.                                                                  |
| `tts.player` / `PI_TTS_PLAYER`          | `ffplay`         | Audio player used in Piper mode.                                                                     |
| `tts.volume` / `PI_TTS_VOLUME`          | `1`              | Audio amplitude multiplier in Piper mode; `0.5` is half amplitude.                                   |
| `tts.tempo` / `PI_TTS_TEMPO`            | `1`              | Playback tempo multiplier in Piper mode; `1.5` is 50% faster.                                        |
| `PI_TTS_DEBUG`                          | unset            | Write queue and process diagnostics to stderr when set to `1`, `true`, `yes`, or `on`.               |

The two message switches accept `1`/`0`, `true`/`false`, `yes`/`no`, and `on`/`off` (case-insensitive).
An invalid value is ignored with a warning and the default is used. Restart Pi after changing environment
variables. The `tts` settings object is read on the first spoken message; run `/reload` after editing it.

Missing-command and process warnings are sent through Pi's UI in TUI mode, where they remain readable
in the chat; other modes use stderr. Active and queued speech is stopped on session shutdown. TTS and
player stdout and stderr are not shared with Pi's RPC output channel.

## Development

```bash
npm run dev -- --only pi-tts   # run Pi with this extension loaded from source
npx vitest --run packages/pi-tts
npm run check                  # repository-wide checks
```

The tests use fake TTS and player executables, so they do not require audio hardware, Piper, or network
access.
