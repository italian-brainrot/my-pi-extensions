# pi-notify

Shows assistant messages as operating-system notifications. It listens to Pi's finalized
`message_end` events, not individual streaming tokens:

- an assistant response ending in `stopReason: "toolUse"` is an **intermediate** message;
- an assistant response ending in `stopReason: "stop"` is a **final** message.

Only text blocks are shown. Thinking blocks, tool-call arguments, empty messages, and responses
ending in an error or abort are ignored. Intermediate and final messages have independent switches.
Notifications are fire-and-forget, so a slow notification command does not hold up the agent.

## Install

From this repository (loads every extension in it):

```bash
pi install .
```

Only this package:

```bash
pi install ./packages/pi-notify
```

Try it without adding it to your settings:

```bash
pi -e ./packages/pi-notify/src/index.ts
```

## Usage

No tool or slash command is registered. Once loaded, Pi displays a notification for each selected
assistant message as it is finalized. Intermediate notifications have the title `Pi: intermediate`;
final notifications have the title `Pi: final`. The notification body is the assistant's text.

For example, to keep intermediate updates but disable final answers:

```bash
export PI_NOTIFY_MID_MESSAGES=1
export PI_NOTIFY_FINAL_MESSAGES=0
pi -e ./packages/pi-notify/src/index.ts
```

## Operating-system commands

| Platform             | Command used by default                                         |
| -------------------- | --------------------------------------------------------------- |
| Linux and other Unix | `notify-send` (libnotify)                                       |
| macOS                | `osascript` with `display notification`                         |
| Windows              | `powershell.exe` with the native Windows toast notification API |

Linux needs a running notification service and access to its D-Bus session. Distrobox often creates a
private session bus without that service. When the current address is `/run/user/...` and the matching
`/run/host/run/user/.../bus` socket exists, the extension automatically uses the host bus for
`notify-send`. You can also set `DBUS_SESSION_BUS_ADDRESS` to a host bus explicitly when starting Pi.

`PI_NOTIFY_COMMAND` can select a different executable. It is an executable path, not a shell command:
Pi invokes it without a shell and passes the notification title and message as its two arguments.
Use a wrapper script if your notification program needs additional flags.

## Configuration

| Setting                    | Default          | Effect                                                                                 |
| -------------------------- | ---------------- | -------------------------------------------------------------------------------------- |
| `PI_NOTIFY_MID_MESSAGES`   | `1`              | Show intermediate (`toolUse`) assistant messages.                                      |
| `PI_NOTIFY_FINAL_MESSAGES` | `1`              | Show final (`stop`) assistant messages.                                                |
| `PI_NOTIFY_COMMAND`        | platform command | Executable to run instead of auto-detection; receives title and text as two arguments. |

The two message switches accept `1`/`0`, `true`/`false`, `yes`/`no`, and `on`/`off` (case-insensitive).
An invalid value is ignored with a warning and the default is used. Restart Pi after changing
environment variables.

Missing-command and process warnings are sent through Pi's UI in TUI mode, where they remain readable
in the chat; other modes use stderr. A non-zero exit includes the command's stderr (bounded to keep the
warning readable). Notification stdout is not shared with Pi's RPC output channel; stderr is captured
for diagnostics rather than inherited. Active notification commands are stopped on session shutdown.

## Development

```bash
npm run dev -- --only pi-notify   # run Pi with this extension loaded from source
npx vitest --run packages/pi-notify
npm run check                     # repository-wide checks
```

The tests use a fake notification executable, so they do not require a desktop notification service.
