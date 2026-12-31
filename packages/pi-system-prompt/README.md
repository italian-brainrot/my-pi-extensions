# pi-system-prompt

Shows the **full effective system prompt** inside Pi as a read-only visual entry. It is useful when
you want to inspect the instructions, project context, skills, and extensions that Pi has assembled
without asking the agent to repeat them.

The entry is deliberately **TUI-only**. It is appended with `pi.appendEntry()`, not sent with
`pi.sendMessage()` or `pi.sendUserMessage()`, so it does not become part of the model's conversation.

## Install

Load every extension in this repository:

```bash
pi install .
```

Or only this package:

```bash
pi install ./packages/pi-system-prompt
```

Try it for one run without changing your settings:

```bash
pi -e ./packages/pi-system-prompt/src/index.ts
```

## Usage

In interactive Pi, run:

```text
/system-prompt
```

Pi appends a `[system-prompt · … · visual only]` entry to the chat containing the complete effective
prompt. After an agent run, it uses the snapshot captured at that run's `agent_start`, after all
`before_agent_start` handlers have run; this keeps run-specific sections from other extensions in
the displayed text. Before the first run, or while a run is active, it reads the current effective
prompt with `ctx.getSystemPrompt()`. The entry header identifies which of those snapshots it shows.

The prompt is rendered as raw text, not Markdown: XML tags, backticks, bullet lists, and other prompt
syntax stay visible. Long lines wrap to the terminal width; Pi's normal transcript scrolling and
search can be used to read the whole entry.

The command is available only in interactive TUI mode. In print, JSON, or RPC mode it reports that
interactive TUI mode is required and does not append an entry.

Each invocation appends a new entry. The header is a label for the visual entry; the text below it
is the snapshot itself. No tool is registered and no message is sent to the agent.

## Configuration

| Setting | Default | Effect |
| ------- | ------- | ------ |
| none    |         |        |

## Development

```bash
npm run dev -- --only pi-system-prompt
npx vitest --run packages/pi-system-prompt
npm run check
```

The tests drive the command through the shared extension harness and render the registered custom
entry directly. They check exact prompt text, raw (non-Markdown) rendering, run-scoped prompt
capture, visual-only entry creation, and the non-TUI guard. The repository's `test/load.test.ts`
also loads the package through Pi's own extension loader.
