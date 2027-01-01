# pi-subagent

Delegate a prompt to a **subagent**: a nested `pi` process running the same model and tools, whose
reasoning happens outside your main conversation and whose answer comes back as one tool result.

Use it for work that would otherwise fill your context: reading a lot of files, summarising a
subtree, checking an assumption. The subagent's tokens and cost still land in the session totals.

## What it adds

| Tool       | Parameters                  | Result                                                                                                       |
| ---------- | --------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `subagent` | `prompt` (non-empty string) | The subagent's final text answer, plus details: its messages, exit code, stop reason, and token/cost totals. |

The subagent runs:

```bash
pi --mode json -p [--model <provider>/<id>] [--thinking <level>]   # prompt on stdin
```

so it is a fresh, automatically saved session with the current model and thinking level, not a fork
of your context. Before the requested prompt, the child is told that it is a subagent and that its
final response will be returned to the parent agent. Its JSONL transcript is separate from the parent
session and can be inspected or resumed with Pi's session picker (`pi --resume`, or `/resume` in the
TUI). The child also inherits the parent's extension, resource, and tool-selection CLI flags (including
`-e`/`--extension` and `-ne`/`--no-extensions`), so trying an extension with `pi -e ...` does not
silently give the child a different provider or tool set. Local resource paths are resolved against
the parent process's working directory; prompt and model flags are not duplicated.

## Install

Load every extension in this repository:

```bash
pi install .
```

Or only this one:

```bash
pi install ./packages/pi-subagent
```

Try it for a single run:

```bash
pi -e ./packages/pi-subagent/src/index.ts
```

> [!IMPORTANT]
> The subagent runs a nested Pi with the same permissions and the same model credentials. Its cost
> is real: watch it with Pi's cost breakdown, which includes what subagents spent.

## Usage

```text
> use the subagent tool to read packages/pi-bg-tasks/src/index.ts and list every env var it reads
  ✓ subagent  read packages/pi-bg-tasks/src/index.ts and list …
    1 turn ↑4.2k ↓610 ctx:4.8k fake/model
    <the subagent's answer>
```

In the terminal UI the subagent's messages and tool calls appear as partial tool results while the
nested process is running. The result then collapses to the last few steps of its work; expand it for
the full transcript and per-component costs. Subagent calls use sequential execution, so calls in the
same batch run one at a time in call order.

### Nesting

A subagent runs a nested Pi, which loads this extension again. By default the nested run is **not**
given the `subagent` tool, so delegation cannot cascade and a runaway tree is impossible.

| Variable                | Default                                | Effect                                                                                       |
| ----------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------- |
| `PI_SUBAGENT_MAX_DEPTH` | `1`                                    | How many levels of delegation are allowed. `0` disables the tool entirely.                   |
| `PI_SUBAGENT_DEPTH`     | `0` (set to `parent + 1` for children) | Depth of the current Pi process. Read by the extension; usually set by the extension itself. |

Read at startup, so changes need a restart rather than `/reload`.

A subagent can use `takeover`. In the nested JSON/print process the chain continues through replacement
sessions, and the parent receives the final session's answer rather than an intermediate “handoff queued”
message.

### Cost reporting

The subagent's model calls happen in another process, which Pi cannot see. On Pi 1.12+, the extension
records per-model usage with `pi.appendUsage` and leaves the tool result's `usage` empty, avoiding
double counting while keeping the session total and per-model breakdown accurate. Older hosts use the
tool result's `usage` as a fallback. Totals include summed input, output, cache read/write,
reasoning/image-output splits, and cost, with context size taken from the largest single subagent
response rather than the sum. Provider-reported cost metadata is preserved when it is available.

The complete model-facing output is returned without a character cap; the full transcript also remains
available in the tool result's `details` for the UI.

### Failure cases

| Situation                            | What the model sees                                                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| Empty prompt                         | `Subagent needs a non-empty prompt.` and no process is started.                                                                      |
| Nested `pi` cannot be started        | `Subagent failed: Failed to start subagent: …`                                                                                       |
| Subagent exited non-zero             | `Subagent failed (exit code N): …` with its stderr or last output.                                                                   |
| Subagent reported an error stop      | `Subagent error: <message>`                                                                                                          |
| You cancelled the tool call          | The nested process (and its process group on POSIX) is sent SIGTERM, then SIGKILL after the grace period; the result says `aborted`. |
| Nested process was signal-killed     | Reported as a failure, even if the JSON-mode process exit code is zero.                                                              |
| Subagent hit its output length limit | The answer is returned in full with a note that it may be cut off.                                                                   |

## Development

```bash
npm run dev          # pi with this repo's extensions loaded from source
npm test             # the whole monorepo suite
npx vitest --run packages/pi-subagent
```

Tests drive the tool against `test/fixtures/fake-pi.mjs`, a stand-in that speaks the same
`pi --mode json` slice the extension parses, so usage aggregation, stream reassembly, aborts, and
the nesting guard are covered without spending tokens. `test/session.test.ts` also runs a real Pi
with a scripted provider to verify that explicitly loaded extensions reach the nested process and
that its fresh transcript is saved as an inspectable session.
See [docs/testing.md](../../docs/testing.md).
