# pi-takeover

End the running agent, and start a fresh one whose conversation context is the prompt the old one wrote,
with the original user request carried in its takeover system section.

Only one conversation fits in the KV cache at a time, so autonomy cannot come from running agents side
by side. It comes from replacing them. The `takeover` tool takes one argument — the handoff prompt — and
when the current turn ends, the session is replaced by a new agent that starts from that prompt, with the
original user request also present in its takeover system section. An implementer hands to a reviewer,
the reviewer hands back, and the loop runs to "nothing is blocking" with exactly one live session the
whole time.

## Install

From this repository (loads every extension in it):

```bash
pi install .
```

Only this package:

```bash
pi install ./packages/pi-takeover
```

Try it for one run, without touching settings:

```bash
pi -e ./packages/pi-takeover/src/index.ts
```

## Usage

```
> Implement the fix in <desc>. When it is done, call takeover with a handoff prompt for a reviewer
  who has to decide whether to merge.
```

The agent calls `takeover` with a self-contained prompt, finishes its turn, and the replacement
happens by itself. It can also be driven from the keyboard:

| Command              | What it does                                                             |
| -------------------- | ------------------------------------------------------------------------ |
| `/takeover <prompt>` | Replace this session now with a fresh agent on that prompt               |
| `/takeover`          | Report the queue, the chain, and whether this session arrived by handoff |
| `/takeover-cancel`   | Discard a handoff the tool queued                                        |
| `/takeover-apply`    | Internal: the step the tool triggers when a turn ends                    |

The tool **queues**; it does not interrupt. Pi replaces a session cleanly at the point where a run has
settled, so the handoff lands after the agent has said what it wanted to say and never between a tool
call and its result. The tool's own result tells the agent exactly that: finish the turn, do not start
new work.

## What the new agent gets

- the handoff prompt as its first message, verbatim;
- the model and thinking level the session it replaced was running on, including one that agent had
  switched to for itself;
- a `<takeover>` section in its system prompt: its position in the chain and how many takeovers are left
  before the cap, the path of the previous session file, and the original user message from before the
  chain. The section also says that the current conversation's user message is the previous agent's
  handoff prompt, not a message from the user; later takeovers keep the original message rather than
  replacing it with an earlier handoff;
- a transcript marker (`↳ takeover #2 from <session>`, expandable, which also shows the model it put the
  session on) that the model never sees, so the human can follow the chain;
- a session name taken from the first line of the handoff (`takeover #2: REVIEW: …`).

The replaced session is not deleted. Its transcript is complete, it is the parent of the new session,
and `/resume` can go back to it. Nothing about the model, the terminal, or the working directory
changes — the conversation is what changes.

The model does not carry itself, though. A takeover is Pi's `/new`, and Pi gives a new session the
configured default model: a switch made inside a session belongs to that session. So the outgoing
session writes its selection into the lineage entry, and the incoming session reads it back and puts it
on itself before its first message. If that model cannot be used in the new session — an extension that
registers it did not load, or its provider has no credentials there — the session says so and runs on
what it picked by itself. And a session that changed model after the handoff outranks it: resuming that
session restores the session's own last choice, not the one the chain started with.

## Guard rails

A takeover chain is a counting of consecutive handoffs, in `<agent-dir>/takeover/chain.json`. A chain is
one conversation's run, and the file says which conversation that is: the session a chain is standing in
keeps its count across a `/resume`, a `/reload`, or a branch trimmed below its takeover entry, and any
other session that starts — including one reached by `/resume` or rpc `switch_session` — begins a chain of
its own. A loop is therefore never refused for takeovers some earlier conversation already spent, and a
spent chain cannot be renewed by moving around in the session tree.

- The chain is capped (default 12). At the cap the tool refuses and says so, and a handoff that crosses
  the cap while queued is dropped with one message into the session telling the agent to stop and report
  to the human. A broken takeover cannot loop forever. A `/takeover <prompt>` you typed yourself always
  runs: the cap counts what the agents do to themselves, not what you ask for.
- A message typed by the user cancels a queued handoff and starts a new chain. A human who intervenes
  should not have a session replaced under them a second later. This holds after a `/reload`, because the
  queue is read from disk every time rather than remembered.
- An interrupted run drops the queued handoff. So does `/quit`, `/resume`, and `/fork`. A handoff that sat
  queued for over an hour expires, and the session is told that it did.
- A handoff belongs to the session that queued it. Another session — or another pi sharing this agent
  dir — can report that a queue exists, but it cannot apply, cancel, or destroy what is in it.
- A handoff is never in no place. It sits in `pending.json` until a session has it, and a dropped one goes
  to `<agent-dir>/takeover/discarded-<id>.md` (the newest 20), so a prompt is not lost just because a
  session ended. That includes the window while a confirmation is open, and a `/takeover <prompt>` typed
  while a replacement is in flight is refused with a word, rather than queued into a session that is about
  to be replaced.
- With `PI_TAKEOVER_CONFIRM=1` the question is asked while the handoff is still queued, and it is bounded:
  it ends after `PI_TAKEOVER_CONFIRM_TIMEOUT_MS` (default 5 minutes), or as soon as the session goes away.
  Over rpc a confirmation is only a request to the client, and an unattended driver never answers one — so a
  question that cannot be answered releases the session, keeps the handoff queued (it applies the next time
  that session settles), and says plainly that nobody answered. Asking in a run nobody is driving is a way to
  stop that run: the setting is for the keyboard.
- `/reload` keeps the queue: it lives on disk, keyed to the session that queued it. A queue file this
  extension cannot read — a hand-edited one, or one written by something else — is left alone, and treated
  as nothing queued.

## Configuration

Read when the extension loads, so a change needs a restart rather than `/reload`. A count that is not a
plain run of digits is ignored with a warning on stderr; the default below is what runs.

| Setting                          | Default  | Effect                                                                     |
| -------------------------------- | -------- | -------------------------------------------------------------------------- |
| `PI_TAKEOVER_MAX_CHAIN`          | `12`     | Takeovers per chain before more are refused; `0` means no cap              |
| `PI_TAKEOVER_CONFIRM`            | off      | `1` asks before applying a queued handoff                                  |
| `PI_TAKEOVER_CONFIRM_TIMEOUT_MS` | `300000` | How long that question may hold a session; `0` waits for an answer forever |
| `PI_TAKEOVER_NAME`               | on       | `0` stops naming the incoming session after its handoff prompt             |
| `PI_TAKEOVER_DEBUG`              | off      | `1` writes what happened to stderr                                         |

State: `<agent-dir>/takeover/` — `pending.json` (the queue, and the session it belongs to), `chain.json`
(the count, the chain id, the session that owes it, and the original user message), `discarded-*.md`
(the newest 20). The same original message is stored in each session's takeover lineage entry.

## Worth knowing

- In `--mode json` and `--print` the handoff prompt is awaited, because that process would otherwise
  exit with the new run mid-flight. In the interactive and rpc modes the new run simply continues.
  Consecutive handoffs work in one-shot mode too: the apply guard is released when the replacement
  starts, so the incoming session can request another takeover while the outer process awaits its run.
- Sessions started with `--no-session` are in memory: the handoff still works, there is just nothing
  to go back to afterwards.
- The queue holds one handoff, and it names the session that queued it. A second Pi process sharing this
  agent dir shares the queue file, so its `takeover` call can push this session's handoff out of the
  queue — the prompt it displaces is kept in `discarded-*.md`. That is the same assumption the rest of
  the state folder makes.

## Development

```bash
npx vitest --run packages/pi-takeover       # queue, apply, and configuration tests
npx vitest --run packages/pi-takeover/test/session.test.ts
npm run smoke -- pi-takeover                     # a scripted model against a real pi, printed
```

The smoke run scrubs every extension configuration variable out of the environment it hands the `pi` it
starts, and prints what the run was configured with — an ambient `PI_TAKEOVER_MAX_CHAIN` in your shell
used to change the scenario and show up in its output as if it were the extension's own cap.

`test/session.test.ts` runs a real `pi --mode rpc` against `test/fixtures/fake-model.ts`, which answers
from rules matched against the transcript it is shown, and logs what each model call was given. That is
what proves a handoff really reached a fresh session. `docs/testing.md` describes the harness.
