# pi-compaction-notice

One automatic sentence to the model every time Pi compacts its context, so it knows the earlier
turns are gone instead of acting as if it still remembered them.

A compaction replaces everything before the summary with the summary, and says nothing: the
conversation now opens with a digest the model did not write, and the agent keeps working as though
it still held what the digest dropped — re-editing a file it "just read" three turns ago, three
turns deep in a summary, planning against details nothing visible still supports. This extension
spends one sentence removing that doubt:

> [this is an automatic notification from Pi] your context was compacted: turns before the summary
> are no longer visible to you. Re-read from the files whatever your next steps depend on, and if
> you have substantial work left to do, use takeover tool soon.

The sentence pairs with [`pi-context-nudge`](../pi-context-nudge) and [`pi-takeover`](../pi-takeover):
the nudge asks for a handoff before the compaction, and this is what the agent hears when one
happened anyway.

## Install

From this repository (loads every extension in it):

```bash
pi install .
```

Only this package:

```bash
pi install ./packages/pi-compaction-notice
```

Try it for one run, without touching settings:

```bash
pi -e ./packages/pi-compaction-notice/src/index.ts
```

## Usage

There is nothing to call. The extension registers no tool — one message, sent by itself, once per
compaction.

- **Automatic compaction** — the threshold Pi checks between turns, or the overflow recovery after a
  request that would not fit — fires while a run is live. The sentence goes into that run as a user
  message queued with `deliverAs: "steer"`: Pi drains it before the next model request, and where
  the run was about to settle after the compaction, the queued message is what keeps it one turn
  longer. That is the point — a model that learns it was compacted mid-task can re-read what its
  next steps depend on, or hand the work to `takeover` while it still knows what it was doing.
- **A manual `/compact`** cannot be told at the moment it happens — Pi refuses prompts while a
  compaction is in progress, and there is no live run to steer into — so the notice waits for the
  next run's start, where a queued message still lands before that run's first request.

It also says what it did to you, in the UI's notification line:

```
Context compacted (threshold): the agent was told to re-check its state.
```

`/compaction-notice` reports what the extension is looking at, which is the way to tell "nothing to
report" apart from "not yet reported":

```
2 compactions on this branch covering ~143k tokens; the agent has been told about it in this context.
```

## Once, and then again when it counts

The transcript is the state, with one exception. Whether a compaction has been announced is read
from the branch each time it matters — walk it backwards, and whichever of {a notice, a compaction}
comes first decides — so nothing has to be recomputed after a `/reload`, a resume, or a session
replacement. The exception is a single in-flight marker: a notice queued during a run's own
preparation is not on the branch yet when that run's start asks the same question, and the marker
is what keeps that one message from becoming two. It closes when the run settles, after which the
branch alone answers.

| Situation                                               | Result                                                                                |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Pi compacts twice in one run (threshold, then overflow) | one sentence per compaction — each moved what the model can see                       |
| the same compaction, later runs of the same context     | silent: the notice sits after it on the branch                                        |
| `/reload`, `/resume`, a session replacement, a fork     | decided from the transcript, so nothing repeats and nothing is missed                 |
| a run interrupted before the queue was drained          | not counted as told — the notice never reached the transcript, so a later run says it |
| a manual `/compact`, then any prompt                    | told as that run starts                                                               |
| a session compacted before this extension was installed | told on its next prompt — the model genuinely has not been told                       |
| a compaction made by another extension                  | told the same; the sentence is about the context, not about who compacted it          |

## Configuration

Read when the extension module loads, so a change needs a restart rather than `/reload`.

| Setting                        | Default | Effect                                                                |
| ------------------------------ | ------- | --------------------------------------------------------------------- |
| `PI_COMPACTION_NOTICE_DEBUG=1` | off     | Write every decision to stderr, including the ones that said nothing. |

## Development

```bash
npm test -- packages/pi-compaction-notice   # this package's tests
npm run smoke -- pi-compaction-notice       # a real pi with a scripted model, printed
npm run dev                                 # pi with every extension in this repo loaded
```

`test/session.test.ts` is the one that matters most. It shrinks the world until Pi compacts on its
own — a 10 000-token fake window, 8 500 tokens reported per response, a 2 000 reserve — and lets the
real between-turns threshold check fire, which is the only way to show that a notice queued by the
compaction event is drained inside the same run. Whether Pi drains it there is Pi's behaviour, not
this extension's, and no faked runtime can show it.
