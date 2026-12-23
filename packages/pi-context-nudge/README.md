# pi-context-nudge

One automatic sentence to the model when the context crosses a threshold, so it hands the work on instead
of being compacted out of it.

An agent working unattended fills its own context and cannot watch it happen. Nothing in a transcript says
"you are nearly out", and the first thing to mention it is usually Pi summarizing the conversation away.
This extension takes the number Pi already computes and puts it in front of the model while there is still
room to act on it:

> [this is an automatic notification from Pi] 75% context reached, if you have substantial work left to do,
> use takeover tool soon.

The sentence asks for a [`takeover`](../pi-takeover/README.md), and the two are meant to be installed
together: a handoff written at three quarters of a window costs nothing, while one forced by a compaction
starts from a summary of work the agent no longer has. Without `pi-takeover` loaded the message still
arrives, and the agent has nothing to do about it but say so.

## Install

From this repository (loads every extension in it):

```bash
pi install .
```

Only this package:

```bash
pi install ./packages/pi-context-nudge
```

Try it for one run, without touching settings:

```bash
pi -e ./packages/pi-context-nudge/src/index.ts
```

## Usage

There is nothing to call. The extension registers no tool — it is one message, sent by itself, at most once
per climb up the context window.

What it does at the end of a turn: read Pi's context estimate, and if it is at or above the threshold and
this context has not been told yet, send the sentence as a user message queued with `deliverAs: "steer"`.
Pi drains that queue before its next model request, so the agent reads it inside the same run, at a
boundary that is never between a tool call and its result. A response ending in `stopReason: "stop"` is
final: the extension does not queue a steer there, because that would append the notice after the final
answer and start an extra turn.

It also says the figure to you, in the UI's notification line, since the agent gets a rounded threshold
rather than a measurement:

```
Context at 82%: told the agent to take over soon (the threshold is 75%).
```

`/context-nudge` reports what the extension is looking at, which is the way to tell "nothing to report"
apart from "already reported":

```
Context at 81%, at or above the 75% threshold; the agent has been told in this context.
```

## Once, and then again when it counts

The nudge is a message, so the transcript is the state. Nothing is kept in the process and nothing is
written to disk: what the next turn asks is whether the model can still see an earlier telling, and a
compaction or a branch summary after one answers "no", because each of those replaces what the model sees
of everything before it with a summary. So:

| Situation                                           | Result                                                                                  |
| --------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 76%, then 80%, then 95% of the same window          | one message, on the first turn                                                          |
| a compaction, and the window filling up again       | told again                                                                              |
| `/reload`, `/resume`, a session replacement, a fork | decided from the transcript, so nothing repeats and nothing is missed                   |
| a run interrupted before the queue was drained      | not counted as told — the message never reached the transcript, so a later turn says it |
| a turn that ended aborted or errored                | skipped: Pi leaves the run there without draining the queue                             |
| a final response ending in `stopReason: "stop"`     | skipped: no notice after the final answer and no extra turn                             |
| right after a compaction, before the next response  | silent: Pi reports no percentage yet, and guessing is a worse message                   |

The measurement is Pi's own — `ctx.getContextUsage()` is what the footer shows, the same projected-context
estimate auto-compaction triggers on — so the threshold sits on the same scale as Pi's reserve rather than
on a private one. One consequence worth knowing: where the reserve is large relative to the window, Pi runs
out of room before the threshold is reached and compaction always gets there first, so this extension
stays quiet. `compaction.reserveTokens` in your settings is the other half of the pairing.

The room between the two is what the agent has to write its handoff in: a fraction of the window, roughly
`1 − reserveTokens/contextWindow − threshold`. On a 200k window with Pi's default 16 384-token reserve and
the default threshold that is about a sixth of the window, or some 33k tokens — comfortably enough for one
takeover prompt. A small window with a big reserve is the case where it is not, and that is the pairing to
check if the sentence never seems to arrive.

## Configuration

Read when the extension module loads, so a change needs a restart rather than `/reload`.

| Setting                    | Default | Effect                                                                                                                                                         |
| -------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PI_CONTEXT_NUDGE_AT`      | `75`    | The percentage that triggers the message. `0` turns the extension off. Anything that is not a whole percentage from 0 to 100 is ignored with a word to stderr. |
| `PI_CONTEXT_NUDGE_DEBUG=1` | off     | Write every decision to stderr, including the ones that said nothing.                                                                                          |

## Development

```bash
npm test -- packages/pi-context-nudge     # this package's tests
npm run smoke -- pi-context-nudge         # a real pi with a scripted model, printed
npm run dev                               # pi with every extension in this repo loaded
```

`test/session.test.ts` is the one that matters most, and it is why `test/fixtures/fake-model.ts` here takes
`PI_FAKE_CONTEXT_WINDOW` and `PI_FAKE_USAGE_TOKENS`: Pi's estimate reads what the model reported, so a
10 000-token window and a response claiming 8 000 tokens is a session sitting at 80% from its first answer.
Whether a message queued by a `turn_end` handler is delivered inside the same run is Pi's behaviour, not
this extension's, and no faked runtime can show it.
